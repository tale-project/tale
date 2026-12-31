import { fileURLToPath } from 'node:url';

/** @type {import('postcss-load-config').Config} */
const config = {
  plugins: {
    // Tailwind scans its base for class names, by default the directory the
    // build runs in, tests and tooling included. The app is the base, and
    // `app/globals.css` names the other sources.
    '@tailwindcss/postcss': {
      base: fileURLToPath(new URL('./app', import.meta.url)),
    },
  },
};

export default config;
