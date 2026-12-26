/**
 * Whether a build keeps the committed `app/generated/releases-manifest.ts`
 * instead of fetching GitHub's releases (`scripts/fetch-releases.ts`).
 *
 * `TALE_RELEASES_SNAPSHOT=committed` is for a runner that may not call
 * api.github.com: one that holds no GitHub token and shares its address with
 * other runners, where GitHub's limit for unsigned calls (60 an hour per
 * address) would fail builds at random. Forgejo's CI lane is one
 * (`tools/cli/scripts/forgejo-port`).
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
