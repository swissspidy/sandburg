import type { Checks } from '../../src/index.ts';

export default {
  'the Go route answers': async ({ app, expect }) => {
    // The first request builds the route with Go's toolchain (WebAssembly), which takes a while.
    await expect(app.getByRole('main').getByRole('status')).toHaveText(/^Served by go1\.\d+\.\d+ on wasip1\/wasm$/, { timeout: 90_000 });
  },
  'the Go route counts words': async ({ app, expect }) => {
    await app.getByLabel('Text').fill('Go go gadget, go!');
    await app.getByRole('button', { name: 'Count words in Go' }).click();
    await expect(app.getByTestId('summary')).toHaveText('4 words, 2 different');
    await expect(app.getByRole('list', { name: 'Most used words' }).getByRole('listitem').first()).toHaveText('go 3×');
  },
} satisfies Checks;
