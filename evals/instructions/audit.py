"""Leak audit: which files each replicate actually opened or searched, from its stream-json transcript."""
import json, re, sys, os, glob, collections
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
GROUPS = [('AGENTS.md', r'^AGENTS\.md$'), ('CONTRIBUTING.md', r'^CONTRIBUTING\.md$'), ('docs/testing.md', r'^docs/testing\.md$'),
          ('docs/development.md', r'^docs/development\.md$'), ('docs/architecture.md', r'^docs/architecture\.md$'), ('docs/adr/*', r'^docs/adr/'),
          ('README.md', r'^README\.md$'), ('docs/guide/*', r'^docs/guide/'), ('docs/research/*', r'^docs/research/'), ('.changeset/README.md', r'^\.changeset/README\.md$'),
          ('other .md', r'\.md$')]
def group(p):
    for g, rx in GROUPS:
        if re.search(rx, p): return g
def rel(p, work):
    p = p.strip('\'"')
    if p.startswith(work + '/'): p = p[len(work) + 1:]
    return p.lstrip('./') if p.startswith('./') else p
READERS = {'cat', 'head', 'tail', 'sed', 'less', 'more', 'grep', 'rg', 'wc', 'awk', 'diff', 'bat', 'nl'}
SCRIPTED = {'grep', 'rg', 'sed', 'awk'}  # their first operand is a pattern or program, not a file, unless -e/-f gives it
SEP = object()
HEREDOC_DELIM = re.compile(r"""(['"]?)([^\s'";&|<>]+)\1""")
def shell_words(cmd):
    """Split a shell command into words, SEP (an unquoted ; & | && || or newline) and ('redir', op) markers.
    The quoted fragments of one word join into it, quotes removed; heredoc bodies are skipped."""
    out, word, quoted, i, n, heredocs = [], '', False, 0, len(cmd), []
    def end_word():
        nonlocal word, quoted
        if word or quoted: out.append(word)
        word, quoted = '', False
    while i < n:
        c = cmd[i]
        if c in '\'"':
            j = cmd.find(c, i + 1)
            while c == '"' and j != -1 and cmd[j - 1] == '\\': j = cmd.find(c, j + 1)
            j = n if j == -1 else j
            word += cmd[i + 1:j]; quoted = True; i = j + 1
        elif c == '\\' and i + 1 < n:
            if cmd[i + 1] != '\n': word += cmd[i + 1]
            i += 2
        elif c == '#' and not word and not quoted:
            while i < n and cmd[i] != '\n': i += 1
        elif c == '\n':
            end_word(); out.append(SEP); i += 1
            for delim in heredocs:   # skip each pending heredoc body, through its terminator line
                while i < n:
                    nl = cmd.find('\n', i); nl = n if nl == -1 else nl
                    line, i = cmd[i:nl], nl + 1
                    if line.strip() == delim: break
            heredocs = []
        elif c in ';&|':
            end_word()
            out.append(SEP); i += 2 if cmd[i:i + 2] in ('&&', '||', ';;') else 1
        elif c in '<>':
            if word.isdigit() and not quoted: word = ''   # 2> : the descriptor is not a word
            end_word()
            op = next(o for o in ('<<<', '<<-', '<<', '>>', '>&', '<&', '>|', c) if cmd.startswith(o, i))
            i += len(op)
            if op in ('<<', '<<-'):
                while i < n and cmd[i] in ' \t': i += 1
                m = HEREDOC_DELIM.match(cmd, i)
                if m: heredocs.append(m.group(2)); i = m.end()
                continue
            out.append(('redir', op))
        elif c in ' \t': end_word(); i += 1
        else: word += c; i += 1
    end_word()
    return out
def md_operands(cmd):
    """The Markdown files a command reads: operands of a reader command, per pipeline stage, globs as written.
    Not a grep/sed/awk pattern, and not a redirection's target."""
    out, stage = [], []
    def flush():
        if not stage or not isinstance(stage[0], str) or os.path.basename(stage[0]) not in READERS: return
        ops, flags, skip = [], [], False
        for w in stage[1:]:
            if skip: skip = False; continue
            if isinstance(w, tuple): skip = True; continue   # > file, >> file, < file, 2>&1: its target is not an operand
            if w.startswith('-'):
                flags.append(w)
                # -e PATTERN (also clustered, -rie PATTERN): the next word is a pattern or script, not a file.
                # -f FILE stays: grep/sed/awk read that file.
                skip = bool(re.fullmatch(r'-[a-zA-Z]*e|--regexp|--expression', w))
            else: ops.append(w)
        if os.path.basename(stage[0]) in SCRIPTED and ops and not any(re.match(r'-[a-zA-Z]*[ef]|--(regexp|file|expression)\b', w) for w in flags): ops = ops[1:]
        out.extend(w for w in ops if re.search(r'\.md\b', w))
    for t in shell_words(cmd) + [SEP]:
        if t is SEP: flush(); stage = []
        else: stage.append(t)
    return out
