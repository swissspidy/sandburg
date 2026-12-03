# ADR 0076: The fidelity corpus is generated where it is needed, not committed

- Status: Accepted
- Date: 2026-12-03

## Context

The fidelity corpus (ADR 0004, Decision 3) is `scripts/corpus/generate.ts`'s output for seed 1, 232 apps:
2,837 files under `corpus/`. A unit test checked that the committed copy was the generator's output, byte
for byte, so every change to the generator meant generating the corpus again and committing the result.
The weekly canary (`.github/workflows/canary.yml`) already generated its own copy (`--latest`) instead of
using the committed one.

The committed copy pins the releases of the study's day (Next.js 15.5.4, …) on purpose. Once Dependabot
alerts were enabled, its manifests raised every open alert in the repository (251), and Dependabot security
updates would have opened pull requests that change what the corpus tests and fail the byte-for-byte test.

## Decision

**`corpus/` is ignored, and the corpus is generated where it is needed.**

- `scripts/corpus/generate.ts` exports `corpusFiles` (every file, by path), `writeCorpus` (into a
  directory) and `corpusDrift` (how a directory differs from the generator's output for its
  `_corpus.json`). `_corpus.json` records `latest: true` for a `--latest` corpus. The command line is
  unchanged: `node scripts/corpus/generate.ts corpus 232 1` makes the same files as before.
- `scripts/fidelity-study.ts` refuses a corpus with a `_corpus.json` that is not the generator's output for
  it (an app's file edited, removed or added), and a missing corpus, with the command that generates it.
  Its kept passes record uncommitted changes to `scripts/`, which has the generator, so an ignored corpus
  loses nothing a pass recorded about a committed one.
- The tests generate what they use: `test/unit/corpus.test.ts` the whole corpus into a temporary directory
  (the source check's test runs on it), `test/e2e/cleared-store.test.ts` its first app.
  `scripts/esbuild-equivalence.ts` transforms the generated corpus's modules in memory, and
  `scripts/bench.ts` generates the corpus in each revision, by its own generator, for a `corpus/…` fixture.

## Consequences

- The corpus's apps are no longer browsable on GitHub: generate them locally.
- A change to the generator is a change to `scripts/` only; no regenerated corpus to commit or review.
- Dependabot has no corpus manifests to alert on or update.
- A study at an older commit generates that commit's corpus with that commit's generator.
