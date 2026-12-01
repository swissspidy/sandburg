---
'sandburg': patch
---

In the page checks (`--checks-in page`), `expect()` matches a RegExp as Playwright does, on a fresh copy: a `/g` or `/y` pattern given to `toMatch`, `toHaveText`, `toHaveURL`, `toHaveAttribute` and the other matchers no longer keeps its `lastIndex` between calls or polls, so the same pattern passes on the same text every time, and a negated check such as `expect.poll(...).not.toMatch(/error/g)` fails while the text still matches instead of passing on the poll after a match. `toHaveText` and `toContainText` with `ignoreCase: true` match a RegExp case-insensitively too, as in Playwright.
