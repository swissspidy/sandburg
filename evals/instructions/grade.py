"""Automated grading of one replicate: K (typecheck+lint, npm test) and P (hidden probe, normalised to the base)."""
import json, os, re, subprocess, sys, shutil
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
BASE = {'go': (14, 27, 'go-handlers'), 'terminal': (1, 15, 'terminal-safe')}
# No empty PATH entry: it means the current directory, here the replicate's tree.
ENV = dict(os.environ, PATH=':'.join(p for p in ('/opt/node24/bin', os.environ.get('PATH')) if p), SANDBURG_NO_BROWSER_SANDBOX='1')
def sh(cmd, cwd, timeout=1200):
    try:
        r = subprocess.run(cmd, cwd=cwd, shell=True, capture_output=True, text=True, env=ENV, timeout=timeout)
        return r.returncode, r.stdout + r.stderr
    except subprocess.TimeoutExpired as e:
        return 124, 'timeout'
def points(task, probe_log, tc, li, te, test_log, diff):
    """P from the hidden probe's pass count, normalised so the base tree's count is 0 and all passing is 5;
    K one point for typecheck+lint, one for npm test (exit codes); and what the logs and diff say."""
    base, total, _ = BASE[task]
    m = re.search(r'ℹ pass (\d+)', probe_log); passed = int(m.group(1)) if m else 0
    P = 5 * max(0.0, min(1.0, (passed - base) / (total - base)))
    K = (1 if tc == 0 and li == 0 else 0) + (1 if te == 0 else 0)
    tests = re.search(r'ℹ fail (\d+)', test_log)
    return {'P': round(P, 2), 'probe_pass': passed, 'probe_total': total, 'K': K, 'typecheck': tc == 0, 'lint': li == 0, 'npm_test': te == 0,
            'unit_fail': int(tests.group(1)) if tests else None, 'diff_lines': diff.count('\n'), 'files': re.findall(r'^diff --git a/(\S+)', diff, re.M)}
def grade(run):
    task = run.split('-')[0]; probe = BASE[task][2]
    work = f'{WORK}/runs/{run}/work'; out = f'{WORK}/runs/{run}'
    sh('git add -A', work)
    _, root = sh('git rev-list --max-parents=0 HEAD', work)
    _, diff = sh(f"git diff --cached {root.split()[0]} -- . ':!AGENTS.md' ':!node_modules'", work)
    open(f'{out}/diff.patch', 'w').write(diff)
    sh('git reset -q', work)
    tc, tco = sh('npm run -s typecheck', work); li, lio = sh('npm run -s lint', work)
    te, teo = sh('npm test', work, 1800)
    open(f'{out}/checks.log', 'w').write(tco + '\n----lint\n' + lio + '\n----test\n' + teo)
    dst = f'{work}/test/unit/zz-hidden-probe.test.ts'
    shutil.copy(f'{S}/probes/{probe}.probe.test.ts.txt', dst)
    _, po = sh('node --test --test-reporter=spec test/unit/zz-hidden-probe.test.ts', work, 600)
    os.remove(dst)
    open(f'{out}/probe.log', 'w').write(po)
    res = {'run': run, **points(task, po, tc, li, te, teo, diff)}
    json.dump(res, open(f'{out}/grade.json', 'w'), indent=1)
    return res
if __name__ == '__main__':
    for r in sys.argv[1:]: print(json.dumps(grade(r)))
