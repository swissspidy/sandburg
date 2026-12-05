#!/bin/bash
# build_cond.sh <task> <A|B|C>: branch <task>-<cond> = task-<task> + the condition's text, and nothing else.
set -e
S=$(cd "$(dirname "$0")" && pwd); WORK=${EVAL_WORK:-/tmp/sandburg-eval}; REPO=$(cd "$S/../.." && pwd); task=$1; c=$2
cd "$WORK/repo"; export PATH=/opt/node24/bin:$PATH
# Built on a work branch; <task>-<cond> is removed now and named only once the build succeeds, so a refused
# or failed build leaves no branch for run_one.sh to snapshot under that condition's name.
# -f: a refused earlier build may have left staged deletions behind.
git checkout -q -f -B build-$task-$c task-$task
git branch -q -D $task-$c 2>/dev/null || true
cp "$S/text/AGENTS.$c.md" AGENTS.md
if [ $c != A ]; then git rm -q CONTRIBUTING.md docs/testing.md docs/development.md; fi
if [ $c = C ]; then
  git rm -q -r docs/adr test/unit/adr-index.test.ts
  python3 - <<'PY'
s=open('docs/architecture.md').read()
a=s.index('<!-- architecture:begin')
open('docs/architecture.md','w').write('# Architecture\n\n'+s[a:])
PY
fi
# Unlink what points at removed text, until every link resolves (node scripts/doc-links.ts).
for i in 1 2 3 4 5; do
  out=$(node scripts/doc-links.ts 2>&1 >/dev/null || true)
  [ -z "$out" ] && break
  printf '%s\n' "$out" | python3 -c '
import sys,re
for line in sys.stdin:
    m=re.match(r"(.+?): (\S+) \(", line)
    if not m: continue
    f,t=m.groups(); s=open(f).read()
    s=s.replace("]("+t+")","]()" )
    s=re.sub(r"\[([^\]]*)\]\(\)", r"\1", s)
    s=re.sub(r"^ {0,3}\[[^\]]+\]:\s*<?"+re.escape(t)+r">?.*\n", "", s, flags=re.M)
    open(f,"w").write(s)
'
done
node scripts/doc-links.ts >/dev/null || { echo "build_cond.sh: links still broken in $task-$c" >&2; exit 1; }
git add -A; git commit -qm "condition $c"
git branch -q -M $task-$c
echo "$task-$c $(git rev-parse --short HEAD)"
