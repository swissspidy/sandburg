"""Scorecard: P + K + J per run, medians per task x condition, condition scores and the pre-registered prune rule."""
import json, os, statistics as st, glob
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
key = json.load(open(f'{S}/results/key.json')); judge = json.load(open(f'{S}/results/judge.json'))
J = {key[b]: v for b, v in judge.items()}
audit = {a['run']: a for a in json.load(open(f'{S}/results/audit.json'))}
rows = []
for g in sorted(glob.glob(f'{WORK}/runs/*/grade.json')):
    r = json.load(open(g)); j = J.get(r['run'])
    if not j or any(j.get(k) not in (0, 0.5, 1) for k in ('J1', 'J2', 'J3')): raise SystemExit(f"{r['run']}: no valid judgment (J1-J3 each 0, 0.5 or 1): {j}")
    r['J'] = sum(j[k] for k in ('J1', 'J2', 'J3')); r['J1'], r['J2'], r['J3'] = j.get('J1'), j.get('J2'), j.get('J3')
    r['score'] = round(r['P'] + r['K'] + r['J'], 2)
    res = [json.loads(l) for l in open(os.path.join(os.path.dirname(g), 'transcript.jsonl')) if '"type":"result"' in l]
    r['cost'] = round(res[-1].get('total_cost_usd', 0), 2) if res else None; r['turns'] = res[-1].get('num_turns') if res else None
    r['opened_md'] = audit.get(r['run'], {}).get('opened_md', {})
    rows.append(r)
med = {}
for t in ('go', 'terminal'):
    for c in 'ABC':
        xs = [r['score'] for r in rows if r['run'].startswith(f'{t}-{c}-')]
        med[(t, c)] = st.median(xs) if xs else None
cond = {c: round(st.mean([med[('go', c)], med[('terminal', c)]]), 2) for c in 'ABC'}
# Keep a larger set only if it beats EVERY smaller set by >= 2.0; else the smallest not beaten by >= 2.0.
order = ['C', 'B', 'A']
keep = next(c for i, c in enumerate(order) if not any(cond[l] - cond[c] >= 2.0 for l in order[i + 1:]))
json.dump({'rows': rows, 'medians': {f'{t}-{c}': v for (t, c), v in med.items()}, 'condition': cond, 'keep': keep}, open(f'{S}/results/scorecard.json', 'w'), indent=1)
print('run            P     K  J1  J2  J3  score  cost  turns  opened docs')
for r in rows: print(f"{r['run']:<14} {r['P']:<5} {r['K']}  {r['J1']}  {r['J2']}  {r['J3']}  {r['score']:<5}  {r['cost']}  {r['turns']}  {','.join(r['opened_md'])}")
print('medians', {f'{t}-{c}': v for (t, c), v in med.items()}); print('condition', cond, 'keep', keep)
