'use client';
import { useEffect, useState } from 'react';

type Result = { words: number; unique: number; top: { word: string; count: number }[]; go: string };

const SAMPLE = 'The quick brown fox jumps over the lazy dog. The dog sleeps, and the fox runs on.';

export default function Home() {
  const [runtime, setRuntime] = useState('Building the Go route…');
  const [text, setText] = useState(SAMPLE);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/api/words')
      .then((r) => r.json())
      .then((r: { go: string }) => setRuntime(`Served by ${r.go}`), (e) => setRuntime(String(e)));
  }, []);

  async function count(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await fetch('/api/words', { method: 'POST', body: text });
      setResult(await r.json());
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Word counter</h1>
      <p className="lede">
        <code>app/api/words/route.go</code> is a Next.js route handler written in Go.
      </p>
      <p role="status">{runtime}</p>
      <form onSubmit={count}>
        <label htmlFor="text">Text</label>
        <textarea id="text" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={busy}>
          {busy ? 'Counting…' : 'Count words in Go'}
        </button>
      </form>
      {result && (
        <section aria-label="Result">
          <p data-testid="summary">
            {result.words} words, {result.unique} different
          </p>
          <ol aria-label="Most used words">
            {result.top.map((t) => (
              <li key={t.word}>
                <span>{t.word}</span> <span className="count">{t.count}×</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </main>
  );
}
