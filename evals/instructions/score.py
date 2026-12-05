"""Scorecard: P + K + J per run, medians per task x condition, condition scores and the pre-registered prune rule."""
import json, os, statistics as st, glob, gzip
from judge import valid
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
def result_line(d):
    """The last stream-json result event of a run in directory d (transcript.jsonl, or results/' gzipped copy);
    None if the run ended without one. A run without a transcript stops the scorecard: it is no evidence of a run."""
    p = f'{d}/transcript.jsonl'
    f = open(p, encoding='utf-8') if os.path.exists(p) else gzip.open(p + '.gz', 'rt', encoding='utf-8') if os.path.exists(p + '.gz') else None
    if f is None: raise SystemExit(f'{os.path.basename(d)}: no transcript (transcript.jsonl or transcript.jsonl.gz)')
    with f: res = [json.loads(l) for l in f if '"type":"result"' in l]
    return res[-1] if res else None
def prune(cond):
    """The condition the pre-registered rule keeps. The rule has two clauses that can disagree (C=7, B=8.5,
    A=9.5: no larger set beats every smaller one by 2.0, yet C is beaten by A). It states no precedence, so
    both readings are computed and a result is returned only where they agree; otherwise this stops instead
    of choosing one after the fact."""
    order = ['C', 'B', 'A']
    strict = next(c for c in reversed(order) if all(cond[c] - cond[s] >= 2.0 for s in order[:order.index(c)]))  # C if none
    fallback = next(c for i, c in enumerate(order) if not any(cond[l] - cond[c] >= 2.0 for l in order[i + 1:]))
    if strict != fallback: raise SystemExit(f'prune rule ambiguous for {cond}: "beats every smaller set" keeps {strict}, "smallest not beaten" keeps {fallback}')
    return strict
def scorecard(runs, key, judge, audit):
    """rows, medians, condition scores and the kept condition, from runs/*/grade.json and the results files."""
    J = {r: judge.get(b) for b, r in key.items()}  # the key decides; a judgment it does not name is ignored
    audit = {a['run']: a for a in audit}
    rows = []
    for g in sorted(glob.glob(f'{runs}/*/grade.json')):
        r = json.load(open(g)); j = J.get(r['run'])
        if not valid(j): raise SystemExit(f"{r['run']}: no valid judgment (J1-J3 each 0, 0.5 or 1): {j}")
        r['J'] = sum(j[k] for k in ('J1', 'J2', 'J3')); r['J1'], r['J2'], r['J3'] = j['J1'], j['J2'], j['J3']
        r['score'] = round(r['P'] + r['K'] + r['J'], 2)
        res = result_line(os.path.dirname(g))
        r['cost'] = round(res.get('total_cost_usd', 0), 2) if res else None; r['turns'] = res.get('num_turns') if res else None
        r['opened_md'] = audit.get(r['run'], {}).get('opened_md', {})
        rows.append(r)
    med = {}
    for t in ('go', 'terminal'):
        for c in 'ABC':
            xs = [r['score'] for r in rows if r['run'].startswith(f'{t}-{c}-')]
            if not xs: raise SystemExit(f'no graded run for {t}-{c}')
            med[(t, c)] = st.median(xs)
    cond = {c: round(st.mean([med[('go', c)], med[('terminal', c)]]), 2) for c in 'ABC'}
    return {'rows': rows, 'medians': {f'{t}-{c}': v for (t, c), v in med.items()}, 'condition': cond, 'keep': prune(cond)}
def main(runs=None):
    load = lambda n: json.load(open(f'{S}/results/{n}'))
    card = scorecard(runs or f'{WORK}/runs', load('key.json'), load('judge.json'), load('audit.json'))
    with open(f'{S}/results/scorecard.json', 'w') as f: json.dump(card, f, indent=1)
    print('run            P     K  J1  J2  J3  score  cost  turns  opened docs')
    for r in card['rows']: print(f"{r['run']:<14} {r['P']:<5} {r['K']}  {r['J1']}  {r['J2']}  {r['J3']}  {r['score']:<5}  {r['cost']}  {r['turns']}  {','.join(r['opened_md'])}")
    print('medians', card['medians']); print('condition', card['condition'], 'keep', card['keep'])
if __name__ == '__main__':
    main()
