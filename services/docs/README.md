# Tale documentation site

Work on Tale’s end-user documentation in `docs/{en,de,fr}` and preview it with this workspace. The site uses Vite, React, TanStack Router, and the shared `@tale/ui` Markdown components. It builds static pages with search, a sitemap, and text exports for AI clients.

## Preview the docs

From the repository root, install the workspace dependencies and start the site:

```bash
bun install --frozen-lockfile
bun run --filter @tale/docs dev
```

Open `http://localhost:3002`. The root and locale roots (`/de`, `/fr`) render the first guide
in `docs/nav.json` directly, with its canonical deep URL and the shared docs frame. Content edits reload the preview so the current page body is loaded again. This command builds the search index before starting Vite. You do not need the platform, a database, or an AI provider to preview existing pages.

After changing page titles or descriptions, rebuild the search index so search and navigation use the updated metadata:

```bash
bun run --filter @tale/docs build:search-index
```

## Find the files to change

| Change | Source |
| --- | --- |
| Page content | [`docs/en`](../../docs/en), with German and French siblings |
| Sidebar order and groups | [`docs/nav.json`](../../docs/nav.json) |
| Redirects for moved pages | [`docs/redirects.json`](../../docs/redirects.json); section folders without a page redirect to their first page in `nav.json`; every published slug stays in [`docs/published.json`](../../docs/published.json) and must keep answering |
| Answers for guessed addresses | [`lib/near-miss.ts`](lib/near-miss.ts): retired `/de-CH/…` trees, title-shaped guesses, sidebar group labels (`/de/verwaltung`) and paths translated whole (`/de/plattform/wissen/webseiten`) land on a page before the 404, or on the section their folders name (`/de/verwaltung/xyz`) |
| Site labels | `services/docs/messages/{en,de,fr,de-CH}.yml`, merged over shared `packages/ui/src/i18n/messages/` |
| Supported Markdown components | [`registry.tsx`](../../packages/ui/src/markdown/components/registry.tsx) |
| Screenshots and demo data | [`docs-screenshots`](../platform/tests/docs-screenshots/README.md) |
| Rendered page layout | [`packages/ui/src/components/docs/`](../../packages/ui/src/components/docs/), shared with [ui-docs](../ui-docs/README.md) |

Read the [docs contract](../../docs/AGENTS.md), [writing skill](../../.agents/skills/write-docs/SKILL.md), and [translation skill](../../.agents/skills/write-translations/SKILL.md) before authoring. Write each page for a concrete reader task. Confirm product instructions in the running platform and add screenshots through the capture pipeline.

Keep English, German, and French pages in sync. Swiss German message overrides are sparse; the content tree currently ships the three full locales. Register new pages in navigation; preserve old URLs with redirects when moving pages. The content tests explain individual checks in [tests/AGENTS.md](tests/AGENTS.md).

## The page layout

The locale roots (`/`, `/de`, `/fr`) render the first guide in `docs/nav.json`
directly, inside the same documentation frame as the deep guide URL. That URL
owns the canonical metadata and sitemap entry.

The reader follows a navigation rail, breadcrumb header, article, and section outline. The frame
is the shared `@tale/ui/docs/*` family, which the [design-system guide](../ui-docs/README.md)
renders too, so a change to it lands on both sites. It uses the app design language; the site
supports light and dark themes. This workspace feeds the frame its content:

| Part | Responsibility |
| --- | --- |
| `app/routes/__root.tsx` | Mount `DocsLayout` once for every page with locale, theme and offline handling. |
| `lib/content/use-docs-search-config.ts` | Provide locale-aware indexes, result breadcrumbs and search history to the shared frame. |
| `lib/content/nav-sections.ts` | Resolve `docs/nav.json` into translated rail sections, neighboring pages, and search-result ancestors. |
| `app/pages/docs-page.tsx` | Render `DocsHeader` with breadcrumbs and page actions, then `DocsArticle` with the single `h1`, body, outline, neighbors, and edit link. |
| `app/pages/not-found-page.tsx` | Rank the closest pages for `DocsNotFound`. |
| `app/components/docs/` | Keep the docs-only pieces: image and video source rebasing and the offline update banner. |

The shared PWA caches a connection screen and an external recovery script, so
the strict CSP accepts recovery even when the origin is down. Navigations that
fail, time out or return a proxy 5xx use this screen and retry automatically.
Document HTML and application bundles remain online-first. A deterministic
`pwa-build.json` changes the worker on code-only releases; long-lived tabs check
for updates every minute and when they regain focus or connectivity.
Recovery files carry SHA-256 integrity, so mixed-release bytes fail installation
and a later update check retries while the current worker remains active.

Change the shared parts in [`packages/ui/src/components/docs/`](../../packages/ui/src/components/docs/)
and check both sites. The copyright and licence footnote comes from
`@tale/ui/use-site-copyright`, also used by the marketing site. Read the [design contract](../../design/docs/README.md) and verify keyboard
access, the single article `h1`, hidden duplicate navigation, both themes, and narrow-width
wrapping. From `md` up, the header strip and the rail’s logo row end on one line whether or not
the strip holds actions; `bun run --filter @tale/ui test:browser` measures it in Chromium.

## Verify a change

```bash
bun run --filter @tale/docs build:search-index
bun run --filter @tale/docs test
bun run --filter @tale/docs build
bun run --filter @tale/docs test:prerender
bun run lint:links
```

