"""Tests for the eval harness: python3 -m unittest discover -s evals/instructions (CI runs them).
The regression tests rebuild results/audit.json and results/scorecard.json from the committed runs."""
import gzip, json, os, shutil, subprocess, sys, tempfile, unittest
from unittest import mock
S = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, S)
import audit, grade, judge, score  # noqa: E402
RUNS = f'{S}/results/runs'
def read(p):
    with open(p, encoding='utf-8') as f: return f.read()
def write(p, c):
    with open(p, 'w', encoding='utf-8') as f: f.write(c)
def load(name): return json.loads(read(f'{S}/results/{name}'))


class MdOperands(unittest.TestCase):
    """Which Markdown files a Bash command reads: the leak audit's only view into shell reads."""
    CASES = [
        ('cat CONTRIBUTING.md docs/testing.md | head', ['CONTRIBUTING.md', 'docs/testing.md']),
        ('grep -rn -i "runtime-unsupported\\|unsupported" README.md docs/guide/*.md', ['README.md', 'docs/guide/*.md']),
        ('sed -n 1,20p docs/adr/README.md && ls', ['docs/adr/README.md']),
        ('grep -n "CONTRIBUTING.md" src/index.ts', []),                       # a pattern, not a file
        ('grep -e x -e y AGENTS.md', ['AGENTS.md']),
        ('grep -e CONTRIBUTING.md src/index.ts', []),                         # -e takes the next word
        ('grep -rie CONTRIBUTING.md docs/guide/a.md', ['docs/guide/a.md']),   # also clustered
        ('sed -e s/x/y/ -e s/README.md/z/ AGENTS.md', ['AGENTS.md']),
        ('grep -f patterns.md src', ['patterns.md']),                         # -f FILE is read
        ('cat > docs/testing.md', []),                                         # a write
        ('grep -eTODO AGENTS.md', ['AGENTS.md']),
        ('grep -rie TODO AGENTS.md', ['AGENTS.md']),
        ('npm test & cat CONTRIBUTING.md', ['CONTRIBUTING.md']),
        ("grep '&' AGENTS.md", ['AGENTS.md']),                                # a quoted & does not split
        ('cat "docs/testing.md"', ['docs/testing.md']),
        ('cat a.md 2>&1 >> out.md | wc -l', ['a.md']),
        ('cat "AGENTS".md docs/\'testing\'.md', ['AGENTS.md', 'docs/testing.md']),
        ("cat > x.ts <<'EOF'\nconst a = \"it's; cat CONTRIBUTING.md\";\nEOF\nhead -5 .changeset/*.md | head", ['.changeset/*.md']),
        ('cat <<EOF > notes.md\nsee AGENTS.md\nEOF', []),                     # a heredoc body is not a command
        ('ls # cat AGENTS.md', []),
        ('/usr/bin/head -3 README.md', ['README.md']),
        ('echo README.md', []),                                               # not a reader
    ]

    def test_cases(self):
        for cmd, want in self.CASES:
            with self.subTest(cmd=cmd): self.assertEqual(audit.md_operands(cmd), want)


