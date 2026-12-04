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
                for m in re.finditer(r'(?:cat|head|tail|sed -n \S+|less|grep [^|;]*?|wc \S*)\s+((?:[\w./-]+/)?[\w.-]+\.md)\b', cmd): opened.add(rel(m.group(1), work))
    docs = collections.defaultdict(list)
    for p in sorted(opened):
        g = group(p)
        if g: docs[g].append(p)
    return {'run': run, 'opened_md': {g: v for g, v in docs.items()}, 'searched_md': sorted(searched), 'git_history': history, 'tool_calls': dict(calls)}
if __name__ == '__main__':
    runs = sys.argv[1:] or sorted(os.path.basename(p) for p in glob.glob(f'{WORK}/runs/*-?-?'))
    out = [audit(r) for r in runs if os.path.exists(f'{WORK}/runs/{r}/transcript.jsonl')]
    json.dump(out, open(f'{S}/audit.json', 'w'), indent=1)
    for a in out: print(a['run'], json.dumps(a['opened_md']), 'history:', len(a['git_history']), 'calls:', sum(a['tool_calls'].values()))
