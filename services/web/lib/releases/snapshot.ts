/**
 * Whether `scripts/fetch-releases.ts` keeps the committed
 * `app/generated/releases-manifest.ts` instead of fetching GitHub's releases.
 * The site's image runs that script before it builds; any other build takes
 * the committed file as it is.
 *
 * `TALE_RELEASES_SNAPSHOT=committed` is for a machine that may not call
 * api.github.com: one that holds no GitHub token and shares its address with
 * others, where GitHub's limit for unsigned calls (60 an hour per address)
 * would fail the fetch at random.
 */
export function keepsCommittedReleases(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const mode = env.TALE_RELEASES_SNAPSHOT;
  if (mode === undefined || mode === '') return false;
  if (mode === 'committed') return true;
  throw new Error(
    `TALE_RELEASES_SNAPSHOT is "${mode}"; the one value it takes is "committed"`,
  );
}
