import type { Plugin } from 'vite';

/**
 * Loads the packages our modules change for the whole process as they load
 * (`dayjs.extend(utc)`) anew for each test file, like those modules. For a suite
 * of `sharedWorkers`:
 *
 *     plugins: [reloadedPackages()],
 *
 * Kept for the worker, the plugin one file loaded would be there for every
 * later one, and a module that forgot to load it would pass its tests and fail
 * in production. Only what Vite transforms is loaded anew, hence `inline`; and
 * dayjs is taken from its ES modules, because the locale files of its other
 * build `require` a copy of their own.
 */
export function reloadedPackages(): Plugin {
  return {
    name: 'tale:reloaded-packages',
    config: () => ({
      resolve: {
        alias: [{ find: /^dayjs(?=\/|$)/, replacement: 'dayjs/esm' }],
      },
      test: { server: { deps: { inline: [/\/node_modules\/dayjs\//] } } },
    }),
  };
}
