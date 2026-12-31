import { fileURLToPath } from 'node:url';

/** @type {import('postcss-load-config').Config} */
const config = {
  plugins: {
    // Tailwind scans its base for class names, by default the directory the
    // build runs in: the backend, the tests and the manual guide too, whose
    // words became rules in the shipped stylesheet, and any edit to them a
    // reason to build it again. The app is the base; `app/globals.css` names
    // the other sources that ship, and leaves the tests out.
    '@tailwindcss/postcss': {
      base: fileURLToPath(new URL('./app', import.meta.url)),
    },
  },
};

export default config;