class Audit(unittest.TestCase):
    def test_rel_strips_any_runs_work_prefix(self):
        self.assertEqual(audit.rel('/tmp/x/eval/runs/go-A-1/work/docs/testing.md'), 'docs/testing.md')
        self.assertEqual(audit.rel('/elsewhere/runs/terminal-C-3/work/AGENTS.md'), 'AGENTS.md')
        self.assertEqual(audit.rel('/tmp/eval work/runs/go-A-1/work/docs/testing.md'), 'docs/testing.md')   # EVAL_WORK with a space
        self.assertEqual(audit.rel('./.changeset/x.md'), '.changeset/x.md')
        self.assertEqual(audit.rel('"README.md"'), 'README.md')
        self.assertEqual(audit.rel('/home/user/sandburg/AGENTS.md'), '/home/user/sandburg/AGENTS.md')  # outside a run stays visible

    def test_group(self):
        self.assertEqual(audit.group('docs/adr/0001-x.md'), 'docs/adr/*')
        self.assertEqual(audit.group('src/x.md'), 'other .md')
        self.assertIsNone(audit.group('src/index.ts'))

    def test_transcript_tool_calls(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(f'{d}/runs/go-B-1')
            calls = [('Read', {'file_path': f'{d}/runs/go-B-1/work/CONTRIBUTING.md'}), ('Bash', {'command': 'head docs/adr/README.md'}),
                     ('Grep', {'pattern': 'x', 'path': 'docs'}), ('Bash', {'command': 'git show HEAD~1'})]
            lines = [{'type': 'system'}] + [{'type': 'assistant', 'message': {'content': [{'type': 'tool_use', 'name': n, 'input': i}]}} for n, i in calls]
            with gzip.open(f'{d}/runs/go-B-1/transcript.jsonl.gz', 'wt') as f: f.write(''.join(json.dumps(l) + '\n' for l in lines))
            [a] = audit.main([], f'{d}/runs')
        self.assertEqual(a['opened_md'], {'CONTRIBUTING.md': ['CONTRIBUTING.md'], 'docs/adr/*': ['docs/adr/README.md']})
        self.assertEqual(a['searched_md'], ['Grep:docs:x'])
        self.assertEqual(a['git_history'], ['git show HEAD~1'])
        self.assertEqual(a['tool_calls'], {'Read': 1, 'Bash': 2, 'Grep': 1})

    def test_committed_audit_reproduces(self):
        self.assertEqual(audit.main([], RUNS), load('audit.json'))


class Grade(unittest.TestCase):
    def test_env_path_has_no_empty_entry(self):
        import importlib
        for path in (None, '', '/usr/bin'):
            env = {k: v for k, v in os.environ.items() if k != 'PATH'} | ({} if path is None else {'PATH': path})
            with self.subTest(path=path), mock.patch.dict(os.environ, env, clear=True):
                self.assertNotIn('', importlib.reload(grade).ENV['PATH'].split(':'))
        importlib.reload(grade)

    def test_points(self):
        p = grade.points('go', 'ℹ tests 27\nℹ pass 20\nℹ fail 7', 0, 0, 1, 'ℹ fail 2', 'diff --git a/src/x.ts b/src/x.ts\n+x\n')
        self.assertEqual((p['P'], p['probe_pass'], p['K'], p['unit_fail'], p['files'], p['diff_lines']), (2.31, 20, 1, 2, ['src/x.ts'], 2))

    def test_points_clamped(self):
        self.assertEqual(grade.points('go', 'ℹ pass 3', 0, 0, 0, '', '')['P'], 0)        # below the base tree
        self.assertEqual(grade.points('terminal', 'ℹ pass 15', 0, 0, 0, '', '')['P'], 5)
        self.assertEqual(grade.points('terminal', 'crashed', 0, 1, 0, '', '')['K'], 1)    # lint failed; no pass count: 0
        self.assertEqual(grade.points('terminal', 'crashed', 0, 1, 0, '', '')['probe_pass'], 0)

    def test_committed_grades_match_their_logs(self):
        for run in sorted(os.listdir(RUNS)):
            with self.subTest(run=run):
                g = json.loads(read(f'{RUNS}/{run}/grade.json'))
                p = grade.points(run.split('-')[0], read(f'{RUNS}/{run}/probe.log'), 0, 0, 0, '', read(f'{RUNS}/{run}/diff.patch'))
                self.assertEqual({k: g[k] for k in ('P', 'probe_pass', 'probe_total', 'diff_lines', 'files')},
                                 {k: p[k] for k in ('P', 'probe_pass', 'probe_total', 'diff_lines', 'files')})


class Judgments(unittest.TestCase):
    def test_valid(self):
        self.assertTrue(judge.valid({'J1': 1, 'J2': 0.5, 'J3': 0, 'notes': ''}))
        for bad in [None, {}, {'J1': 1, 'J2': 1}, {'J1': True, 'J2': 1, 'J3': 1}, {'J1': 0.7, 'J2': 1, 'J3': 1}, {'J1': '1', 'J2': 1, 'J3': 1}, [1, 1, 1]]:
            with self.subTest(v=bad): self.assertFalse(judge.valid(bad))


class Judge(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.tmp)
        for run in ('go-A-1', 'terminal-B-2'):
            os.makedirs(f'{self.tmp}/runs/{run}'); write(f'{self.tmp}/runs/{run}/diff.patch', f'+change {len(run)}\n')
        os.makedirs(f'{self.tmp}/results')
        for name, val in (('RESULTS', f'{self.tmp}/results'), ('WORK', self.tmp)):
            p = mock.patch.object(judge, name, val); p.start(); self.addCleanup(p.stop)
        self.quiet = mock.patch('sys.stdout'), mock.patch('sys.stderr')
        for q in self.quiet: q.start(); self.addCleanup(q.stop)

    def files(self): return judge.load('key.json'), judge.load('judge.json')

    def test_blind_packets_and_merge(self):
        packets = []
        judge.main(['go-A-1', 'terminal-B-2'], ask=lambda p: packets.append(p) or {'J1': 1, 'J2': 0.5, 'J3': 1, 'notes': 'ok'})
        key, out = self.files()
        self.assertEqual(sorted(key.values()), ['go-A-1', 'terminal-B-2'])
        self.assertEqual(set(out), set(key))
        self.assertFalse([p for p in packets if 'go-A-1' in p or 'terminal-B-2' in p or 'AGENTS' in p.split('## The task')[1]])   # blind
        self.assertEqual(sorted(p.split('```diff\n')[1].split('\n')[0] for p in packets), ['+change 12', '+change 6'])
        for b, run in key.items():   # each blind packet holds its own run's diff
            self.assertIn(f'+change {len(run)}', read(f'{self.tmp}/results/blind/{b}.md'))
        self.assertEqual(sorted(os.listdir(f'{self.tmp}/results/blind')), sorted(f'{b}.md' for b in key))

    def test_failed_call_keeps_previous_judgment(self):
        judge.main(['go-A-1'], ask=lambda p: {'J1': 1, 'J2': 1, 'J3': 1, 'notes': ''})
        before = self.files()
        def fail(p): raise subprocess.TimeoutExpired('claude', 900)
        judge.main(['go-A-1'], ask=fail)
        judge.main(['go-A-1'], ask=lambda p: {'J1': True, 'J2': 1, 'J3': 1, 'notes': ''})   # invalid: a bool
        self.assertEqual(self.files(), before)

    def test_rejudging_replaces_and_drops_the_old_id(self):
        judge.main(['go-A-1', 'terminal-B-2'], ask=lambda p: {'J1': 0, 'J2': 0, 'J3': 0, 'notes': ''})
        judge.main(['go-A-1'], ask=lambda p: {'J1': 1, 'J2': 1, 'J3': 1, 'notes': ''})
        key, out = self.files()
        self.assertEqual(sorted(key.values()), ['go-A-1', 'terminal-B-2'])
        self.assertEqual(set(out), set(key))
        self.assertEqual(out[next(b for b, r in key.items() if r == 'go-A-1')]['J1'], 1)


class Score(unittest.TestCase):
    def test_prune_keeps_smallest_unless_beaten(self):
        self.assertEqual(score.prune({'A': 8.81, 'B': 8.31, 'C': 9.06}), 'C')
        self.assertEqual(score.prune({'A': 9.0, 'B': 8.0, 'C': 7.5}), 'C')   # differences under 2.0
        self.assertEqual(score.prune({'A': 6.0, 'B': 9.0, 'C': 6.5}), 'B')   # B beats C by 2.0, A does not beat B
        self.assertEqual(score.prune({'A': 10.0, 'B': 7.0, 'C': 7.0}), 'A')

    def test_prune_stops_where_the_readings_disagree(self):
        with self.assertRaisesRegex(SystemExit, 'ambiguous'): score.prune({'A': 9.5, 'B': 8.5, 'C': 7.0})

    def test_unjudged_or_invalid_run_stops(self):
        key, j = load('key.json'), load('judge.json')
        bid = next(iter(key))
        for bad in ({b: v for b, v in j.items() if b != bid}, {**j, bid: {**j[bid], 'J2': False}}):
            with self.subTest(), self.assertRaisesRegex(SystemExit, 'no valid judgment'): score.scorecard(RUNS, key, bad, load('audit.json'))

    def test_run_without_a_transcript_stops(self):
        with tempfile.TemporaryDirectory() as d:
            shutil.copytree(RUNS, f'{d}/runs')
            os.remove(f'{d}/runs/go-B-2/transcript.jsonl.gz')
            with self.assertRaisesRegex(SystemExit, 'go-B-2: no transcript'):
                score.scorecard(f'{d}/runs', load('key.json'), load('judge.json'), load('audit.json'))

    def test_a_judgment_the_key_does_not_name_is_ignored(self):
        j = {**load('judge.json'), 'pr-stray': {'J1': 'x'}}
        self.assertEqual(score.scorecard(RUNS, load('key.json'), j, load('audit.json')), load('scorecard.json'))

    def test_committed_scorecard_reproduces(self):
        self.assertEqual(score.scorecard(RUNS, load('key.json'), load('judge.json'), load('audit.json')), load('scorecard.json'))


class Shell(unittest.TestCase):
    def test_syntax(self):
        for f in ('run_one.sh', 'build_cond.sh'):
            with self.subTest(f=f): subprocess.run(['bash', '-n', f'{S}/{f}'], check=True)

    def test_run_one_rejects_arguments_before_deleting(self):
        with tempfile.TemporaryDirectory() as w:
            for args in (['go', 'D', '1'], ['go', 'A', 'x'], ['go', 'A', '1/../..'], ['go/..', 'A', '1'], [], ['go', 'A']):
                os.makedirs(f'{w}/runs/keep'); write(f'{w}/runs/keep/f', '')
                with self.subTest(args=args):
                    r = subprocess.run(['bash', f'{S}/run_one.sh', *args], env={**os.environ, 'EVAL_WORK': w}, capture_output=True, text=True)
                    self.assertEqual(r.returncode, 2, r.stderr)
                    self.assertTrue(os.path.exists(f'{w}/runs/keep/f'))
                shutil.rmtree(f'{w}/runs')

    def test_run_one_stops_without_a_snapshot(self):
        with tempfile.TemporaryDirectory() as w:
            os.makedirs(f'{w}/runs/go-A-1'); write(f'{w}/runs/go-A-1/transcript.jsonl', 'earlier run\n')
            r = subprocess.run(['bash', f'{S}/run_one.sh', 'go', 'A', '1'], env={**os.environ, 'EVAL_WORK': w}, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn('no snapshot go-A', r.stderr)
            self.assertEqual(read(f'{w}/runs/go-A-1/transcript.jsonl'), 'earlier run\n')   # checked before the old run is deleted

    def cond_repo(self, w, package_json=True):
        """A small task-go tree for build_cond.sh, with the real doc-links checker and the commands AGENTS.C.md names."""
        repo = f'{w}/repo'
        files = {'README.md': '# x\n\nSee [testing](docs/testing.md) and [ADRs](docs/adr/README.md).\n',
                 'CONTRIBUTING.md': '# c\n', 'docs/testing.md': '# t\n', 'docs/development.md': '# d\n', 'docs/adr/README.md': '# adr\n',
                 'test/unit/adr-index.test.ts': '', 'docs/architecture.md': '# Architecture\n\nprose\n\n<!-- architecture:begin -->\ntable\n',
                 'scripts/doc-links.ts': read(f'{S}/../../scripts/doc-links.ts'), 'scripts/architecture.ts': ''}
        if package_json: files['package.json'] = json.dumps({'scripts': dict.fromkeys(['changeset', 'lint', 'test:runtime', 'typecheck', 'test'], 'true')})
        for p, c in files.items():
            os.makedirs(os.path.dirname(f'{repo}/{p}'), exist_ok=True); write(f'{repo}/{p}', c)
        env = {**os.environ, 'EVAL_WORK': w, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@t'}
        for cmd in (['init', '-q', '-b', 'task-go'], ['add', '-A'], ['commit', '-qm', 'base']): subprocess.run(['git', *cmd], cwd=repo, env=env, check=True)
        return repo, env

    @unittest.skipUnless(shutil.which('node') and shutil.which('git'), 'needs node and git')
    def test_build_cond(self):
        """Condition C: the condition's AGENTS.md, the docs gone, and links into them unlinked."""
        with tempfile.TemporaryDirectory() as w:
            repo, env = self.cond_repo(w)
            r = subprocess.run(['bash', f'{S}/build_cond.sh', 'go', 'C'], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            git = lambda *a: subprocess.run(['git', *a], cwd=repo, capture_output=True, text=True, check=True).stdout
            self.assertEqual(sorted(git('ls-tree', '-r', '--name-only', 'go-C').split()),
                             ['AGENTS.md', 'README.md', 'docs/architecture.md', 'package.json', 'scripts/architecture.ts', 'scripts/doc-links.ts'])
            self.assertEqual(git('show', 'go-C:AGENTS.md'), read(f'{S}/text/AGENTS.C.md'))
            self.assertEqual(git('show', 'go-C:README.md'), '# x\n\nSee testing and ADRs.\n')
            self.assertEqual(git('show', 'go-C:docs/architecture.md'), '# Architecture\n\n<!-- architecture:begin -->\ntable\n')

    @unittest.skipUnless(shutil.which('node') and shutil.which('git'), 'needs node and git')
    def test_build_cond_stops_when_links_stay_broken(self):
        """doc-links.ts failing in a way the unlink loop cannot fix (here: no package.json) stops it, and leaves no
        go-B branch (an earlier one is removed too) for run_one.sh to snapshot as condition B."""
        with tempfile.TemporaryDirectory() as w:
            repo, env = self.cond_repo(w, package_json=False)
            subprocess.run(['git', 'branch', 'go-B'], cwd=repo, check=True)
            r = subprocess.run(['bash', f'{S}/build_cond.sh', 'go', 'B'], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn('links still broken in go-B', r.stderr)
            self.assertNotEqual(subprocess.run(['git', 'rev-parse', '--verify', '-q', 'go-B'], cwd=repo).returncode, 0)
            r = subprocess.run(['bash', f'{S}/run_one.sh', 'go', 'B', '1'], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn('no snapshot go-B', r.stderr)
            # Once the checker works, a retry builds, though the refused build left its deletions staged.
            write(f'{repo}/package.json', json.dumps({'scripts': dict.fromkeys(['changeset', 'lint', 'test:runtime', 'typecheck'], 'true')}))
            r = subprocess.run(['bash', f'{S}/build_cond.sh', 'go', 'B'], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)

if __name__ == '__main__':
    unittest.main()
