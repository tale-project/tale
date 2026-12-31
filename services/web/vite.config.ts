import { artifactsPlugin } from '@tale/ui/seo/vite-plugin-artifacts';
import { serverBundleOnly } from '@tale/ui/vite/server-bundle';
import { yamlImports } from '@tale/ui/vite/yaml';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import viteReact from '@vitejs/plugin-react';
import type { Connect } from 'vite';
import { defineConfig } from 'vite';

import {
  RELEASES,
  RELEASES_FETCHED_AT,
} from './app/generated/releases-manifest';
import { marketingContentImports } from './lib/content/vite';
import { createReleaseFeed } from './lib/releases/feed';
import { handleReleasesRequest, RELEASES_ROUTES } from './lib/releases/route';
import { createMarketingArtifactsServer } from './lib/seo/artifacts-server';

// In dev the SSR loader is bound at the first artifact request via the
// inline plugin below. Cache is disabled so source edits show up
// immediately without a manual invalidate.
let viteSsrLoad: ((url: string) => Promise<{ html: string }>) | null = null;
const devArtifactsServer = createMarketingArtifactsServer({
  cache: false,
  ssr: {
    render: async (url) => {
      if (!viteSsrLoad) {
        throw new Error('Vite SSR loader not initialised');
      }
      return viteSsrLoad(url);
    },
  },
});

// `/api/releases` is a `server.ts` route in production. Mirror it in dev and
// preview — through the same handler — so the changelog page exercises the real
// code path locally and under Playwright.
const devReleaseFeed = createReleaseFeed({
  snapshot: RELEASES,
  snapshotFetchedAt: RELEASES_FETCHED_AT,
});

function mountReleaseFeedRoute(middlewares: Connect.Server): void {
  for (const path of RELEASES_ROUTES) {
    middlewares.use(path, (request, nodeResponse) => {
      const response = handleReleasesRequest(
        new Request(`http://localhost${path}`, {
          method: request.method ?? 'GET',
        }),
        devReleaseFeed,
      );
      nodeResponse.statusCode = response.status;
      for (const [key, value] of response.headers) {
        nodeResponse.setHeader(key, value);
      }
      void response.text().then((text) => nodeResponse.end(text));
    });
  }
}

export default defineConfig({
  // Absolute base so the SPA shell loads its assets correctly when served
  // as the fallback for nested URLs (e.g. /de/platform) — relative './assets/'
  // resolves against the request path and 404s under any /<locale>/<route>.
  base: '/',
  preview: {
    // One request per connection — Bun's node:http shim can crash `vite
    // preview` with ERR_STREAM_WRITE_AFTER_END when a keep-alive request
    // sits behind a large response it closes the socket after; see the docs
    // vite config for the full account. Preview only.
    headers: { Connection: 'close' },
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
    tsconfigPaths: true,
  },
  server: {
    port: 3001,
    // Fail loudly on a taken port instead of silently serving the next one:
    // every consumer (the Playwright webServer probe, the prerender script)
    // targets 3001 by name, so a shifted port reads as "server never came up".
    strictPort: true,
  },
  optimizeDeps: {
    // Discovery stays ON: the marketing pages pull CJS-only transitives through
    // react-markdown (`void-elements`, …) that only get their default-export
    // interop from a prebundle, and `noDiscovery` breaks every page that
    // renders markdown. Keep the explicit list as a warm-start hint only.
    include: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      '@tanstack/react-router',
      '@tanstack/react-query',
      'lucide-react',
      'framer-motion',
      'zod',
    ],
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 2000,
  },
  ssr: {
    noExternal: [
      '@tale/marketing-ui',
      '@tale/ui',
      '@tanstack/react-router',
      'framer-motion',
      'lucide-react',
      'react-i18next',
      'i18next',
      'i18next-icu',
    ],
  },
  plugins: [
    marketingContentImports(),
    yamlImports(),
    serverBundleOnly(),
    tanstackRouter({ autoCodeSplitting: true }),
    viteReact(),
    {
      // Binds the dev SSR loader the first time the artifacts plugin
      // needs it. Runs only in dev (`apply: 'serve'`).
      name: 'tale-web:bind-ssr-loader',
      apply: 'serve',
      configureServer(server) {
        viteSsrLoad = async (url) => {
          const mod = (await server.ssrLoadModule('/app/entry-server.tsx')) as {
            render: (url: string) => Promise<{ html: string }>;
          };
          return mod.render(url);
        };
      },
    },
    {
      name: 'tale-web:release-feed',
      configureServer: (server) => mountReleaseFeedRoute(server.middlewares),
      configurePreviewServer: (server) =>
        mountReleaseFeedRoute(server.middlewares),
    },
    artifactsPlugin({ server: devArtifactsServer }),
  ],
});
