# Instruction ablation

Does the text an agent is given (AGENTS.md, CONTRIBUTING.md, docs/testing.md, docs/development.md,
docs/architecture.md, the ADRs) change what it ships here, once the rules it states are lints and tests?
The design, rubric and prune rule are in [PREREGISTRATION.md](PREREGISTRATION.md), frozen before the
first run (sha256 `ac4315b6…a831`).

## Result (2026-12-04, subject Sonnet 5.5, judge Opus 5.5)

| condition | text in context | go-handlers median | terminal-safe median | score |
|---|---|---:|---:|---:|
| A full | 12.9 KB AGENTS.md + CONTRIBUTING, testing, development, architecture, 76 ADRs | 8.62 | 9.00 | 8.81 |
| B domain | 6.9 KB architecture/security + architecture.md, ADRs | 8.62 | 8.00 | 8.31 |
| C minimal | 1.4 KB AGENTS.md | 9.12 | 9.00 | **9.06** |

Prune rule: a larger set stays only if it beats every smaller one by ≥ 2.0. Neither does: C is kept
(it is now the repository's AGENTS.md, byte for byte).
The rule's two clauses ("beats every smaller set", "else the smallest not beaten") can disagree for some
scores and it names no precedence; score.py computes both and stops if they differ. Here no two conditions
are 2.0 apart, so both keep C.

- No replicate opened CONTRIBUTING.md, docs/testing.md, docs/development.md, docs/architecture.md or an
  ADR, in any condition where they existed (audit.py, over every tool call). No leaks: no run read a
  removed doc, from the tree or git history (each run had a one-commit snapshot).
  The Markdown runs did read: existing changesets, as examples to copy (14 of 18 runs: A 5, B 3, C 6;
  none of B's three terminal-safe runs), and product docs once (go-C-3 grepped README.md and
  docs/guide/*.md for the routing table it had to update).
- Where text helped: B (no process text) wrote no changeset in 3/3 terminal-safe runs; A and C did in
  6/6, and none of those three B runs looked at an existing changeset. The new CI changeset check
  (scripts/changeset-check.ts) now catches that without text.
- Where it hurt: nowhere measurable; A's 9× more text bought nothing over C.
- Common misses, all conditions: a `"goRoutes: true"` inside a string counted as set (8/9; the
  repository's test already covers it), the README's "Not supported" row not updated (8/9), no
  CLI-level test (judge). One run left a lint error (`npm run lint` catches it).
- Grader correction, disclosed: probe v1 (probes/go-handlers.probe.v1.test.ts.txt) gave every
  `project.packageJson` Next.js 16.5 whatever the files said, and had proxy.go cases without an app
  directory, which the task text leaves undefined. v2 fixes both, for every run alike; v1 gives the same
  medians for every condition (1.15), so the decision is unchanged.

## Running it again

```sh
for t in go terminal; do for c in A B C; do ./build_cond.sh $t $c; done; done   # needs $EVAL_WORK/repo with task-go, task-terminal branches
xargs -P 3 -L 1 ./run_one.sh < jobs.txt
python3 audit.py && python3 grade.py go-A-1 …  && python3 judge.py go-A-1 … && python3 score.py
```

`npm run test:evals` (CI runs it) tests the scripts: the shell-read parser, scoring, the prune rule, the
judge's merge with the model stubbed, the shell scripts' guards, and that audit.json, scorecard.json and
each grade's probe score rebuild from the committed runs.

results/ holds every run's diff, probe log, grade and gzipped transcript, the blinded judge's scores
and the id key.
