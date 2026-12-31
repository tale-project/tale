import type { Plugin } from 'vite';

/**
 * Keeps `public/` out of a server bundle (`vite build --ssr`).
 *
 * Vite copies the directory into every output. The client's serves it; the
 * server bundle is imported by the prerender and by the site's server, which
 * never read a file beside it. The docs site's held a second copy of every
 * tutorial video, 245 MB written, cached and, for a site whose image carries
 * the bundle, shipped with each build.
 */
export function serverBundleOnly(): Plugin {
  return {
    name: 'tale:server-bundle-only',
    apply: 'build',
    config(_config, { isSsrBuild }) {
      return isSsrBuild ? { build: { copyPublicDir: false } } : undefined;
    },
  };
}
