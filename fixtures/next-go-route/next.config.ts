import type { NextConfig } from 'next';

// Go route handlers (route.go) are experimental in Next.js 16.5.
const nextConfig: NextConfig = { experimental: { goRoutes: true } };

export default nextConfig;
