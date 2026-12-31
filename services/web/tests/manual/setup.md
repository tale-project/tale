# Setup & smoke

Bring the marketing site up (or point at the live one) and confirm every page
loads. Every guide in this directory assumes the environment this file
produces. Run this first; run it once per session.

These are the manual / AI-directed playbooks — they drive a **running** site
through a browser. They are distinct from the automated Playwright smoke suite
([`tests/e2e/specs/smoke.spec.ts`](../e2e/specs/smoke.spec.ts)) and the vitest
i18n suite (`lib/i18n/messages.test.ts`), which boot and tear down their own
server. The site is public — **no sign-in exists or is needed**.

## 1. Pick a mode

| Mode              | Command / URL                                                                                                                                     | Forms endpoint                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **A. Live site**  | `https://tale.dev`                                                                                                                                | real — see the live-safety rule in [forms.md](suites/forms.md)                               |
| **B. Local prod** | `bun run --filter @tale/web build`, then `WEB_DISCORD_WEBHOOK_URL=<your test webhook> bun run --filter @tale/web start` → `http://localhost:3001` | works; delivery goes to **your** webhook                                              |
| **C. Local dev**  | `bun run --filter @tale/web dev` → `http://localhost:3001`                                                                                        | **absent** — `/api/forms/submit` exists only in `server.ts`; a dev submit fails (404) |

Mode A is the default for a full pass (it exercises the prerendered HTML, the
SEO artifacts, and the real form pipeline). Mode B is required for the Discord
**delivery** rows in [forms.md](suites/forms.md) — create a throwaway Discord webhook
so test submissions never reach the team channel. Mode C is fine for
everything except forms and prerendered-HTML checks ([seo.md](suites/seo.md) F-rows
need the built output or the live site — the dev server serves the unbuilt
`index.html` fallback head).

**Mode B changelog note**: `build` renders `/changelog` from the committed
snapshot of GitHub Releases (`app/generated/releases-manifest.ts`) and needs no
network. To review the page with today's releases, run
`bun run --filter @tale/web fetch-releases` first, as the site's image does: it calls
`api.github.com` and fails on a non-OK response. Export `GITHUB_TOKEN` (or
`GH_TOKEN`) if the unauthenticated rate limit (60 req/h/IP) bites. Put the snapshot
back afterwards (`git restore services/web/app/generated/releases-manifest.ts`).

## 2. Conventions

- **Routes**: English pages live at the root (`/pricing`); German and French
  are URL-prefixed (`/de/pricing`, `/fr/pricing`). `{lang}` in the guides
  means `de` or `fr` — there is **no** `/en` prefix (`/en` redirects to `/`;
  any **other** unknown prefix is a real 404, see
  [locale.md](suites/locale.md) B2).
- **Labels**: every control referenced in a guide names its i18n key
  resolvable from [`services/web/messages/en.yml`](../../messages/en.yml);
  shared-UI controls (theme/language switcher) resolve from
  `packages/ui/src/i18n/messages/en.yml` + `global.yml`. Locate by role +
  visible name, never by CSS.
- **Checkable expectations**: a URL change, an element/text that becomes
  visible, a response status, or a value that survives a reload. For
  prerendered head checks, read the **served HTML** (`curl` / view-source),
  not the hydrated DOM.
- **Screenshots**: `services/web/tests/screenshots/<YYYY-MM-DD_HH_MM>/<area>/`
  — create the folder before a run.
- **Live-site safety**: never send a real submission through the production
  contact/demo forms — every delivered submission pings the team's Discord.
  [forms.md](suites/forms.md) documents the honeypot probe that verifies the
  endpoint without delivering.

## 3. Smoke — every page loads

Visit each route and confirm it renders (hero/heading visible), no blank
screen, and no console error. Deep coverage lives in the per-area guides.

| Route                                      | Verify                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `/`                                        | hero matching `home.hero.title` in `messages/en.yml`   |
| `/platform`                                | heading matching `platformHub.title`      |
| `/platform/chat`                           | heading matching `platformChat.title`                        |
| `/platform/projects`                       | heading matching `platformProjects.title`       |
| `/platform/knowledge`                      | heading matching `platformKnowledge.title`      |
| `/platform/agents`                         | heading matching `platformAgents.title`           |
| `/platform/automations`                    | heading matching `platformAutomations.title` |
| `/platform/governance`                     | heading matching `platformGovernance.title`    |
| `/pricing`                                 | heading **How much does Tale cost?** (`pricing.title`)                  |
| `/changelog`                               | heading **What's new in Tale?** (`changelogPage.title`) + timeline      |
| `/contact`                                 | heading **Contact us** (`contact.title`) + form                         |
| `/request-demo`                            | heading **See Tale in action** (`requestDemo.title`) + form             |
| `/legal/privacy-policy`                    | legal document renders                                                  |
| `/legal/terms-of-service`                  | legal document renders                                                  |
| `/legal/data-processing-agreement`         | document + **DPA**/**TOM** tabs (`legal.tabs.*`)                        |
| `/legal/technical-organizational-measures` | document + tabs                                                         |
| `/legal/personalization`                   | legal document renders                                                  |
| `/de`                                      | German hero matching `home.hero.title` in `messages/de.yml`            |
| `/fr`                                      | French hero matching `home.hero.title` in `messages/fr.yml`                   |

```
Smoke: ___/19 routes load   Console errors: ___   Status: PASS / FAIL
```
