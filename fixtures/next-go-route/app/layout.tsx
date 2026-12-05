import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Word counter',
  description: 'A Next.js app whose API route is written in Go',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