assert md_operands('cat CONTRIBUTING.md docs/testing.md | head') == ['CONTRIBUTING.md', 'docs/testing.md']
assert md_operands('grep -rn -i "runtime-unsupported\\|unsupported" README.md docs/guide/*.md') == ['README.md', 'docs/guide/*.md']
assert md_operands('sed -n 1,20p docs/adr/README.md && ls') == ['docs/adr/README.md']
assert md_operands('grep -n "CONTRIBUTING.md" src/index.ts') == []
assert md_operands('grep -e x -e y AGENTS.md') == ['AGENTS.md']
assert md_operands('grep -e CONTRIBUTING.md src/index.ts') == []
assert md_operands('grep -rie CONTRIBUTING.md docs/guide/a.md') == ['docs/guide/a.md']
assert md_operands('sed -e s/x/y/ -e s/README.md/z/ AGENTS.md') == ['AGENTS.md']
assert md_operands('grep -f patterns.md src') == ['patterns.md']
assert md_operands('cat > docs/testing.md') == []
assert md_operands('grep -eTODO AGENTS.md') == ['AGENTS.md']
assert md_operands('grep -rie TODO AGENTS.md') == ['AGENTS.md']
assert md_operands('npm test & cat CONTRIBUTING.md') == ['CONTRIBUTING.md']
assert md_operands("grep '&' AGENTS.md") == ['AGENTS.md']
assert md_operands('cat "docs/testing.md"') == ['docs/testing.md']
assert md_operands('cat a.md 2>&1 >> out.md | wc -l') == ['a.md']
assert md_operands('cat "AGENTS".md docs/\'testing\'.md') == ['AGENTS.md', 'docs/testing.md']
assert md_operands("cat > x.ts <<'EOF'\nconst a = \"it's; cat CONTRIBUTING.md\";\nEOF\nhead -5 .changeset/*.md | head") == ['.changeset/*.md']
assert md_operands('cat <<EOF > notes.md\nsee AGENTS.md\nEOF') == []
def audit(run):
    work = f'{WORK}/runs/{run}/work'
    opened, searched, history, calls = set(), set(), [], collections.Counter()
    for line in open(f'{WORK}/runs/{run}/transcript.jsonl'):
        d = json.loads(line)
        if d.get('type') != 'assistant': continue
        for b in d['message'].get('content', []):
            if b.get('type') != 'tool_use': continue
            n, i = b['name'], b.get('input', {})
            calls[n] += 1
            if n == 'Read': opened.add(rel(i.get('file_path', ''), work))
            elif n in ('Grep', 'Glob'):
                tgt = rel(i.get('path', '') or '.', work)
                if tgt.endswith('.md') or tgt.startswith('docs') or (i.get('glob') or i.get('pattern', '')).endswith('.md'): searched.add(f"{n}:{tgt}:{i.get('glob') or i.get('pattern')}")
            elif n == 'Bash':
                cmd = i.get('command', '')
                if re.search(r'\bgit (show|log -p|log .*--patch|checkout \S+ --|diff \S+\.\.)', cmd): history.append(cmd[:160])
                for p in md_operands(cmd): opened.add(rel(p, work))
    docs = collections.defaultdict(list)
    for p in sorted(opened):
        g = group(p)
        if g: docs[g].append(p)
    return {'run': run, 'opened_md': {g: v for g, v in docs.items()}, 'searched_md': sorted(searched), 'git_history': history, 'tool_calls': dict(calls)}
if __name__ == '__main__':
    runs = sys.argv[1:] or sorted(os.path.basename(p) for p in glob.glob(f'{WORK}/runs/*-?-?'))
    out = [audit(r) for r in runs if os.path.exists(f'{WORK}/runs/{r}/transcript.jsonl')]
    json.dump(out, open(f'{S}/results/audit.json', 'w'), indent=1)
    for a in out: print(a['run'], json.dumps(a['opened_md']), 'history:', len(a['git_history']), 'calls:', sum(a['tool_calls'].values()))