`test` judges every link on every page, and `test:prerender` crawls the built site
through its own server. `lint:links` judges every link into the docs from app code,
the marketing site, the CLI and READMEs.

View the changed pages in the browser in all three languages. Check links, search terms a reader would use, images at content width, keyboard navigation, and a narrow viewport. The [manual test guide](tests/manual/readme.md) covers checks that static tests cannot judge.

For renderer or application changes, also run:

```bash
bun run --filter @tale/docs lint
bun run --filter @tale/docs typecheck
bun run --filter @tale/docs test:e2e
```

`test:e2e` builds its local preview by default. To reuse a complete build, build
first and set the optional Playwright setting `E2E_USE_BUILD=1`:

```bash
bunx turbo run build --filter=@tale/docs
E2E_USE_BUILD=1 bun run --filter @tale/docs test:e2e
```

CI sets this flag after its build. Leave it unset or use `0` for the normal local
E2E build.

Run the suite through `test:e2e` or `test:e2e:ui`, not a bare `bunx playwright test`.
The scripts set `PLAYWRIGHT_FORCE_ASYNC_LOADER=1`, so Playwright loads the specs through
its asynchronous ESM loader. The specs navigate with `@tale/e2e/client-page`, which imports
`jsdom`. On Node 22.21, Playwright's default synchronous loader could not load that import and
failed with `ERR_VM_MODULE_LINK_FAILURE` before any test ran. The Node the repository pins now
loads it either way, so the flag can go.

`DOCS_E2E_PORT` changes the Playwright preview port from `3002`. Use a free port when another
checkout is running: local tests reuse an existing server and can otherwise inspect the wrong
checkout. `E2E_BASE_URL` chooses the request target; it does not disable the configured local
preview process.

Use the root `bun run format` and `bun run check` for repository formatting and validation. This workspace has no separate format script.

## Build and serve

```bash
bun run --filter @tale/docs build
bun run --filter @tale/docs start
```

The build creates the search index, client and server bundles, prerendered pages, and SEO artifacts. The Bun server serves the result. Its default port is `3002`; `PORT` overrides it. `DOCS_BASE_URL` configures the path prefix when hosting under a subpath.

The sitemap omits `lastmod` because the content does not record a reliable modification
date. A fresh checkout or rebuild must not advertise every page as newly updated. Add
dates only from a source that tracks significant content changes; see
[Google's sitemap guidance](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap#additional-notes-about-xml-sitemaps).

## Route the public documentation host

The bundled proxy serves prose documentation on its own host. `DOCS_URL` chooses
that origin and defaults to `https://docs.<HOST>`; the deployment must include
`docs:3002` and provide DNS and TLS for the hostname. The platform origin’s
`/docs` page is the interactive API reference, not this site.

`DOCS_BASE_URL` is a path prefix, not a hostname. Use the same prefix when building
and serving a docs image. The SEO build tooling uses `TALE_DOCS_URL` for its docs
origin; changing Caddy routing alone does not rewrite links in existing client
bundles. See the [proxy README](../proxy/README.md) for route and failure handling.

## Configure optional error reporting

Set `SENTRY_DSN` at runtime to report errors to a Sentry-compatible receiver such as GlitchTip. `SENTRY_ENVIRONMENT` defaults to `NODE_ENV`, and `TALE_VERSION` identifies the release. Remote receivers require HTTPS; loopback HTTP supports local tests. Without a DSN, error reporting stays off.

The server injects selected public configuration into escaped inert JSON. Reports retain error type, release, and compiled stack locations. They remove messages, form fields, request headers, cookies, query strings, user identity, breadcrumbs, and source context. Tracing, replay, session collection, logging, and performance instrumentation stay off. The implementation lives in `@tale/ui/monitoring` and `@tale/ui/server`.

For a web/docs-only release, use the `Release` workflow’s `sites_only` option with a distinct version. It builds and tests web, docs, and ui-docs images without publishing platform images, CLI assets, a full Tale release, or latest tags.

## Optional aggregate analytics

Analytics is disabled by default. Set `UMAMI_URL`, `UMAMI_WEBSITE_ID` and server-only
`UMAMI_PROXY_TOKEN` in the production service’s runtime environment to enable it. Recreate the
service after changing these values; clearing the website ID disables collection without an
image rebuild. The Vite development server does not inject this configuration.

The shared `@tale/ui/analytics` implementation loads the tracker through `/_a/script.js` and
sends curated pageviews through `/_a/api/send`. A configured base path prefixes those URLs.
Only the website ID and proxy path enter the browser; the collector origin and token remain on
the server. Known public paths and private route templates omit queries, page titles and
resource IDs. Do Not Track and Global Privacy Control disable collection.

The collector gateway must authenticate `GET /_collect/script.js` and `POST /_collect/api/send`
with the configured bearer token. Edge Caddy must overwrite `X-Analytics-Client-IP` from its
trusted client address. Keep application ports private and configure trusted proxy ranges when
another proxy sits in front. The server forwards the validated IP, browser User-Agent and
required Umami headers; it drops browser cookies, credentials and referrer headers.

See the [environment reference](../../docs/en/self-hosted/configuration/environment-reference.md)
and [observability guide](../../docs/en/self-hosted/configuration/observability-config.md) for the
collector contract, collected fields, opt-outs and verification steps.
