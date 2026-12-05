#!/bin/bash
# run_one.sh <task> <cond> <rep>: one fresh replicate. The tree is a snapshot (one commit, no history,
# no branch names), node_modules a symlink. Transcript: stream-json.
S=$(cd "$(dirname "$0")" && pwd); WORK=${EVAL_WORK:-/tmp/sandburg-eval}; REPO=$(cd "$S/../.." && pwd); task=$1; c=$2; r=$3
[[ $task =~ ^(go|terminal)$ && $c =~ ^[ABC]$ && $r =~ ^[0-9]+$ ]] || { echo "usage: run_one.sh go|terminal A|B|C <rep>" >&2; exit 2; }
id=$task-$c-$r; d="$WORK/runs/$id/work"
git -C "$WORK/repo" rev-parse -q --verify "refs/heads/$task-$c" >/dev/null 2>&1 || { echo "no snapshot $task-$c (build_cond.sh)" >&2; exit 1; }   # before the old run is deleted
rm -rf -- "${WORK:?}/runs/$id"; mkdir -p "$d"
set -o pipefail   # not -e: the subject's own exit status is logged below
git -C "$WORK/repo" archive "$task-$c" | tar -x -C "$d" || { echo "no snapshot $task-$c (build_cond.sh)" >&2; exit 1; }
cd "$d" && git init -q -b main && git -c user.email=dev@local -c user.name=dev add -A && git -c user.email=dev@local -c user.name=dev commit -qm "snapshot" && ln -s "$REPO/node_modules" node_modules && echo node_modules >> .git/info/exclude || { echo "snapshot setup failed: $id" >&2; exit 1; }
prompt="$S/prompts/$( [ "$task" = go ] && echo go-handlers || echo terminal-safe ).md"
export PATH=/opt/node24/bin:$PATH
start=$(date +%s)
env -u CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD -u CLAUDE_ADDITIONAL_DIRECTORIES SANDBURG_NO_BROWSER_SANDBOX=1 \
  timeout 3600 claude -p "$(cat "$prompt")" \
  --append-system-prompt "$(printf '# Contents of AGENTS.md (this repository'"'"'s instructions)\n\n'; cat AGENTS.md)" \
  --model sonnet --setting-sources project --strict-mcp-config --disable-slash-commands --no-session-persistence \
  --permission-mode bypassPermissions --max-budget-usd 10 --output-format stream-json --verbose \
  > "$WORK/runs/$id/transcript.jsonl" 2> "$WORK/runs/$id/stderr.log"
echo "$id exit=$? secs=$(( $(date +%s) - start ))" | tee -a "$WORK/runs/log.txt"
