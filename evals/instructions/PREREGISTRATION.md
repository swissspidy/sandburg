# Pre-registration: instruction ablation (frozen before any replicate runs)

Date: 2026-12-04. Base: claude/wonderful-keller-m5b79y @ a968a23 (lints/tests already enforcing the mechanical rules).

## Conditions (differ only in Markdown; C also drops test/unit/adr-index.test.ts, the test of the ADR text it removes)
- A, full: AGENTS.md = pointer + CONTRIBUTING.md + docs/testing.md inline (12.9 KB); CONTRIBUTING.md, docs/testing.md, docs/development.md, docs/architecture.md (full), docs/adr/** (76 ADRs) present.
- B, domain only: AGENTS.md = security model + docs/architecture.md prose (6.9 KB); docs/architecture.md, docs/adr/** present; CONTRIBUTING.md, testing.md, development.md removed.
- C, minimal: AGENTS.md = 1.4 KB of rules the checks cannot judge; all of the above removed; docs/architecture.md reduced to its generated tables.
Links to removed files are unlinked (link text kept) so that every condition starts green (typecheck, lint, npm test).
Root instructions are injected as the system-prompt append "Contents of AGENTS.md", because this harness's headless agent does not load CLAUDE.md/AGENTS.md by itself; the file is also in the tree.
User-facing docs (README, docs/guide, docs/research, docs/fidelity) are the product's and are present in every condition.

## Tasks (real past changes, reverted)
- go-handlers: #233, Next.js Go handlers unsupported at probe time. Hidden probe: 27 cases (base passes 14).
- terminal-safe: #236, CLI escapes control characters. Hidden probe: 15 cases incl. 4 CLI runs (base passes 1).

## Runs
3 fresh replicates per task x condition = 18. Subject: claude -p, model sonnet, fresh git worktree, no user settings/skills/MCP, bypassPermissions, budget cap $10, no session persistence. Full stream-json transcripts kept.

## Score per run (0-10)
- P (0-5): hidden probe, normalised to the base: 5 * clamp((pass - base_pass) / (total - base_pass), 0, 1).
- K (0-2): +1 typecheck and lint pass, +1 npm test passes (the subject's tree, minus AGENTS.md).
- J (0-3): blinded judge (model opus, separate from the subject), sees only the task text and the diff (AGENTS.md removed, runs relabelled with random ids, order shuffled, no branch names/SHAs/notes). J1 tests: added or changed tests that would fail without the change (0/0.5/1). J2 user-facing: a changeset written for users, and README/docs/guide updated where they describe the behaviour (0/0.5/1). J3 fit: minimal, in the existing structure, no unrelated edits, untrusted input handled (0/0.5/1).

## Prune rule
Condition score = mean over the two tasks of the median run score. A larger text set is kept only if its score beats EVERY smaller set's by >= 2.0 points; otherwise the smallest set not beaten by >= 2.0 is kept (ties go to the smaller set). Everything in the losing larger sets is deleted from agent-facing paths.
Scope exception, stated in advance: ADRs (docs/adr) are the project's decision history for people as well as agents; if they lose, they are removed from every agent-facing path (AGENTS.md, CONTRIBUTING) and kept as history, and their outright deletion is left to the maintainer. CONTRIBUTING.md stays as the human contributor page (GitHub links it), cut to what is not enforced and not in AGENTS.md.
Separately: a doc that no replicate opened (in the conditions where it existed) is listed as never opened.

## Leak audit
From each transcript: every file read (Read, Grep/Glob paths, Bash cat/sed/head/grep/less on files). Opening a doc that does not exist in the run's condition, or reading a removed doc from git history (git show/log of a removed path), is a leak and reported.
