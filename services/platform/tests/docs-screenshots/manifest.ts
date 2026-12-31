/**
 * The declarative shot manifest — the single registry of every docs
 * screenshot. One entry per committed image: the route, the interactions that
 * reach the state, the readiness gate, and the crop. Regeneration is
 * `bun run docs:screenshots [-- --only <name>]`; an image that is not
 * declared here does not ship (`services/docs/tests/image-manifest.test.ts`).
 *
 * Conventions:
 *   - `name` is the dash-case output filename (content-named, never numbered);
 *     `section` picks the output dir `services/docs/public/images/<section>/`.
 *   - Locators resolve labels through the capture locale's `t()` — never a
 *     hardcoded English literal.
 *   - `readyWhen` waits on authoritative state (a locator), never on time.
 *   - `capture.element` crops to a region; omit for the full viewport.
 */

import { expect, type Locator, type Page } from '@playwright/test';
import {
  DEFAULT_SANDBOX_QUOTA,
  DEFAULT_SANDBOX_WORKSPACES,
  sandboxQuotaTotal,
} from '@tale/shared/schemas/governance';

import {
  composer as chatComposer,
  messageLog as chatMessageLog,
  sendButton as chatSendButton,
} from '../e2e/helpers/chat';
import { TIMEOUT } from '../e2e/helpers/env';
import { labelStart } from '../e2e/helpers/forms';
import { ensureDemoAgents, openConsentPage } from './agent-demo';
import {
  DEMO_AGENTS,
  DEMO_APPROVAL_ALLOWANCE,
  DEMO_CHAT_PROMPTS,
  DEMO_CONSENT_AGENT,
  DEMO_DATA_NOTICE,
  DEMO_DOCUMENTS,
  DEMO_EMPTY_DOCUMENT,
  DEMO_FAILED_RUN,
  DEMO_HTTP,
  DEMO_INBOX,
  DEMO_KNOWLEDGE_SEARCH,
  DEMO_NOTIFY,
  DEMO_TASK_CREATE,
  DEMO_TASK_DIGEST,
  DEMO_TESTS,
  DEMO_KNOWLEDGE_ENTRIES,
  DEMO_LAUNCH_TASK_DETAIL,
  DEMO_MEMBERS,
  DEMO_ORG_NAME,
  DEMO_OWNER,
  DEMO_PASSKEY_NAME,
  DEMO_PROJECT_AGENTS,
  DEMO_PROJECT_FILES,
  DEMO_PRODUCTS,
  DEMO_PROJECTS,
  DEMO_PROVIDER_CREDENTIAL,
  DEMO_SKILLS,
  DEMO_SSO_EXAMPLE,
  DEMO_TEST_RUN,
  DEMO_TRIGGER_SKIP,
  DEMO_VERSIONS,
  DEMO_WEBDAV_RETIRED_LABEL,
  DEMO_WEBHOOK,
  MOCK_PROVIDER_DISPLAY_NAME,
  MOCK_PROVIDER_SLUG,
} from './demo-content';
import { t } from './i18n';
import { removeMetricsHistory, writeMetricsHistory } from './metrics-history';
import { fillHttpCredentialForm } from './seed-demo-org';

const composer = (page: Page): Locator => chatComposer(page, t);
const messageLog = (page: Page): Locator => chatMessageLog(page, t);
const sendButton = (page: Page): Locator => chatSendButton(page, t);
// The unread-count badge contributes a suffix to the radio's accessible name.
const inboxView = (page: Page): Locator =>
  page.getByRole('radio', { name: labelStart(t('home.views.inbox')) });
const labelPrefix = (key: string): string => t(key).split('{')[0].trim();

export interface ShotContext {
  readonly orgId: string;
  /** Thread ids recorded by the seeder, keyed by their prompt. */
  readonly threads: ReadonlyMap<string, string>;
  /** Project ids recorded by the seeder, keyed by project name. */
  readonly projects: ReadonlyMap<string, string>;
}

export interface Shot {
  /** Dash-case output name → `<name>.webp`. */
  readonly name: string;
  /** Docs image section dir under `services/docs/public/images/`. */
  readonly section:
    | 'get-started'
    | 'platform'
    | 'self-hosted'
    | 'cloud'
    | 'develop'
    | 'tutorials';
  /** App route; `:orgId` is substituted from the context. */
  readonly route: string;
  /** Drive the page into the target state (open menus, focus fields, …). */
  readonly prepare?: (page: Page, ctx: ShotContext) => Promise<void>;
  /** The authoritative "state reached" gate. */
  readonly readyWhen: (page: Page, ctx: ShotContext) => Locator;
  /** Confirm a native route-topic control after data readiness. Required for
   * marketing captures, whose synthetic names may be the same in every language. */
  readonly localizedReadyWhen?: (page: Page, ctx: ShotContext) => Locator;
  /**
   * Sanitization ONLY — run after `readyWhen`, before the screenshot.
   * Replace instance-local values (loopback URLs, machine hostnames) with
   * their production-shaped equivalents so a published image never shows
   * the capture rig. Never fabricate content that would not exist.
   */
  readonly sanitize?: (page: Page, ctx: ShotContext) => Promise<void>;
  /** Element crop; omit for the full viewport. */
  readonly capture?: (page: Page, ctx: ShotContext) => Locator;
  /**
   * Put back org state that `prepare` changed and other shots would
   * otherwise photograph (a setting that shows up on every chat screen).
   * Runs after the capture, and after a failed one too.
   */
  readonly restore?: (page: Page, ctx: ShotContext) => Promise<void>;
  /** Viewport override (default 1440×900). */
  readonly viewport?: { width: number; height: number };
}

const chatThreadRoute = (ctx: ShotContext, prompt: string): string => {
  const threadId = ctx.threads.get(prompt);
  if (!threadId) {
    throw new Error(
      `No seeded thread for prompt "${prompt}" — run without --skip-seed.`,
    );
  }
  // Fully resolved — `:orgId` substitution only happens on `shot.route`,
  // never on URLs a `prepare` callback navigates to itself.
  return `/dashboard/${ctx.orgId}/chat/${threadId}`;
};

/**
 * A metrics page over two months of past work. The past is written for the
 * shot and taken out again after it, so no other shot shows it. The page masks
 * its figures until its reads answer (`aria-busy`).
 */
function metricsShot({
  name,
  page: metricsPage,
  viewport,
  open,
}: Pick<Shot, 'name' | 'viewport'> & {
  page: 'overview' | 'usage' | 'chats' | 'runs' | 'projects';
  /** Opens what the shot is about, once the figures are there. */
  open?: (page: Page) => Promise<void>;
}): Shot {
  const figures = (page: Page) =>
    page.getByRole('region', {
      name: t(`metrics.groups.${metricsPage}`),
      exact: true,
    });
  const settled = (page: Page) =>
    expect(page.locator('[aria-busy="true"]')).toHaveCount(0, {
      timeout: TIMEOUT.FIRST_PAINT,
    });
  return {
    name,
    section: 'platform',
    route: `/dashboard/:orgId/settings/metrics/${metricsPage}`,
    viewport,
    prepare: async (page, { orgId }) => {
      await writeMetricsHistory(orgId);
      await page.reload();
      await expect(figures(page)).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await settled(page);
      await open?.(page);
      await settled(page);
      // Off the figures: a pointer left where a row was opens a tooltip.
      await page.mouse.move(0, 0);
    },
    readyWhen: figures,
    restore: async (_page, { orgId }) => removeMetricsHistory(orgId),
  };
}

/** A label as a literal inside a RegExp. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FEEDBACK_PROMPT = DEMO_CHAT_PROMPTS[0];
/**
 * A chat that ends in work needing a file, handed to a project agent. Named
 * by its words, not its place in the seed list: the launch checklist is no
 * seeded chat any more (`chat-arena-split` asks it in a chat of its own).
 */
const TASK_HANDOFF_PROMPT =
  'Plan the quarterly business review agenda for Friday';

/** The Confidentiality notice section on Governance > Policies & Limits. */
const dataNoticeSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.dataNotice.title'),
    exact: true,
  });

const dataNoticeSwitch = (page: Page): Locator =>
  dataNoticeSection(page).getByRole('switch', {
    name: t('governance.dataNotice.enabledLabel'),
    exact: true,
  });

/** The Skill sharing section on Governance > Policies & Limits. */
const skillSharingSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.skillSharing.title'),
    exact: true,
  });

/** The Image generation section on Governance > Models. */
const imageGenerationSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.imageGeneration.title'),
    exact: true,
  });

/** The Chat tools section on Governance > Policies & Limits. */
const chatToolsSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.chatTools.title'),
    exact: true,
  });

/** The Model endpoints for API keys section on Governance > Models. */
const modelEndpointsSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.modelAccess.modelApi.title'),
    exact: true,
  });

/** The Standard agent section on Governance > Models. */
const standardAgentSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('governance.standardAgent.title'),
    exact: true,
  });

/** A capture-rig value and what a customer's page shows in its place. */
type RigSwap = readonly [rig: string, real: string];

/**
 * The mock gateway as the vendor it stands in for: the seeded credential
 * sits on the offline mock, while a customer's row names a real provider.
 */
const RIG_SWAPS: readonly RigSwap[] = [
  [MOCK_PROVIDER_DISPLAY_NAME, 'OpenRouter'],
  // The slug alone (`e2e-mock · model`) and as a model id's prefix.
  [MOCK_PROVIDER_SLUG, 'openrouter'],
  // The mock catalog's placeholder model, as a model the demo
  // organization's model access already names.
  ['e2e-chat-model', 'google/gemini-3-flash-preview'],
];

/**
 * Secrets the rig mints for a shot, as regular expressions (source text,
 * every match swapped): a sandbox join token becomes the stand-in the Add a
 * device dialog itself shows while it mints one, so a published image never
 * holds a usable secret.
 */
const RIG_SECRETS: readonly RigSwap[] = [
  ['tsdj_[0-9a-f]{64}', `tsdj_${'0'.repeat(64)}`],
];

/**
 * The one sanitizer for frames that show the capture rig: the page's own
 * origin (a redirect URL, a connection URL, an API endpoint, a link the app
 * builds from `window.location`), the mock gateway's names and the rig's
 * secrets become what a customer's page shows, in text and in read-only
 * fields alike, so no published image shows the rig. The origins are the
 * page's own and the ones the deployment reports (`SITE_URL`,
 * `SITE_ORIGINS`), so a stack on another port or host name (`E2E_BASE_URL`)
 * is sanitized too. It keeps swapping until the capture: a field a late
 * query remounts or refills prints the rig's values again, after the pass
 * that ran when the shot was ready.
 */
const replaceRigNames = async (page: Page): Promise<void> => {
  await page.evaluate(
    ({ swaps, secrets }) => {
      const environment = (
        window as Window & {
          __ENV__?: { SITE_URL?: string; SITE_ORIGINS?: string[] };
        }
      ).__ENV__;
      // The app prints absolute URLs from the origins the deployment
      // reports, which a capture on another host name does not share.
      const origins = new Set(
        [
          window.location.href,
          environment?.SITE_URL,
          ...(environment?.SITE_ORIGINS ?? []),
        ]
          .filter(
            (url): url is string => url !== undefined && URL.canParse(url),
          )
          .map((url) => new URL(url).origin),
      );
      const literals: RigSwap[] = [
        ...[...origins].map((origin): RigSwap => [
          origin,
          'https://tale.yourcompany.com',
        ]),
        ...swaps,
      ];
      const matchers = secrets.map(
        ([source, real]) => [new RegExp(source, 'g'), real] as const,
      );
      const swap = (text: string): string =>
        matchers.reduce(
          (out, [pattern, real]) => out.replace(pattern, real),
          literals.reduce(
            (out, [rig, real]) => out.split(rig).join(real),
            text,
          ),
        );
      const sweep = (): void => {
        const walker = document.createTreeWalker(
          document.body,
          NodeFilter.SHOW_TEXT,
        );
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent ?? '';
          const next = swap(text);
          if (next !== text) node.textContent = next;
        }
        for (const field of document.querySelectorAll<
          HTMLInputElement | HTMLTextAreaElement
        >('input, textarea')) {
          // The default too: React writes a controlled field's value back
          // without a trace, but then re-syncs a default that differs from
          // it, and the observer sees that attribute change.
          for (const key of ['value', 'defaultValue'] as const) {
            const next = swap(field[key]);
            if (next !== field[key]) field[key] = next;
          }
        }
      };
      sweep();
      // Swapping is idempotent: the pass a swap itself triggers finds
      // nothing left to change, so the observer settles.
      new MutationObserver(sweep).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['value'],
      });
    },
    { swaps: RIG_SWAPS, secrets: RIG_SECRETS },
  );
};

/** Flip the notice switch and wait for its instant save to land. */
async function setDataNotice(page: Page, on: boolean): Promise<void> {
  const toggle = dataNoticeSwitch(page);
  await expect(toggle).toBeEnabled({ timeout: TIMEOUT.FIRST_PAINT });
  if ((await toggle.isChecked()) === on) return;
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response
        .url()
        .includes('/governance/policies/data_classification_notice'),
  );
  await toggle.click();
  expect((await saved).ok()).toBe(true);
  await expect(toggle).toBeChecked({ checked: on });
}
const RELAUNCH_PROJECT = DEMO_PROJECTS[0].name;
/** The Add budget rule dialog on Policies & Limits. */
const budgetRuleDialog = (page: Page): Locator =>
  page.getByRole('dialog', {
    name: t('governance.budgets.addRuleDialogTitle'),
  });
/** The seeded project without agents of its own. */
const ONBOARDING_PROJECT = DEMO_PROJECTS[1].name;

/** The tasks a conversation handed over, above its message box. */
const chatTaskTray = (page: Page): Locator =>
  page.getByRole('region', { name: t('chat.taskTray.label'), exact: true });

/**
 * Hand the relaunch chat over: the header's Create task → the project step
 * → the task dialog drafted from the chat, with the project's first agent
 * as the assignee (it has two, so none is picked for you). Answers the
 * dialog.
 */
async function openChatHandover(
  page: Page,
  ctx: ShotContext,
): Promise<Locator> {
  await page.goto(chatThreadRoute(ctx, TASK_HANDOFF_PROMPT), {
    waitUntil: 'domcontentloaded',
  });
  await page
    .getByRole('button', {
      name: t('chat.createTask.headerButton'),
      exact: true,
    })
    .click();
  const step = page.getByRole('dialog', {
    name: t('chat.createTask.projectTitle'),
  });
  await expect(step).toBeVisible({ timeout: TIMEOUT.VISIBLE });
  await step
    .getByRole('button', { name: t('chat.createTask.projectLabel') })
    .click();
  await page.getByRole('option', { name: RELAUNCH_PROJECT }).click();
  await step
    .getByRole('button', { name: t('chat.createTask.continue') })
    .click();
  // The form mounts only once the conversation is read, holding the draft
  // from its first paint: the description field is the last thing to land.
  const form = page.getByRole('dialog', { name: t('tasks.actions.create') });
  await expect(
    form.getByRole('textbox', { name: t('tasks.fields.description') }),
  ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
  await form
    .getByRole('button', { name: t('tasks.actions.assign'), exact: true })
    .click();
  await page
    .getByRole('listbox', { name: t('tasks.fields.assignee') })
    .getByRole('option', { name: DEMO_PROJECT_AGENTS[0].name })
    .click();
  return form;
}

/**
 * The explicit fresh composer. A bare `/chat` RESUMES the caller's most
 * recent thread, so a shot that wants the empty new-chat screen — or that
 * sends a message meant to start its own thread — must ask for a fresh one,
 * or it lands (and types) inside whatever thread was open last. `new=true`
 * is the form the in-app links send: the router parses search params as
 * JSON, so `?new=1` would arrive as a number.
 */
const FRESH_CHAT_ROUTE = '/dashboard/:orgId/chat?new=true';

const seededProjectId = (ctx: ShotContext, project: string): string => {
  const projectId = ctx.projects.get(project);
  if (!projectId) {
    throw new Error(
      `No seeded project "${project}" — run without --skip-seed.`,
    );
  }
  return projectId;
};

const projectRoute = (
  ctx: ShotContext,
  sub = '',
  project = RELAUNCH_PROJECT,
): string =>
  `/dashboard/${ctx.orgId}/projects/${seededProjectId(ctx, project)}${sub}`;

/** Create automation › From a template, from the automations list. */
async function openTemplateCatalog(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: t('automations.list.createButton') })
    .click();
  await page
    .getByRole('menuitem', { name: t('automations.createMenu.template') })
    .click();
}

/** The template catalog's dialog, on the catalog. */
function templateCatalog(page: Page): Locator {
  return page.getByRole('dialog', { name: t('automations.templates.title') });
}

/** The catalog dialog, on one template: its preview or its questions. */
function templateDialog(page: Page, name: string): Locator {
  return page.getByRole('dialog', { name });
}

/** Keep catalog examples reproducible when the local organization also has
 * manual-test automations. Filter through the real search control; never
 * delete other fixtures or remove rows from the captured DOM. */
async function showTriageAutomationExamples(page: Page): Promise<void> {
  const search = page.getByRole('textbox', {
    name: t('automations.list.searchPlaceholder'),
    exact: true,
  });
  // SearchInput is readonly until focus to suppress password-manager
  // autofill. Enter it as a reader does before Playwright checks editability.
  await search.click();
  await search.fill('Triage');
  for (const slug of [
    'github-triage-issues',
    'gmail-triage-inbox',
    'imap-smtp-triage-inbox',
    'outlook-triage-inbox',
  ]) {
    await expect(page.getByText(slug, { exact: true })).toBeVisible({
      timeout: TIMEOUT.FIRST_PAINT,
    });
  }
  // Four matching examples plus the table's column-heading row.
  await expect(page.getByRole('row')).toHaveCount(5);
}

/** The pack whose General tab the schedule picker shots open: its stored
 * rule (every 6 hours, UTC) is no preset, so its custom row is checked. */
const PICKER_AUTOMATION = 'gmail-triage-inbox';

/** The first row of an automation's runs list that ended with `status`.
 * A row opens its run on click; matching the status waits out the loading
 * rows, which carry none. */
const runRow = (page: Page, status: 'success' | 'failed'): Locator =>
  page
    .getByRole('row')
    .filter({
      hasText: t(`automations.runs.status.${status}`),
    })
    .first();

/** The General tab's Trigger section. */
const triggerSection = (page: Page): Locator =>
  page.getByRole('region', {
    name: t('automations.trigger.title'),
    exact: true,
  });

/** The schedule picker's button, once it names the stored schedule — the
 * form paints before the trigger query answers. */
const schedulePicker = (page: Page): Locator =>
  page.getByRole('button', {
    name: new RegExp(
      `^${escapeRegExp(t('automations.trigger.schedule.label'))}: \\S`,
    ),
  });

/** The schedule picker's popover. */
const schedulePopover = (page: Page): Locator =>
  page.getByRole('dialog', {
    name: t('automations.trigger.schedule.label'),
    exact: true,
  });

/** Open the schedule picker on its presets. */
async function openSchedulePicker(page: Page): Promise<Locator> {
  const picker = schedulePicker(page);
  await expect(picker).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
  await picker.click();
  const popover = schedulePopover(page);
  await expect(
    popover.getByRole('radiogroup', {
      name: t('recurrence.presets'),
      exact: true,
    }),
  ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
  return popover;
}

/** One of the picker's custom views, from its row on the presets. The row
 * of the stored rule's kind also names that rule. */
async function openCustomView(
  page: Page,
  view: 'recurrence.customTimes' | 'recurrence.customInterval',
): Promise<Locator> {
  const popover = await openSchedulePicker(page);
  await popover.getByRole('button', { name: labelStart(t(view)) }).click();
  await expect(
    popover.getByRole('button', { name: t('recurrence.back'), exact: true }),
  ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
  return popover;
}

/** The interface language the page renders in. */
async function pageLocale(page: Page): Promise<string> {
  return (await page.locator('html').getAttribute('lang')) ?? 'en';
}

/** The locale's long name of a weekday (0 is Sunday), as the picker's day
 * chips are named. 2024-01-07 was a Sunday. */
function weekdayName(day: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(Date.UTC(2024, 0, 7 + day));
}

/** Leave exactly Monday to Friday pressed among the picker's day chips:
 * the five on first, so the group never drops to none. */
async function pickWorkweek(popover: Locator, locale: string): Promise<void> {
  const chip = (day: number) =>
    popover.getByRole('button', {
      name: weekdayName(day, locale),
      exact: true,
    });
  for (const day of [1, 2, 3, 4, 5]) {
    if ((await chip(day).getAttribute('aria-pressed')) !== 'true') {
      await chip(day).click();
    }
    await expect(chip(day)).toHaveAttribute('aria-pressed', 'true');
  }
  for (const day of [6, 0]) {
    if ((await chip(day).getAttribute('aria-pressed')) === 'true') {
      await chip(day).click();
    }
    await expect(chip(day)).toHaveAttribute('aria-pressed', 'false');
  }
}

/** The row of the Custom times list for its 1-based position. */
const timeRow = (popover: Locator, index: number): Locator =>
  popover.getByRole('group', {
    name: t('recurrence.editor.timeName').replace('{index}', String(index)),
    exact: true,
  });

/** Type a time of day into a time field as a reader does: the hour, the
 * minutes, and on a 12-hour clock the period's letter. */
async function typeTime(
  field: Locator,
  hour: number,
  minute: number,
): Promise<void> {
  const period = field.getByRole('spinbutton', {
    name: t('timeField.dayPeriod'),
    exact: true,
  });
  const twelve = (await period.count()) > 0;
  const pad = (value: number) => String(value).padStart(2, '0');
  const shown = twelve ? ((hour + 11) % 12) + 1 : hour;
  await field
    .getByRole('spinbutton', { name: t('timeField.hours'), exact: true })
    .click();
  await field
    .page()
    .keyboard.type(
      `${pad(shown)}${pad(minute)}${twelve ? (hour < 12 ? 'a' : 'p') : ''}`,
    );
  await expect(
    field.getByRole('spinbutton', {
      name: t('timeField.minutes'),
      exact: true,
    }),
  ).toHaveValue(pad(minute));
}

/** The Editor's canvas once its layout has landed: the chart is busy while
 * the layout engine arranges the nodes. */
const laidOutAutomationCanvas = (page: Page): Locator =>
  page
    .getByRole('group', {
      name: t('automations.canvas.ariaLabel'),
      exact: true,
    })
    .and(page.locator('[aria-busy="false"]'));

/** The node box (or Start, End, or a condition) with this id on the canvas. */
const flowNode = (page: Page, id: string): Locator =>
  page.locator(`[data-flow-node="${id}"]`);

/**
 * Wait until an automation's Editor can be photographed: the saved version
 * on screen, its canvas laid out, and the check of the draft settled — the
 * Problems button no longer says it is checking.
 */
async function settleAutomationEditor(page: Page): Promise<void> {
  await expect(
    page.getByRole('button', {
      name: t('automations.detail.versionSelect'),
      exact: true,
    }),
  ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
  await expect(laidOutAutomationCanvas(page)).toBeVisible({
    timeout: TIMEOUT.FIRST_PAINT,
  });
  const problems = page
    .locator('[data-slot="issue-count-button"]')
    .filter({ visible: true })
    .first();
  await expect(problems).toBeVisible({ timeout: TIMEOUT.VISIBLE });
  await expect(problems).not.toHaveAccessibleName(
    new RegExp(escapeRegExp(t('issues.checking'))),
    { timeout: TIMEOUT.FIRST_PAINT },
  );
}

/** Open a node's inspector from its box on the canvas. */
async function openAutomationNode(page: Page, id: string): Promise<void> {
  const box = flowNode(page, id);
  await box.waitFor({ timeout: TIMEOUT.VISIBLE });
  await box.click();
}

/**
 * A plural message such as `{count, plural, one {# path} other {# paths}}`
 * as a pattern for any count. The e2e `t()` returns the raw message, and a
 * button that counts is found by its words, whatever the number.
 */
function pluralPattern(message: string): RegExp {
  const forms = [...message.matchAll(/\{([^{}]*)\}/g)].map((match) =>
    escapeRegExp(match[1] ?? '').replaceAll('#', String.raw`\d+`),
  );
  return new RegExp(`^(?:${forms.join('|')})$`);
}

export const SHOTS: readonly Shot[] = [
  {
    // The flagship hero: a finished, believable chat conversation.
    name: 'chat-thread-reply',
    section: 'platform',
    route: '/dashboard/:orgId/chat',
    prepare: async (page, ctx) => {
      await page.goto(chatThreadRoute(ctx, FEEDBACK_PROMPT), {
        waitUntil: 'domcontentloaded',
      });
      // The picker reads "No models available" until the composer-options
      // action answers — never freeze that placeholder into the hero shot.
      await expect(
        page
          .getByRole('button', { name: t('chat.picker.ariaLabel') })
          .filter({ hasNotText: t('chat.modelSelector.noModelsAvailable') }),
      ).toBeVisible({ timeout: 20_000 });
    },
    readyWhen: (page) =>
      messageLog(page).getByText('Across the three onboarding calls'),
    localizedReadyWhen: composer,
  },
  {
    name: 'chat-composer',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    // Not the textarea alone: the picker button shows "No models available"
    // until the composer-options action answers, so gate on the resolved
    // model label or the shot freezes the loading placeholder.
    readyWhen: (page) =>
      page
        .getByRole('button', { name: t('chat.picker.ariaLabel') })
        .filter({ hasNotText: t('chat.modelSelector.noModelsAvailable') }),
    capture: (page) =>
      // The composer strip plus its picker — the region a new user acts in.
      //
      // Cropping to the textbox's PARENT caught only the placeholder line
      // floating in white space: the toolbar row (+, the model picker, mic,
      // send) lives in a sibling. Take the innermost element that holds BOTH
      // the input and the send button — document order puts the outermost
      // ancestor first, so the last match is the composer itself.
      page
        .locator('div')
        .filter({ has: composer(page) })
        .filter({ has: sendButton(page) })
        .last(),
  },
  {
    name: 'chat-document-attachment',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    prepare: async (page) => {
      const document = DEMO_DOCUMENTS[0];
      await expect(composer(page)).toBeVisible();
      await page.locator('input[type="file"]').setInputFiles({
        name: document.fileName,
        mimeType: document.mimeType,
        buffer: Buffer.from(document.content),
      });
      await expect(
        page.getByText(document.fileName, { exact: true }),
      ).toBeVisible();
      await composer(page).fill(
        'Summarize the changes in these brand guidelines.',
      );
      // The completed attachment shows its size instead of pipeline progress.
      // Send can queue a message while indexing, so it is not a readiness gate.
      await expect(
        page
          .getByText(document.fileName, { exact: true })
          .locator('..')
          .getByText(/^[\d.,]+\s*(?:B|KB|MB|GB)$/),
      ).toBeVisible({ timeout: TIMEOUT.EXECUTION });
      await expect(
        page.getByText(t('chat.indexingFailed'), { exact: true }),
      ).toBeHidden();
    },
    readyWhen: (page) =>
      page.getByRole('button', { name: t('chat.removeAttachment') }),
    capture: (page) =>
      page
        .locator('div')
        .filter({ has: composer(page) })
        .filter({ has: sendButton(page) })
        .last(),
  },
  {
    name: 'project-task-detail',
    section: 'platform',
    // The populated brief and saved discussion need the full dialog height.
    viewport: { width: 1440, height: 1000 },
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.goto(projectRoute(ctx, '/tasks/board'));
      await page
        .getByText(DEMO_PROJECTS[0].tasks[0].title, { exact: true })
        .click();
    },
    // The conversation reads the discussion and the history in separate
    // queries. Wait for the seeded comment in the reading column.
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: DEMO_PROJECTS[0].tasks[0].title })
        .getByText(DEMO_LAUNCH_TASK_DETAIL.comment, { exact: true }),
    localizedReadyWhen: (page) =>
      page
        .getByRole('dialog', {
          name: DEMO_PROJECTS[0].tasks[0].title,
        })
        .getByRole('button', { name: labelStart(t('tasks.fields.priority')) }),
    capture: (page) =>
      page.getByRole('dialog', { name: DEMO_PROJECTS[0].tasks[0].title }),
  },
  {
    // The Repeat popover over the same task once a preset has dated it: the
    // one-click presets read off its due date, the due dates of the tasks it
    // will bring back, and the option to create the next one on the due
    // date. `restore` puts the task back undated and not repeating, so the
    // board and detail shots never show this rule.
    name: 'project-task-repeat',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      const title = DEMO_PROJECTS[0].tasks[0].title;
      await page.goto(projectRoute(ctx, '/tasks/board'));
      await page.getByText(title, { exact: true }).click();
      const dialog = page.getByRole('dialog', { name: title });
      const label = escapeRegExp(t('tasks.repeat.label'));
      await dialog
        .getByRole('button', { name: new RegExp(`^${label}:`) })
        .click();
      // "Weekly on <its weekday>", the fourth preset after Never, Daily and
      // Every weekday: picking it saves the rule and dates the task.
      await page
        .getByRole('radiogroup', { name: t('recurrence.presets') })
        .getByRole('radio')
        .nth(3)
        .click();
      const never = escapeRegExp(t('recurrence.never'));
      const repeating = dialog.getByRole('button', {
        name: new RegExp(`^${label}: (?!${never}$)`),
      });
      await repeating.waitFor();
      await repeating.click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('tasks.repeat.label') })
        .getByText(t('tasks.repeat.nextDueDates')),
    restore: async (page, ctx) => {
      const title = DEMO_PROJECTS[0].tasks[0].title;
      await page.evaluate(
        async ({ orgId, taskTitle }) => {
          const list = await fetch(`/api/app/tasks?orgId=${orgId}`, {
            credentials: 'include',
          });
          const body: unknown = await list.json();
          const rows =
            typeof body === 'object' && body !== null && 'tasks' in body
              ? (body as { tasks: { id: string; title: string }[] }).tasks
              : [];
          const task = rows.find((row) => row.title === taskTitle);
          if (!task) throw new Error(`No task "${taskTitle}" to restore`);
          const reset = await fetch(
            `/api/app/tasks/${task.id}?orgId=${orgId}`,
            {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ repeat: null, dueDate: null }),
            },
          );
          if (!reset.ok) throw new Error(`Restore answered ${reset.status}`);
        },
        { orgId: ctx.orgId, taskTitle: title },
      );
    },
  },
  {
    name: 'projects-task-board',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      const projectId = ctx.projects.get(RELAUNCH_PROJECT);
      if (!projectId) {
        throw new Error(
          `No seeded project "${RELAUNCH_PROJECT}" — run without --skip-seed.`,
        );
      }
      await page.goto(
        `/dashboard/${ctx.orgId}/projects/${projectId}/tasks/board`,
        { waitUntil: 'domcontentloaded' },
      );
    },
    readyWhen: (page) => page.getByText(DEMO_PROJECTS[0].tasks[0].title),
    localizedReadyWhen: (page) =>
      page
        .getByRole('button', { name: t('tasks.actions.create'), exact: true })
        .first(),
    // The board renders SIX columns (Backlog … Cancelled) beside the Home
    // panel, which a project page never folds away, and they do not fit the
    // standard 1440 frame — the last one gets sliced. Widen just this shot.
    // Keep 1.6:1 (2240×1400): the README gallery tiles are straight downscales
    // of these frames, and an off-ratio source would letterbox its tile.
    viewport: { width: 2240, height: 1400 },
  },
  {
    // The project's General tab — identity form, standing instructions, and
    // sharing. The whole page waits for the project record, and the sharing
    // section then waits for the teams query (until it answers, the Audience
    // row holds a spinner under the same label) — so the audience picker is
    // the last thing to settle and the honest "loaded" marker.
    name: 'project-general-tab',
    section: 'platform',
    // Taller than the default so the Sharing section clears the fold under
    // the Project rows and the Instructions editor; the fold sits on the seam
    // below Sharing, before the Archive section starts.
    viewport: { width: 1440, height: 1110 },
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.goto(projectRoute(ctx, '/overview'), {
        waitUntil: 'domcontentloaded',
      });
    },
    readyWhen: (page) =>
      page.getByRole('combobox', {
        name: t('projects.settings.audience'),
        exact: true,
      }),
  },
  {
    // The project's Knowledge tab — attached files with their index state
    // and the Add file dropzone. Wait for the LAST row's Indexed badge so
    // the shot never shows a half-indexed list.
    name: 'project-knowledge-files',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.goto(projectRoute(ctx, '/files'), {
        waitUntil: 'domcontentloaded',
      });
    },
    readyWhen: (page) =>
      page
        .getByText(t('projects.files.ragStatusCompleted'))
        .nth(DEMO_PROJECT_FILES.length - 1),
  },
  {
    // The Agents tab — the project's crew, one row per agent with its harness,
    // provider, and model. Gate on a row's action button: the tab strip and
    // the section title both read "Agents" long before the list query
    // answers, so a text gate froze the skeleton.
    name: 'project-agents-models',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.goto(projectRoute(ctx, '/agents'), {
        waitUntil: 'domcontentloaded',
      });
    },
    readyWhen: (page) =>
      page.getByRole('button', { name: t('projects.agents.rowEdit') }).first(),
    localizedReadyWhen: (page) =>
      page.getByRole('button', {
        name: t('projects.agents.newAgent'),
        exact: true,
      }),
    // Each row names the provider serving its model.
    sanitize: replaceRigNames,
  },
  {
    // The Dispatch tab of a project whose dispatch pools its agents: the
    // summary, and each agent of the pool with why it is idle. Declared
    // through the editor's own door, switched off, so it starts no run of
    // the demo project for the shots after it. Gate on an idle reason in
    // the Agents table: the summary says the same words before the table.
    name: 'project-dispatch',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.evaluate(
        async ({ orgId, projectId }) => {
          const base = `/api/app/tasks/dispatch/by-project/${projectId}/configuration?orgId=${orgId}`;
          const list = await fetch(
            `/api/app/projects/${projectId}/agents?orgId=${orgId}`,
            { credentials: 'include' },
          );
          if (!list.ok) throw new Error(`Agents answered ${list.status}`);
          const body: unknown = await list.json();
          const agents =
            typeof body === 'object' && body !== null && 'agents' in body
              ? (body as { agents: { id: string; managed?: boolean }[] }).agents
              : [];
          const read = await fetch(base, { credentials: 'include' });
          if (!read.ok) throw new Error(`Dispatch answered ${read.status}`);
          const { hash } = (await read.json()) as { hash: string | null };
          const saved = await fetch(base, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              config: {
                projectId,
                enabled: false,
                agents: agents
                  .filter((agent) => agent.managed !== true)
                  .slice(0, 3)
                  .map((agent) => agent.id),
                maxConcurrentRuns: 2,
                statuses: ['todo'],
                assignment: 'assigned',
              },
              expectedHash: hash,
            }),
          });
          if (!saved.ok) throw new Error(`Save answered ${saved.status}`);
        },
        { orgId: ctx.orgId, projectId: seededProjectId(ctx, RELAUNCH_PROJECT) },
      );
      await page.goto(projectRoute(ctx, '/dispatch'), {
        waitUntil: 'domcontentloaded',
      });
    },
    readyWhen: (page) =>
      page
        .getByRole('table', { name: t('projects.dispatch.agents.caption') })
        .getByText(t('projects.dispatch.idle.disabled'))
        .first(),
    // Each row names the provider serving its model.
    sanitize: replaceRigNames,
  },
  {
    // A new project agent starts with the document skills ticked, each row
    // naming who made it. The gate is the ticked docx row: the pre-tick only
    // lands once the skill catalog has answered.
    name: 'project-agent-document-skills',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.goto(projectRoute(ctx, '/agents'), {
        waitUntil: 'domcontentloaded',
      });
      await page
        .getByRole('button', {
          name: t('projects.agents.newAgent'),
          exact: true,
        })
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('projects.agents.dialogCreateTitle'),
        exact: true,
      });
      await expect(dialog).toBeVisible({ timeout: TIMEOUT.VISIBLE });
      await dialog
        .getByRole('button', { name: t('chat.skills.label'), exact: true })
        .click();
    },
    readyWhen: (page) =>
      page.getByRole('menuitemcheckbox', { name: /^docx/, checked: true }),
  },
  {
    // A project without agents of its own: Assignee offers the
    // organization's standard agent, and the footer says it takes the
    // project's tasks until the project has agents. The Agents section sits
    // below the people, so the list scrolls to its end; nothing is picked,
    // and the project stays without agents.
    name: 'project-task-standard-agent',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      const title = DEMO_PROJECTS[1].tasks[0].title;
      await page.goto(projectRoute(ctx, '/tasks/board', ONBOARDING_PROJECT), {
        waitUntil: 'domcontentloaded',
      });
      await page.getByText(title, { exact: true }).click();
      await page
        .getByRole('dialog', { name: title })
        .getByRole('button', { name: t('tasks.actions.assign'), exact: true })
        .click();
      const list = page.getByRole('listbox', {
        name: t('tasks.fields.assignee'),
      });
      await list
        .getByRole('option', {
          name: new RegExp(
            `^${escapeRegExp(t('tasks.assignee.standardAgent'))}`,
          ),
        })
        .waitFor({ timeout: TIMEOUT.VISIBLE });
      await list.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
    },
    readyWhen: (page) =>
      page.getByText(t('tasks.assignee.standardAgentFooter'), { exact: true }),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('tasks.fields.assignee'),
        exact: true,
      }),
  },
  {
    // The standard agent on the Agents tab of the project that had none:
    // the Standard badge, the note that the organization's settings run it,
    // and Delete as its only action. Set up through the door the Assignee
    // option uses; `restore` deletes it again, so the project is back
    // without agents for the shot above.
    name: 'project-agents-standard',
    section: 'platform',
    route: '/dashboard/:orgId/projects',
    prepare: async (page, ctx) => {
      await page.evaluate(
        async ({ orgId, projectId }) => {
          const ensured = await fetch(
            `/api/app/projects/${projectId}/standard-agent?orgId=${orgId}`,
            {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            },
          );
          if (!ensured.ok) {
            throw new Error(`Standard agent answered ${ensured.status}`);
          }
        },
        {
          orgId: ctx.orgId,
          projectId: seededProjectId(ctx, ONBOARDING_PROJECT),
        },
      );
      await page.goto(projectRoute(ctx, '/agents', ONBOARDING_PROJECT), {
        waitUntil: 'domcontentloaded',
      });
    },
    readyWhen: (page) =>
      page.getByText(t('projects.agents.standard.managedNote'), {
        exact: true,
      }),
    // The row names the provider serving its model.
    sanitize: replaceRigNames,
    restore: async (page, ctx) => {
      await page.evaluate(
        async ({ orgId, projectId }) => {
          const list = await fetch(
            `/api/app/projects/${projectId}/agents?orgId=${orgId}`,
            { credentials: 'include' },
          );
          if (!list.ok) throw new Error(`Agents answered ${list.status}`);
          const body: unknown = await list.json();
          const rows =
            typeof body === 'object' && body !== null && 'agents' in body
              ? (body as { agents: { id: string; managed?: boolean }[] }).agents
              : [];
          for (const row of rows.filter((agent) => agent.managed === true)) {
            const removed = await fetch(
              `/api/app/projects/agents/${row.id}?orgId=${orgId}`,
              { method: 'DELETE', credentials: 'include' },
            );
            if (!removed.ok) {
              throw new Error(`Delete answered ${removed.status}`);
            }
          }
        },
        {
          orgId: ctx.orgId,
          projectId: seededProjectId(ctx, ONBOARDING_PROJECT),
        },
      );
    },
  },
  {
    // Settings > Skills — the built-in document skills beside the house
    // skills, each row naming who created it. Gate on a house skill's
    // creator: the table paints its chrome before its rows arrive.
    name: 'skill-library-list',
    section: 'platform',
    route: '/dashboard/:orgId/settings/skills',
    readyWhen: (page) =>
      page
        .getByRole('row')
        .filter({ has: page.getByText(DEMO_SKILLS[0].slug, { exact: true }) })
        .getByText(DEMO_OWNER.name, { exact: true }),
  },
  {
    name: 'skill-library-detail',
    section: 'platform',
    route: '/dashboard/:orgId/settings/skills',
    prepare: async (page) => {
      await page
        .getByRole('row')
        .filter({ has: page.getByText('docx', { exact: true }) })
        .click();
      await expect(
        page.getByRole('textbox', { name: t('skills.section.body') }),
      ).toBeVisible();
    },
    readyWhen: (page) =>
      page.getByRole('dialog', { name: 'docx', exact: true }),
    capture: (page) => page.getByRole('dialog', { name: 'docx', exact: true }),
    // The dialog is 85% of the viewport tall; this height keeps the
    // Organization choice and the Instructions heading below Created by in
    // the frame.
    viewport: { width: 1440, height: 1100 },
  },
  {
    // Knowledge > Knowledge entries with the seeded manual facts.
    name: 'knowledge-entries-list',
    section: 'platform',
    route: '/dashboard/:orgId/knowledge-entries',
    readyWhen: (page) =>
      page.getByText(DEMO_KNOWLEDGE_ENTRIES[0].topic).first(),
    localizedReadyWhen: (page) =>
      page.getByPlaceholder(t('knowledgeEntries.searchPlaceholder')),
  },
  {
    // Knowledge > Products — structured records an agent reads by field
    // (stock, price, category, status) instead of retrieving passages. The
    // table paints its chrome before its rows: gate on the row-count footer,
    // which renders only once the list query answered.
    name: 'knowledge-products-list',
    section: 'platform',
    route: '/dashboard/:orgId/products',
    prepare: async (page) => {
      await expect(page.locator('output').first()).toBeVisible({
        timeout: TIMEOUT.FIRST_PAINT,
      });
    },
    readyWhen: (page) =>
      page.getByText(DEMO_PRODUCTS[DEMO_PRODUCTS.length - 1].name).first(),
    // Three rows need no more height than the documents list's frame.
    viewport: { width: 1440, height: 540 },
  },
  {
    // Knowledge > Websites with the Add website dialog open — domain plus
    // scan interval is the whole form.
    name: 'websites-add-dialog',
    section: 'platform',
    route: '/dashboard/:orgId/websites',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('websites.addButton') })
        .first()
        .click();
    },
    readyWhen: (page) =>
      page.getByPlaceholder(t('websites.urlPlaceholder')).first(),
  },
  {
    // What a share RECIPIENT opens: the read-only snapshot with its byline.
    // (Sharing itself is one gesture — header ⋯ → Share copies the link —
    // so the recipient view is the surface worth photographing.)
    name: 'chat-shared-view',
    section: 'platform',
    route: '/dashboard/:orgId/chat',
    prepare: async (page, ctx) => {
      await page.goto(chatThreadRoute(ctx, FEEDBACK_PROMPT), {
        waitUntil: 'domcontentloaded',
      });
      // Share opens the access dialog: pick the organization link, create it
      // when the thread is not shared yet (idempotent — an already-shared
      // thread shows its live link straight away), then take the dialog's own
      // Preview action to the snapshot.
      await page
        .getByRole('button', { name: t('chat.aria.threadActions') })
        .click();
      await page
        .getByRole('menuitem', { name: t('chat.share.button') })
        .first()
        .click();
      const dialog = page.getByRole('dialog', { name: t('chat.share.title') });
      await expect(dialog).toBeVisible({ timeout: TIMEOUT.VISIBLE });
      await dialog
        .getByRole('radio', { name: t('chat.share.organizationLink') })
        .click();
      const createLink = dialog.getByRole('button', {
        name: t('chat.share.createLink'),
      });
      const preview = dialog.getByRole('button', {
        name: t('chat.share.preview'),
      });
      await expect(createLink.or(preview).first()).toBeVisible({
        timeout: TIMEOUT.VISIBLE,
      });
      if (await createLink.isVisible()) await createLink.click();
      await preview.click();
      await page.waitForURL(/\/chat\/shared\//, { timeout: TIMEOUT.NAV });
    },
    // The heading prefers the thread's own title; the byline ("Shared by …
    // on …") is the stable marker of the shared view in each locale.
    readyWhen: (page) =>
      page
        .getByText(labelPrefix('chat.share.byline'), { exact: false })
        .first(),
  },
  {
    // A conversation handed to a project agent: the header's Create task →
    // the project step → the task dialog drafted from the chat, with the
    // request, the way back to it, and the agent to start on it.
    name: 'chat-create-task',
    section: 'platform',
    route: '/dashboard/:orgId/chat',
    prepare: async (page, ctx) => {
      await openChatHandover(page, ctx);
    },
    // Picking the agent turns the footer's verb into Create and start agent
    // — the last thing to change.
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('tasks.actions.create') })
        .getByRole('button', {
          name: t('tasks.actions.createAndStart'),
          exact: true,
        }),
    // The draft links back to the chat by the page's own origin.
    sanitize: replaceRigNames,
    capture: (page) =>
      page.getByRole('dialog', { name: t('tasks.actions.create') }),
  },
  {
    // The hand-over, live where it was asked for: the task the conversation
    // handed to an agent, above the message box, with what it is doing now.
    name: 'chat-task-tray',
    section: 'platform',
    route: '/dashboard/:orgId/chat',
    prepare: async (page, ctx) => {
      await page.goto(chatThreadRoute(ctx, TASK_HANDOFF_PROMPT), {
        waitUntil: 'domcontentloaded',
      });
      await expect(composer(page)).toBeVisible({ timeout: TIMEOUT.VISIBLE });
      // A rerun photographs the task an earlier run handed over: one row,
      // never a new task per capture.
      const handedOver = await chatTaskTray(page)
        .getByRole('listitem')
        .first()
        .waitFor({ state: 'visible', timeout: TIMEOUT.VISIBLE })
        .then(
          () => true,
          (error: unknown) => {
            console.log(
              `chat-task-tray: nothing handed over from this chat yet, handing it over now (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`,
            );
            return false;
          },
        );
      if (handedOver) return;
      const form = await openChatHandover(page, ctx);
      await form
        .getByRole('button', {
          name: t('tasks.actions.createAndStart'),
          exact: true,
        })
        .click();
      await expect(form).toBeHidden({ timeout: TIMEOUT.VISIBLE });
    },
    // The run settles the task into review: the row's last state.
    readyWhen: (page) =>
      chatTaskTray(page)
        .getByRole('listitem')
        .filter({ hasText: t('chat.taskTray.ready') }),
    capture: (page) =>
      // The tray with the message box it sits on — the innermost element
      // holding both (document order puts the outermost ancestor first).
      page
        .locator('div')
        .filter({ has: chatTaskTray(page) })
        .filter({ has: composer(page) })
        .last(),
    // That element spans the chat column, and both sit centred in it: a
    // column as wide as the message box keeps the crop to them, so the
    // tray's text stays legible at the page's width.
    viewport: { width: 1140, height: 800 },
  },
  {
    // Arena Mode: the same prompt streamed into two model columns.
    name: 'chat-arena-split',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    prepare: async (page) => {
      // Wait for the chat surface to hydrate FIRST. A fill that lands before
      // React attaches writes the DOM value but never the component state, so
      // Send stays disabled, Enter sends nothing, and the shot dies waiting for
      // a reply that was never requested.
      await page
        .getByText('Help me write a clear, professional email')
        .first()
        .waitFor({ timeout: 30_000 });
      // Arena Mode is an entry in the composer's "+" mode menu.
      await page
        .getByRole('button', { name: t('composer.openMenu') })
        .first()
        .click();
      // Modes toggle, not a plain action — the entry is a menuitemcheckbox,
      // and a checkbox item keeps its menu OPEN after toggling. The open
      // menu is modal, so the page behind it is aria-hidden and the composer
      // textbox is unreachable until the menu is dismissed.
      await page
        .getByRole('menuitemcheckbox', { name: t('chat.arena.label') })
        .first()
        .click();
      await page.keyboard.press('Escape');
      const input = page.getByRole('textbox', {
        name: t('chat.aria.chatInput'),
      });
      await input.click();
      await input.fill(
        'Draft a launch checklist for the website relaunch project',
      );
      await page.keyboard.press('Enter');
      // Both columns stream the same scripted reply — wait for the LAST
      // sentence in the second column so the shot shows finished replies.
      await page
        .getByText('launch-blocking ones')
        .nth(1)
        .waitFor({ timeout: 60_000 });
    },
    readyWhen: (page) => page.getByText('launch-blocking ones').nth(1),
  },
  {
    // A file the assistant made, under its reply: the docs mock answers the
    // prompt with a `create_file` call (no sandbox), then a closing line. The
    // card is the last thing to land.
    name: 'chat-reply-files',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    prepare: async (page) => {
      // Hydration first: a fill before React attaches never reaches state.
      await page
        .getByText('Help me write a clear, professional email')
        .first()
        .waitFor({ timeout: 30_000 });
      const input = page.getByRole('textbox', {
        name: t('chat.aria.chatInput'),
      });
      await input.click();
      await input.fill(
        'Put the onboarding feedback themes into a CSV file I can share',
      );
      await page.keyboard.press('Enter');
      await page
        .getByRole('region', { name: t('chat.artifacts.label'), exact: true })
        .getByText('onboarding-feedback-themes.csv')
        .waitFor({ timeout: 60_000 });
    },
    readyWhen: (page) =>
      messageLog(page).getByText('It opens in Excel and Google Sheets.'),
  },
  {
    // A "/" at the start of a message lists the person's skills, to choose
    // one for that message.
    name: 'chat-skill-picker',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    prepare: async (page) => {
      // Hydration first: a key pressed before React attaches never reaches
      // state.
      await page
        .getByText('Help me write a clear, professional email')
        .first()
        .waitFor({ timeout: 30_000 });
      const input = page.getByRole('textbox', {
        name: t('chat.aria.chatInput'),
      });
      await input.click();
      await input.pressSequentially('/');
    },
    // The list opens once the skills have loaded.
    readyWhen: (page) =>
      page.getByRole('listbox', { name: t('chat.skillPicker.listLabel') }),
  },
  {
    // The empty new-chat screen with the Assistant's conversation starters.
    name: 'chat-starters-empty',
    section: 'platform',
    route: FRESH_CHAT_ROUTE,
    // The starters render immediately; the picker's model label does not
    // (same composer-options race as chat-composer) — gate on the label.
    readyWhen: (page) =>
      page
        .getByRole('button', { name: t('chat.picker.ariaLabel') })
        .filter({ hasNotText: t('chat.modelSelector.noModelsAvailable') }),
  },
  {
    // Home's Inbox view beside an open customer conversation: the seeded
    // helpdesk mirror, newest first. Choose the view and open the
    // conversation from the list as a reader does. The reply editor loads
    // lazily behind a skeleton, so it is the last thing to settle.
    name: 'home-inbox',
    section: 'platform',
    route: '/dashboard/:orgId/conversations/open',
    prepare: async (page) => {
      await inboxView(page).click();
      await page.getByText(DEMO_INBOX[0].subject).first().click();
      await expect(
        page
          .getByText(
            DEMO_INBOX[0].messages[DEMO_INBOX[0].messages.length - 1].content,
          )
          .first(),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, {
        timeout: TIMEOUT.FIRST_PAINT,
      });
      // The click leaves the pointer on the row, which swaps its initials
      // for the selection checkbox; rest it on the empty thread instead.
      await page.mouse.move(1000, 560);
    },
    readyWhen: (page) =>
      page.getByLabel(t('conversations.messagePlaceholder')).first(),
    localizedReadyWhen: inboxView,
  },
  {
    // Show the indexed uploads through the real filters, keeping unrelated
    // manual-review records out of the introductory library view. The active
    // filter indicator remains visible; no rows or statuses are changed for capture.
    name: 'documents-list',
    section: 'get-started',
    viewport: { width: 1440, height: 540 },
    route: '/dashboard/:orgId/documents',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('common.labels.filter'), exact: true })
        .click();
      const filters = page.getByRole('dialog');
      await filters
        .getByRole('button', {
          name: t('tables.headers.ragStatus'),
          exact: true,
        })
        .click();
      await filters
        .getByRole('checkbox', {
          name: t('documents.filter.ragStatus.indexed'),
          exact: true,
        })
        .check();
      await filters
        .getByRole('button', { name: t('tables.headers.source'), exact: true })
        .click();
      await filters
        .getByRole('checkbox', {
          name: t('documents.filter.source.upload'),
          exact: true,
        })
        .check();
      await page.keyboard.press('Escape');
      await expect(filters).not.toBeVisible();
    },
    readyWhen: (page) =>
      page
        .getByText(t('documents.rag.status.indexed'), { exact: true })
        .nth(DEMO_DOCUMENTS.length - 1),
  },
  {
    name: 'document-indexing-unsupported',
    section: 'platform',
    route: '/dashboard/:orgId/documents',
    prepare: async (page) => {
      const row = page.getByRole('row').filter({
        has: page.getByText(DEMO_EMPTY_DOCUMENT.fileName, { exact: true }),
      });
      await expect(
        row.getByText(t('documents.rag.status.unsupported'), { exact: true }),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await row
        .getByRole('button', {
          name: t('documents.rag.dialog.unsupported.title'),
        })
        .click();
    },
    readyWhen: (page) =>
      page.getByRole('dialog', {
        name: t('documents.rag.dialog.unsupported.title'),
      }),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('documents.rag.dialog.unsupported.title'),
      }),
  },
  {
    // A controlled record's one-file replacement dialog. The prepare step
    // accepts an uncontrolled row, an existing draft, or an approved row; the
    // approved case opens Replace directly without creating a revision first.
    name: 'controlled-document-replace-file',
    section: 'platform',
    route: '/dashboard/:orgId/documents',
    prepare: async (page) => {
      const row = page
        .getByRole('row')
        .filter({ hasText: DEMO_DOCUMENTS[0].fileName })
        .first();
      await expect(row).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      const openRowMenu = async () => {
        await row
          .getByRole('button', { name: t('common.actions.openMenu') })
          .click();
      };

      await openRowMenu();
      const markControlled = page.getByRole('menuitem', {
        name: t('documents.record.actions.markControlled'),
      });
      const replaceFile = page.getByRole('menuitem', {
        name: t('documents.record.actions.replaceFile'),
      });
      await expect(markControlled.or(replaceFile)).toBeVisible({
        timeout: TIMEOUT.FIRST_PAINT,
      });
      if (await markControlled.isVisible().catch(() => false)) {
        await markControlled.click();
        const draftBadge = t('documents.record.badge')
          .replace('{version}', '1')
          .replace('{state}', t('documents.record.state.draft'));
        await expect(row.getByText(draftBadge)).toBeVisible({
          timeout: TIMEOUT.FIRST_PAINT,
        });
        await openRowMenu();
      }
      await expect(replaceFile).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await replaceFile.click();
    },
    readyWhen: (page) =>
      page.getByRole('dialog', {
        name: t('documents.record.replace.title'),
      }),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('documents.record.replace.title'),
      }),
  },
  {
    // The create-organization wizard's workspace step (what a fresh admin
    // sees) — reachable for an existing user without creating anything.
    name: 'org-create-wizard',
    section: 'get-started',
    route: '/dashboard/create-organization',
    // Type the workspace name (never submit — that would mint a second org and
    // collide on the slug). An empty field with a disabled Next button teaches
    // nothing; a filled one shows the step as a reader will actually leave it.
    prepare: async (page) => {
      await page
        .getByLabel(t('settings.organization.organizationName'))
        .fill(DEMO_ORG_NAME);
    },
    readyWhen: (page) =>
      page.getByLabel(t('settings.organization.organizationName')),
  },
  {
    // Settings > Members — the members table with its Add member action.
    // (Members moved off the Organization page onto their own settings page;
    // the image keeps its name so every page embedding it keeps resolving.)
    // The owner's row is the honest "table resolved" marker.
    name: 'settings-organization-members',
    section: 'get-started',
    route: '/dashboard/:orgId/settings/members',
    readyWhen: (page) =>
      page.getByRole('row').filter({ hasText: DEMO_OWNER.name }).first(),
  },
  {
    // Settings > Teams — the teams table with its create action. A fresh
    // demo org has no teams yet, so this shows the empty-state table.
    name: 'settings-teams',
    section: 'platform',
    route: '/dashboard/:orgId/settings/teams',
    readyWhen: (page) =>
      page
        .getByRole('button', { name: t('settings.teams.createTeam') })
        .first(),
  },
  {
    // Settings > Branding — the logo, favicon, and accent-colour controls the
    // org shows the rest of the workspace.
    name: 'settings-branding',
    section: 'platform',
    route: '/dashboard/:orgId/settings/branding',
    readyWhen: (page) =>
      page.getByText(t('settings.branding.accentColor')).first(),
  },
  {
    // Settings > AI providers — the credentials table with the seeded row
    // (the shipped vendor catalog is step one of Add credential). The section
    // chrome paints before the rows do, so the seeded ROW is the honest
    // "loaded" marker — the same lesson as the API keys shot.
    name: 'settings-providers',
    section: 'get-started',
    route: '/dashboard/:orgId/settings/providers',
    // Until the vendor catalog answers, the row names its provider by the
    // bare slug and carries no tag: wait for the display name.
    readyWhen: (page) =>
      page
        .getByRole('row')
        .filter({ hasText: DEMO_PROVIDER_CREDENTIAL })
        .filter({ hasText: MOCK_PROVIDER_DISPLAY_NAME })
        .first(),
    sanitize: async (page) => {
      await replaceRigNames(page);
      // The rig defines the mock inside the organization, so its row carries
      // the Custom tag; the shipped vendor it stands in for carries none.
      // Remove the whole tag, which the badge titles with its label: its text
      // alone would leave an empty pill behind.
      await page
        .getByRole('row')
        .filter({ hasText: DEMO_PROVIDER_CREDENTIAL })
        .getByTitle(t('settings.providers.custom.badge'), { exact: true })
        .evaluateAll((badges) => {
          for (const badge of badges) badge.remove();
        });
    },
  },
  {
    // Show the choices before creating a key; never capture its one-time secret.
    name: 'settings-api-keys',
    section: 'get-started',
    route: '/dashboard/:orgId/settings/api/rest',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('settings.apiKeys.createKey') })
        .click();
      await page
        .getByRole('dialog', { name: t('settings.apiKeys.createKey') })
        .getByLabel(t('settings.apiKeys.form.name'))
        .fill('Project reporting');
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('settings.apiKeys.createKey') })
        .getByLabel(t('settings.apiKeys.form.name')),
    capture: (page) =>
      page.getByRole('dialog', { name: t('settings.apiKeys.createKey') }),
  },
  {
    // An Owner's key for the organization itself: whom the key belongs to,
    // and the role it acts with. Never capture the one-time secret.
    name: 'settings-api-keys-organization',
    section: 'platform',
    route: '/dashboard/:orgId/settings/api/rest',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('settings.apiKeys.createKey') })
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('settings.apiKeys.createKey'),
      });
      await dialog
        .getByLabel(t('settings.apiKeys.form.name'))
        .fill('Nightly export');
      await dialog
        .getByRole('combobox', { name: t('settings.apiKeys.form.owner') })
        .click();
      await page
        .getByRole('option', {
          name: t('settings.apiKeys.form.ownerOptions.organization'),
        })
        .click();
      await dialog
        .getByRole('combobox', { name: t('settings.apiKeys.form.role') })
        .click();
      await page.getByRole('option', { name: t('roles.developer') }).click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('settings.apiKeys.createKey') })
        .getByRole('combobox', { name: t('settings.apiKeys.form.role') })
        .filter({ hasText: t('roles.developer') }),
    capture: (page) =>
      page.getByRole('dialog', { name: t('settings.apiKeys.createKey') }),
  },
  {
    // Settings > API > Models — the two base URLs, the models the member may
    // call and the tool setups. Gate on a listed model id: the list arrives
    // after the page chrome.
    name: 'settings-api-models',
    section: 'develop',
    route: '/dashboard/:orgId/settings/api/models',
    readyWhen: (page) =>
      page
        .getByText(`${MOCK_PROVIDER_SLUG}/anthropic/claude-sonnet-4.6`)
        .first(),
    sanitize: replaceRigNames,
  },
  {
    // Four shipped triage examples, found with the real list search, show
    // their versions and deployment state beside Create automation.
    name: 'automations-catalog',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: showTriageAutomationExamples,
    readyWhen: (page) =>
      page.getByText('gmail-triage-inbox', { exact: true }).first(),
  },
  {
    // The Upload package dialog — file drop zone and the Install into picker.
    // Its trigger is an item of the Create automation menu.
    name: 'automations-upload-dialog',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: async (page) => {
      await showTriageAutomationExamples(page);
      await page
        .getByRole('button', { name: t('automations.list.createButton') })
        .click();
      await page
        .getByRole('menuitem', { name: t('automations.upload.trigger') })
        .click();
    },
    readyWhen: (page) =>
      page.getByRole('heading', { name: t('automations.upload.title') }),
  },
  {
    // The template catalog — Create automation › From a template: the
    // category tabs, the search, and a card per template with its
    // product's logo, when it runs and what it does in one line.
    name: 'automation-template-catalog',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: openTemplateCatalog,
    readyWhen: (page) =>
      templateCatalog(page).getByRole('button', {
        name: /Triage the Gmail inbox/,
      }),
    capture: templateCatalog,
    // The catalog is 85 % of the viewport tall: this height shows two rows
    // of cards under the tabs.
    viewport: { width: 1440, height: 1100 },
  },
  {
    // One template's preview: Triage the Gmail inbox — how it works, what
    // it changes, when it runs (in the reader's zone), what it needs and
    // what it works with, and its workflow drawn read-only.
    name: 'automation-template-preview',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: async (page) => {
      await openTemplateCatalog(page);
      await templateCatalog(page)
        .getByRole('button', { name: /Triage the Gmail inbox/ })
        .click();
    },
    // Ready once the workflow's step boxes are laid out on its canvas — the
    // canvas is there, busy and grey, while its layout engine arranges them.
    readyWhen: (page) =>
      templateDialog(page, 'Triage the Gmail inbox')
        .getByRole('group', {
          name: t('automations.canvas.ariaLabel'),
          exact: true,
        })
        .and(page.locator('[aria-busy="false"]'))
        .locator('[data-flow-node]')
        .first(),
    capture: (page) => templateDialog(page, 'Triage the Gmail inbox'),
    // Tall enough for the whole preview, its drawn workflow included, in the
    // dialog's 85 % frame.
    viewport: { width: 1440, height: 1500 },
  },
  {
    // A template's questions answered: Tell the reviewer, for Website
    // relaunch, telling Priya, with its message and Start it now on.
    // Nothing is created.
    name: 'automation-template-setup',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: async (page) => {
      await openTemplateCatalog(page);
      await templateCatalog(page)
        .getByRole('button', { name: /Tell the reviewer/ })
        .click();
      const dialog = templateDialog(page, 'Tell the reviewer');
      await dialog
        .getByRole('button', { name: t('automations.templates.use') })
        .click();
      await dialog.getByRole('button', { name: /^Project/ }).click();
      await page
        .getByRole('option', { name: DEMO_PROJECTS[0].name, exact: true })
        .click();
      await dialog.getByRole('button', { name: /^Reviewer/ }).click();
      await page
        .getByRole('option', { name: new RegExp(DEMO_MEMBERS[0].name) })
        .click();
    },
    // Ready once every question is answered: Create stops waiting.
    readyWhen: (page) =>
      templateDialog(page, 'Tell the reviewer').locator(
        'button[type="submit"]:not([aria-disabled="true"])',
      ),
    capture: (page) => templateDialog(page, 'Tell the reviewer'),
    // The questions run below the fold of a 900 px viewport.
    viewport: { width: 1440, height: 1100 },
  },
  {
    // The questions of Projects from folders: Sam Okonkwo's NAS connection
    // reads the folders inside /Clients, with Start it now on. Nothing is
    // created, and the NAS is not asked.
    name: 'automation-template-folder-projects-setup',
    section: 'platform',
    route: '/dashboard/:orgId/automations',
    prepare: async (page) => {
      await openTemplateCatalog(page);
      await templateCatalog(page)
        .getByRole('button', { name: /^Projects from folders/ })
        .click();
      const dialog = templateDialog(page, 'Projects from folders');
      await dialog
        .getByRole('button', { name: t('automations.templates.use') })
        .click();
      await dialog
        .getByRole('button', { name: /^Member whose NAS connection/ })
        .click();
      await page
        .getByRole('option', { name: new RegExp(DEMO_MEMBERS[1].name) })
        .click();
      await dialog
        .getByRole('textbox', { name: /^Base folder/ })
        .fill('/Clients');
    },
    // Ready once the member is chosen: Create stops waiting.
    readyWhen: (page) =>
      templateDialog(page, 'Projects from folders').locator(
        'button[type="submit"]:not([aria-disabled="true"])',
      ),
    capture: (page) => templateDialog(page, 'Projects from folders'),
    // The five questions, the schedule and Start it now run below the fold
    // of a 900 px viewport.
    viewport: { width: 1440, height: 1620 },
  },
  {
    // The Editor tab — the saved version laid out between Start (the
    // schedule in words, the run input's fields) and End: the condition in
    // words above Triage, the Continues on error chip on Propose, the frames
    // of the nodes that run once per item, and the node inspector beside the
    // canvas with the version and run actions in the tab strip.
    name: 'automation-editor-canvas',
    section: 'platform',
    // A pack's automation is NAMED after its path with the separator
    // flattened (`gmail/triage-inbox` → `gmail-triage-inbox`, see
    // lib/automations/packs), so the route param is that name — the `__`
    // codec is only for names that carry a real `/`.
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    // Select the LLM step so the inspector shows a node's fields instead of
    // its "select a node" hint — the frame then teaches both halves at once.
    // A node box is a button carrying `data-flow-node=<id>` (the same
    // attribute the inspector's Close restores focus to).
    prepare: async (page) => {
      await expect(
        page.getByRole('link', {
          name: t('automations.navigation.editor'),
          exact: true,
        }),
      ).toHaveAttribute('aria-current', 'page');
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'triage');
    },
    // The inspector renders the selected node's Input field only once the
    // node-type catalog has answered, and the field is a code editor that
    // loads on first use — gate on the loaded editor so the panel is never
    // captured mid-load. (Start's face also reads "Input", as plain text.)
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.editor.fields.input'),
        exact: true,
      }),
  },
  {
    // The pull-request review pack's General tab: its one write to an
    // outside system, posting the review, allowed to run without approval,
    // with who allowed it and when.
    name: 'automation-approval-allowances',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_APPROVAL_ALLOWANCE.automation}/general`,
    // Ready once the allowance has loaded: its switch is on.
    readyWhen: (page) =>
      page.getByRole('switch', { checked: true, name: /pull request review/i }),
    capture: (page) =>
      page
        .getByRole('heading', {
          level: 2,
          name: t('automations.allowances.title'),
        })
        .locator('xpath=ancestor::section[1]'),
  },
  {
    // The Editor of the Gmail inbox triage with Change model open on the
    // model its two language model steps name: the steps that change, and a
    // model the organization's provider serves, picked to use instead.
    name: 'automation-model-swap',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await page
        .getByRole('button', {
          name: t('automations.editor.modelSwap.open'),
          exact: true,
        })
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('automations.editor.modelSwap.title'),
      });
      await dialog
        .getByText(t('automations.editor.llm.modelPlaceholder'))
        .click();
      await page
        .getByRole('option', { name: /sonnet/i })
        .first()
        .click();
    },
    // Ready once a model is picked: the apply button is enabled.
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('automations.editor.modelSwap.title') })
        .locator('button:enabled', {
          hasText: t('automations.editor.modelSwap.apply'),
        }),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('automations.editor.modelSwap.title'),
      }),
  },
  {
    // The Editor's Problems list under the canvas: a draft whose triage
    // prompt reads a node that does not exist — the node's error chip, the
    // reason under the Prompt field, Save waiting with its reason, and the
    // list's row with its location and fix.
    name: 'automation-editor-problems',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'triage');
      const prompt = page.getByRole('textbox', {
        name: t('automations.editor.fields.prompt'),
        exact: true,
      });
      await prompt.click();
      await prompt.press('ControlOrMeta+End');
      // The Prompt is a code editor: `{{` closes itself with the caret
      // inside, and the final `}}` steps over the closing braces, so the
      // typed text ends as one template.
      await prompt.pressSequentially(' {{ nodes.nope.output }}');
      // The button's name opens with the panel's title ("Problems: 1 error")
      // once the check of the draft has settled.
      const problems = page.getByRole('button', {
        name: new RegExp(
          `^${escapeRegExp(t('automations.problems.title'))}: 1 `,
        ),
      });
      await problems.click({ timeout: 30_000 });
    },
    readyWhen: (page) =>
      page
        .getByRole('region', {
          name: t('automations.problems.title'),
          exact: true,
        })
        .getByRole('listitem')
        .first(),
  },
  {
    // Possible paths open beside the canvas with Path 2 pinned: the nodes
    // off that path dashed with the reason they don't run, End marking the
    // outputs that stay empty on it, and the nodes whose failure ends the
    // run listed under the paths.
    name: 'automation-editor-paths',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      // The button counts the paths ("3 paths"); find it by its words.
      await page
        .getByRole('button', {
          name: pluralPattern(t('automations.paths.button')),
        })
        .click();
      await page.locator('[data-flow-path-row="path:2"]').click();
    },
    readyWhen: (page) =>
      page.locator('[data-flow-path-row="path:2"][aria-pressed="true"]'),
  },
  {
    // A Prompt in the code editor: `{{` typed on its last line became a
    // template with the caret inside, and after `nodes.` the completion
    // list offers the nodes that run earlier, with their shapes.
    name: 'automation-editor-code',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'triage');
      const prompt = page.getByRole('textbox', {
        name: t('automations.editor.fields.prompt'),
        exact: true,
      });
      await prompt.click();
      // The prompt ends with a line break, so its end is an empty line.
      await prompt.press('ControlOrMeta+End');
      await prompt.pressSequentially('{{nodes.');
    },
    // Inbox is the one node that runs before Triage.
    readyWhen: (page) =>
      page
        .getByRole('listbox')
        .getByRole('option')
        .filter({ hasText: 'inbox' })
        .first(),
  },
  {
    // A node's Shape tab: what Triage receives and returns, where the
    // returned shape comes from (its output schema), and the nodes that read
    // it. The shapes come from the check of the draft.
    name: 'automation-editor-node-shape',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'triage');
      await page
        .getByRole('tab', {
          name: t('automations.editor.inspector.tabs.shape'),
          exact: true,
        })
        .click();
      await expect(
        page.getByText(t('automations.editor.shape.checking'), {
          exact: true,
        }),
      ).toHaveCount(0, { timeout: TIMEOUT.FIRST_PAINT });
    },
    readyWhen: (page) =>
      page.getByRole('heading', {
        name: t('automations.editor.shape.returns'),
        exact: true,
      }),
  },
  {
    // Start's inspector: the trigger in words with Change in General, the
    // run input's fields as a tree, and the JSON Schema behind them in the
    // code editor.
    name: 'automation-editor-start',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, '__start');
      await expect(
        page.getByRole('link', {
          name: t('automations.editor.start.editTrigger'),
          exact: true,
        }),
      ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
    },
    // Start's schema field carries the run dialog's "Input schema" label.
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.detail.runInput.schema'),
        exact: true,
      }),
  },
  {
    // The Source view: the whole document as highlighted YAML with line
    // numbers and fold markers, Copy YAML and Download YAML, and the line
    // saying how to change it.
    name: 'automation-editor-source',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await page
        .getByRole('radio', {
          name: t('automations.canvas.view.source'),
          exact: true,
        })
        .click();
    },
    // The source is a read-only code editor that loads on first use.
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.source.ariaLabel'),
        exact: true,
      }),
  },
  {
    // The Editor on a phone: compact navigation, the canvas filling the
    // height between Start and End, and the run and save controls in the
    // toolbar at its foot.
    name: 'automation-editor-canvas-mobile',
    section: 'platform',
    route: '/dashboard/:orgId/automations/gmail-triage-inbox/editor',
    prepare: settleAutomationEditor,
    readyWhen: (page) => laidOutAutomationCanvas(page),
    viewport: { width: 390, height: 844 },
  },
  {
    // An automation's General tab — its trigger (the pack's repeat rule,
    // every 6 hours, with its zone, missed-runs setting and next runs) above
    // the projects it is bound to. The form paints before the trigger query
    // answers, so gate on the schedule picker naming the pack's rule. The
    // section is tall.
    name: 'automation-general-trigger',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${PICKER_AUTOMATION}/general`,
    readyWhen: schedulePicker,
    viewport: { width: 1440, height: 900 },
  },
  {
    // The schedule picker open on its presets: every 15 minutes to monthly,
    // the stored rule's custom row checked with its sentence, and the next
    // three runs under them. Nothing is saved.
    name: 'automation-trigger-schedule-presets',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${PICKER_AUTOMATION}/general`,
    prepare: async (page) => {
      await openSchedulePicker(page);
    },
    // The list is named for its zone too ("Next runs · UTC").
    readyWhen: (page) =>
      schedulePopover(page).getByRole('list', {
        name: labelStart(t('recurrence.nextRuns')),
      }),
  },
  {
    // Custom times: weekdays at 9:00 and 17:30, built as a reader does —
    // the Week unit, the five day chips, a typed time and an added one —
    // with the next runs they give. A draft only: the popover is never
    // saved, so the stored schedule is untouched.
    name: 'automation-trigger-schedule-custom-times',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${PICKER_AUTOMATION}/general`,
    prepare: async (page) => {
      const popover = await openCustomView(page, 'recurrence.customTimes');
      await popover
        .getByRole('radio', {
          name: t('recurrence.editor.units.weekly'),
          exact: true,
        })
        .click();
      await pickWorkweek(popover, await pageLocale(page));
      await typeTime(timeRow(popover, 1), 9, 0);
      await popover
        .getByRole('button', {
          name: t('recurrence.editor.addTime'),
          exact: true,
        })
        .click();
      await typeTime(timeRow(popover, 2), 17, 30);
    },
    readyWhen: (page) =>
      timeRow(schedulePopover(page), 2).getByRole('spinbutton', {
        name: t('timeField.minutes'),
        exact: true,
      }),
    // Two times make the popover taller than the default window; its
    // Cancel and Save stay in view.
    viewport: { width: 1440, height: 960 },
  },
  {
    // Custom interval: every 15 minutes on weekdays, only between 8:00 and
    // 18:00 (the hours the checkbox starts with), with the line naming the
    // day's first and last run. A draft only, like the shot above.
    name: 'automation-trigger-schedule-interval',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${PICKER_AUTOMATION}/general`,
    prepare: async (page) => {
      const popover = await openCustomView(page, 'recurrence.customInterval');
      await popover.getByRole('combobox').click();
      // "15 minutes", "15 Minuten": the step leads its option's name.
      await page.getByRole('option', { name: /^15\s/ }).click();
      await pickWorkweek(popover, await pageLocale(page));
      await popover
        .getByRole('checkbox', {
          name: t('recurrence.editor.onlyBetween'),
          exact: true,
        })
        .check();
    },
    readyWhen: (page) =>
      schedulePopover(page).getByText(
        labelStart(labelPrefix('recurrence.editor.windowHint.sameDay')),
      ),
  },
  {
    // A start the trigger could not make, and why: the pull-request review
    // pack switched on without the repository its inputs require (seeded),
    // so its schedule's last start was refused. The notice names the
    // version, offers Add the missing fields and the editor, and its
    // Technical details are open on the code and the missing fields.
    name: 'automation-trigger-skip-reason',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TRIGGER_SKIP.automation}/general`,
    prepare: async (page) => {
      const section = triggerSection(page);
      await expect(
        section.getByText(t('automations.trigger.skip.inputRefused.title'), {
          exact: true,
        }),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await section
        .getByText(t('automations.trigger.skip.technicalDetails'), {
          exact: true,
        })
        .click();
    },
    readyWhen: (page) =>
      triggerSection(page).getByText('AUTOMATION_INPUT_INVALID', {
        exact: true,
      }),
    capture: triggerSection,
    // The section is captured whole, and only what the window shows is
    // painted: it must fit.
    viewport: { width: 1440, height: 1600 },
  },
  {
    // A webhook installed in two projects (seeded): one URL per project with
    // the token masked, the test request reading the URL from the sender's
    // environment, and the recent deliveries, each recognised by its
    // Idempotency-Key. The rig's origin becomes a customer's.
    name: 'automation-trigger-webhook',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_WEBHOOK.automation}/general`,
    readyWhen: (page) =>
      triggerSection(page)
        .getByRole('list', {
          name: t('automations.trigger.webhook.deliveries.title'),
          exact: true,
        })
        .getByRole('listitem')
        .nth(DEMO_WEBHOOK.deliveries.length - 1),
    sanitize: replaceRigNames,
    capture: triggerSection,
    // Tall enough for the whole section, like the shot above.
    viewport: { width: 1440, height: 1200 },
  },
  {
    // The event list of a Platform event trigger, open: the events grouped
    // by what they concern, each with its name, id and when it is raised.
    // The trigger type changes in the form only; nothing is saved.
    name: 'automation-trigger-event',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${PICKER_AUTOMATION}/general`,
    prepare: async (page) => {
      await expect(schedulePicker(page)).toBeVisible({
        timeout: TIMEOUT.FIRST_PAINT,
      });
      await page
        .getByRole('combobox', {
          name: labelStart(t('automations.trigger.kindLabel')),
        })
        .click();
      await page
        .getByRole('option', {
          name: t('automations.trigger.kinds.event'),
          exact: true,
        })
        .click();
      // The event field is a button that opens a searchable list.
      await page
        .getByRole('button', {
          name: labelStart(t('automations.trigger.eventLabel')),
        })
        .click();
    },
    readyWhen: (page) =>
      page.getByRole('option', {
        name: labelStart(t('automations.trigger.events.taskCreated.label')),
      }),
  },
  {
    // The Test run dialog: the run input as JSON in the code editor, and the
    // input schema expanded as a tree of fields with their kinds.
    name: 'automation-run-input',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TEST_RUN.automation}/editor`,
    prepare: async (page) => {
      // The run button can paint before the saved document has loaded. Wait
      // for its version picker so Test run has the saved input schema.
      await expect(
        page.getByRole('button', {
          name: t('automations.detail.versionSelect'),
          exact: true,
        }),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await page
        .getByRole('button', {
          name: t('automations.detail.runMock'),
          exact: true,
        })
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('automations.detail.runMock'),
        exact: true,
      });
      await dialog
        .getByRole('textbox', { name: t('automations.detail.runInput.label') })
        .fill(JSON.stringify(DEMO_TEST_RUN.input, null, 2));
      await dialog
        .getByText(t('automations.detail.runInput.schema'), { exact: true })
        .click();
      await expect(
        dialog.getByRole('button', {
          name: t('automations.detail.runMock'),
          exact: true,
        }),
      ).toBeEnabled();
    },
    readyWhen: (page) =>
      page.getByRole('dialog', {
        name: t('automations.detail.runMock'),
        exact: true,
      }),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('automations.detail.runMock'),
        exact: true,
      }),
  },
  {
    // The seeded test run of the GitHub triage pack, opened from the Runs
    // tab as a reader does: status, mode, version, starter and timing above
    // the workflow with every node's result; the effects list starts below
    // the fold (the canvas grows with the window). The canvas draws its
    // boxes before the trace arrives — gate on the last node's run state.
    name: 'automation-run-detail',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TEST_RUN.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
    },
    readyWhen: (page) =>
      page.locator('[data-flow-node="report"][data-flow-state="succeeded"]'),
    localizedReadyWhen: (page) =>
      page.getByRole('heading', {
        name: labelStart(labelPrefix('automations.runs.heading')),
      }),
  },
  {
    // The seeded failed test run of the invoice digest: the node that failed
    // in view, framed red with its error line, the way the run took to it
    // brought forward while the rest steps back, and End saying where the
    // run failed.
    name: 'automation-run-failed',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_FAILED_RUN.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'failed').click();
    },
    readyWhen: (page) =>
      page.locator(
        `[data-flow-node="${DEMO_FAILED_RUN.failsAt}"][data-flow-state="failed"]`,
      ),
  },
  {
    // The weekly digest's Versions tab: v3 live in place of v2, when it went
    // live and who deployed it, then every saved version newest first with
    // its message, who saved it and through what, what it changed and its
    // tests.
    name: 'automation-versions',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_VERSIONS.automation}/versions`,
    prepare: async (page) => {
      await expect(
        page.getByRole('heading', {
          name: t('automations.deployments.live.title').replace(
            '{version}',
            String(DEMO_VERSIONS.deploys.at(-1)),
          ),
        }),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
    },
    // The rows arrive after the card, and their authors after the rows:
    // gate on the oldest version's row with its author named.
    readyWhen: (page) =>
      page
        .getByRole('row')
        .filter({ hasText: DEMO_VERSIONS.versions[0].message })
        .filter({ hasNot: page.locator('[data-slot="author-pending"]') }),
  },
  {
    // v4 of the weekly digest compared with v3 on one chart: Post renamed
    // Publish, Summarize's code changed, and the renamed step's changes open
    // beside the chart.
    name: 'automation-version-compare',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_VERSIONS.automation}/versions/4?from=3`,
    prepare: async (page) => {
      const publish = flowNode(page, 'publish');
      await expect(publish).toHaveAttribute('data-flow-diff', 'renamed', {
        timeout: TIMEOUT.FIRST_PAINT,
      });
      await publish.click();
    },
    readyWhen: (page) =>
      page.getByRole('complementary', {
        name: t('automations.compare.panel.label'),
      }),
  },
  {
    // An edit of v2 of the weekly digest about to be saved while v4 is the
    // latest: the dialog names the version it creates and the one it is
    // based on, says that v3 and v4 are not in the draft, and reviews the
    // edit — one line of Post's code.
    name: 'automation-version-save-review',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_VERSIONS.automation}/editor?version=2`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'post');
      const code = page.getByRole('textbox', {
        name: t('automations.editor.fields.code'),
        exact: true,
      });
      await code.click();
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.type(' // for the team channel');
      await page
        .getByRole('button', { name: t('common.actions.save'), exact: true })
        .filter({ visible: true })
        .first()
        .click();
      await page
        .getByRole('dialog', {
          name: t('automations.detail.saveDialog.title'),
        })
        .getByText(t('automations.detail.saveDialog.review'), { exact: true })
        .click();
    },
    // The review's code comparison loads on first use: gate on the line the
    // edit added, drawn in it.
    readyWhen: (page) =>
      page
        .getByRole('dialog', {
          name: t('automations.detail.saveDialog.title'),
        })
        .getByText(/for the team channel/)
        .first(),
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('automations.detail.saveDialog.title'),
      }),
    viewport: { width: 1440, height: 1000 },
  },
  {
    // The editor's Tests tab under the canvas after Run all: the small
    // order's test passed, the big order's failed, and its result beside
    // the canvas says where the output differs from what it expects.
    name: 'automation-tests',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor?panel=tests`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      const dock = page.getByRole('region', {
        name: t('automations.tests.title'),
        exact: true,
      });
      await dock
        .getByRole('button', { name: t('automations.tests.runAll') })
        .click();
      // The row's name opens with its status ("Failed: …") once the run
      // has answered.
      const failed = dock.getByRole('button', {
        name: new RegExp(
          `^${escapeRegExp(t('testResults.status.failed'))}: ${escapeRegExp(DEMO_TESTS.failing)}`,
        ),
      });
      await failed.click({ timeout: 30_000 });
    },
    readyWhen: (page) =>
      page.getByRole('group', {
        name: t('automations.tests.result.diffLabel'),
      }),
  },
  {
    // A test's Setup beside the canvas: the big order's input as JSON, the
    // pickers for the steps it simulates, and its expectation of the
    // output, compared with Includes.
    name: 'automation-test-setup',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor?panel=tests&test=1`,
    prepare: settleAutomationEditor,
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.tests.fields.name'),
        exact: true,
      }),
    viewport: { width: 1440, height: 1100 },
  },
  {
    // The order discounts' tests after Run all, with the possible paths
    // open on the canvas: both orders go down the path that skips Review,
    // which only an order of a thousand or more reaches, so the line above
    // the tests reads one of two paths covered and the other path untested.
    name: 'automation-test-coverage',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor?panel=tests`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      const dock = page.getByRole('region', {
        name: t('automations.tests.title'),
        exact: true,
      });
      await dock
        .getByRole('button', { name: t('automations.tests.runAll') })
        .click();
      await dock
        .getByRole('button', {
          name: new RegExp(
            `^${escapeRegExp(t('testResults.status.failed'))}: ${escapeRegExp(DEMO_TESTS.failing)}`,
          ),
        })
        .waitFor({ timeout: 30_000 });
      await page
        .getByRole('button', {
          name: pluralPattern(t('automations.paths.button')),
        })
        .click();
    },
    // A path reads which tests go down it once their results are in.
    readyWhen: (page) =>
      page
        .getByText(
          new RegExp(
            `^${escapeRegExp(t('automations.paths.clause.tested').split('{names}')[0] ?? '')}`,
          ),
        )
        .first(),
  },
  {
    // A try of the draft over the canvas. Adding a blank test makes a
    // draft; Test run tries it with a wholesale order, so the Unsaved test
    // strip says how it ended and Review — which only an order of a
    // thousand or more reaches — shows on its own tab what it got.
    name: 'automation-try-draft',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor?panel=tests`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      const dock = page.getByRole('region', {
        name: t('automations.tests.title'),
        exact: true,
      });
      await dock
        .getByRole('button', { name: t('automations.tests.add') })
        .first()
        .click();
      await page
        .getByRole('menuitem', { name: t('automations.tests.addFrom.blank') })
        .click();
      await page
        .getByRole('button', { name: t('automations.detail.runMock') })
        .filter({ visible: true })
        .first()
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('automations.detail.runMock'),
      });
      await dialog
        .getByRole('textbox', { name: t('automations.detail.runInput.label') })
        .click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.type('{"quantity": 1200, "unitPrice": 20}');
      await dialog
        .getByRole('button', { name: t('automations.detail.runMock') })
        .click();
      await page
        .getByRole('region', { name: t('automations.try.unsaved') })
        .waitFor({ timeout: 30_000 });
      await openAutomationNode(page, 'review');
      await page
        .getByRole('tab', {
          name: t('automations.editor.inspector.tabs.runTry'),
        })
        .click();
    },
    // The strip has its words once the try answered.
    readyWhen: (page) =>
      page
        .getByRole('region', { name: t('automations.try.unsaved') })
        .getByText(
          new RegExp(
            escapeRegExp(
              t('automations.try.succeeded').split('{duration}')[0] ?? '',
            ),
          ),
        ),
  },
  {
    // Total tested alone: Discount pinned to a 20 % rate and a wholesale
    // input, the rest of the draft left out, and Total's Node test tab with
    // what it received and returned.
    name: 'automation-step-test',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, 'total');
      await page
        .getByRole('button', { name: t('automations.stepTest.menu') })
        .click();
      await page
        .getByRole('menuitem', { name: t('automations.stepTest.this') })
        .click();
      const dialog = page.getByRole('dialog', {
        name: t('automations.stepTest.title').replace('{node}', 'Total'),
      });
      const fill = async (name: string, json: string) => {
        await dialog.getByRole('textbox', { name }).click();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.insertText(json);
      };
      await fill('Discount', '{"rate": 0.2}');
      await fill(
        t('automations.detail.runInput.label'),
        '{"quantity": 1000, "unitPrice": 2}',
      );
      await dialog
        .getByRole('button', { name: t('automations.stepTest.run') })
        .click();
      await page
        .getByRole('tab', {
          name: t('automations.editor.inspector.tabs.runNodeTest'),
        })
        .click();
    },
    // The strip says how the test ended once it answered.
    readyWhen: (page) =>
      page
        .getByRole('region', {
          name: t('automations.try.nodeTest').replace('{node}', 'Total'),
        })
        .getByText(
          new RegExp(
            escapeRegExp(
              t('automations.try.succeeded').split('{duration}')[0] ?? '',
            ),
          ),
        ),
  },
  {
    // The Test run dialog of a draft with Start from open: the tests to
    // start the input from, and nothing or the required fields.
    name: 'automation-run-start-from',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TESTS.automation}/editor?panel=tests`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      const dock = page.getByRole('region', {
        name: t('automations.tests.title'),
        exact: true,
      });
      await dock
        .getByRole('button', { name: t('automations.tests.add') })
        .first()
        .click();
      await page
        .getByRole('menuitem', { name: t('automations.tests.addFrom.blank') })
        .click();
      await page
        .getByRole('button', { name: t('automations.detail.runMock') })
        .filter({ visible: true })
        .first()
        .click();
      await page
        .getByRole('dialog', { name: t('automations.detail.runMock') })
        .getByRole('button', { name: t('automations.detail.runSource.button') })
        .click();
    },
    readyWhen: (page) =>
      page
        .getByRole('menu')
        .getByRole('menuitem', { name: DEMO_TESTS.failing }),
  },
  {
    // A test run of v1 and one of v2 of the weekly digest compared: what
    // differs, with the way to the versions' comparison, and both runs on
    // the steps of both versions — Summarize, which v1 lacks, dashed for A.
    name: 'automation-run-compare-versions',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_VERSIONS.automation}/runs`,
    prepare: async (page) => {
      const boxes = page.getByRole('checkbox', {
        name: t('common.aria.selectRow'),
      });
      await expect(boxes).toHaveCount(DEMO_VERSIONS.runs.length, {
        timeout: TIMEOUT.FIRST_PAINT,
      });
      await boxes.nth(0).click();
      await boxes.nth(1).click();
      await page
        .getByRole('button', { name: t('automationRuns.list.compare') })
        .click();
      // The chart opens on its top at a readable zoom; drag it up from an
      // empty spot so the step only v2 has is in view.
      const absent = page
        .getByText(t('flow.compare.absent').replace('{label}', 'A'))
        .first();
      await absent.waitFor({ state: 'attached', timeout: TIMEOUT.FIRST_PAINT });
      const pane = await page
        .locator('.react-flow__pane')
        .first()
        .boundingBox();
      if (pane !== null) {
        const x = pane.x + pane.width - 120;
        const y = pane.y + pane.height - 40;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y - 300, { steps: 12 });
        await page.mouse.up();
      }
    },
    readyWhen: (page) =>
      page.getByText(t('flow.compare.absent').replace('{label}', 'A')).first(),
    // Tall enough for the chart under what differs and the outputs.
    viewport: { width: 1440, height: 1400 },
  },
  {
    // Settings > Connectors with Add credential open on its first step — the
    // shipped connector catalog. The page itself is the credentials table
    // (the seeded Tavily key), so the catalog is what a reader picks from.
    name: 'connectors-add-credential',
    section: 'platform',
    route: '/dashboard/:orgId/settings/connectors',
    prepare: async (page) => {
      // Let the table resolve first: the Add button paints before the rows,
      // and the dialog lists configured connectors ahead of the rest.
      await expect(
        page
          .getByRole('row')
          .filter({ hasText: 'Tavily' })
          .first()
          .or(page.getByText(t('emptyStates.connectors.title')).first())
          .first(),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await page
        .getByRole('button', { name: t('settings.credentials.addCredential') })
        .first()
        .click();
    },
    // The catalog renders from the connectors query the table already holds,
    // so a vendor card is the honest "dialog is up" marker.
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('settings.credentials.catalog.title') })
        .getByRole('button', { name: /Confluence/ })
        .first(),
  },
  {
    // Settings > Connectors > Add credential > HTTP, filled in as the HTTP
    // page's credential: API key as the method, the credential's name, the
    // key (masked), the Base URL every call stays under, and the header the
    // key is sent in. Nothing is submitted.
    name: 'automation-http-credential',
    section: 'platform',
    route: '/dashboard/:orgId/settings/connectors',
    prepare: async (page) => {
      // The seeded HTTP row settles the table before Add credential opens.
      await expect(
        page.getByRole('row').filter({ hasText: DEMO_HTTP.credential }).first(),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      await fillHttpCredentialForm(page, t);
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('settings.credentials.addTitle') })
        .getByRole('textbox', { name: 'Base URL', exact: true }),
    capture: (page) =>
      page.getByRole('dialog', { name: t('settings.credentials.addTitle') }),
  },
  {
    // The Editor with the HTTP page's automation: its http.get step selected,
    // and the step's Input in the inspector — a path under the credential's
    // base URL and the query.
    name: 'automation-http-step',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_HTTP.automation}/editor`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, DEMO_HTTP.node);
    },
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.editor.fields.input'),
        exact: true,
      }),
  },
  {
    // The Editor with the knowledge search page's automation: its search
    // step selected, and the step's Input in the inspector — the question
    // from the run's input, the documents, three passages.
    name: 'automation-knowledge-search-step',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_KNOWLEDGE_SEARCH.automation}/editor`,
    prepare: async (page) => {
      await settleAutomationEditor(page);
      await openAutomationNode(page, DEMO_KNOWLEDGE_SEARCH.node);
    },
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('automations.editor.fields.input'),
        exact: true,
      }),
  },
  {
    // The seeded live run of that automation in Website relaunch, with its
    // search step selected: what the step received, and the passages it
    // returned from the project's files and the shared documents.
    name: 'automation-knowledge-search-run',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_KNOWLEDGE_SEARCH.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
      await page
        .locator(
          `[data-flow-node="${DEMO_KNOWLEDGE_SEARCH.node}"][data-flow-state="succeeded"]`,
        )
        .click();
    },
    readyWhen: (page) =>
      page.getByText(t('automationRuns.data.returned'), { exact: true }),
  },
  {
    // That live run saved as a test from its page: the editor opens with
    // the run, the test expects what the run returned, and the search
    // answers in the test as it did in the run.
    name: 'automation-save-as-test',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_KNOWLEDGE_SEARCH.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
      await page
        .getByRole('button', { name: t('automationRuns.again.menu') })
        .click();
      await page
        .getByRole('menuitem', { name: t('automationRuns.again.saveAsTest') })
        .click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('automations.tests.fromRun.title') })
        .getByRole('checkbox', { name: 'Related' }),
    capture: (page) =>
      page.getByRole('dialog', { name: t('automations.tests.fromRun.title') }),
  },
  {
    // The seeded live run of the task creation demo in Customer onboarding
    // portal, with its step selected: what the step received, and the task
    // it returned — its id, number, title and the link that opens it.
    name: 'automation-task-create-run',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TASK_CREATE.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
      await page
        .locator(
          `[data-flow-node="${DEMO_TASK_CREATE.node}"][data-flow-state="succeeded"]`,
        )
        .click();
    },
    readyWhen: (page) =>
      page.getByText(t('automationRuns.data.returned'), { exact: true }),
  },
  {
    // The seeded live run of the Daily task digest, created from its
    // starter in Website relaunch, with its task listing step selected: the
    // tasks it read — oldest first, each with its number, status, assignee
    // and link. What the step was asked fills the top of the step's panel, so
    // the panel, not the page, scrolls to what it returned.
    name: 'automation-task-list-run',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_TASK_DIGEST.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
      await page
        .locator(
          `[data-flow-node="${DEMO_TASK_DIGEST.node}"][data-flow-state="succeeded"]`,
        )
        .click();
      await page
        .getByText(t('automationRuns.data.returned'), { exact: true })
        .evaluate((label) => {
          const panel = label.closest('section[tabindex="-1"]');
          if (panel === null) return;
          panel.scrollTop +=
            label.getBoundingClientRect().top -
            panel.getBoundingClientRect().top -
            16;
        });
    },
    readyWhen: (page) =>
      page.getByText(t('automationRuns.data.returned'), { exact: true }),
  },
  {
    // The seeded live run of the notify demo, with its step selected: what
    // the step sent, and whom it reached — the owner, who started the run.
    name: 'automation-notify-run',
    section: 'platform',
    route: `/dashboard/:orgId/automations/${DEMO_NOTIFY.automation}/runs`,
    prepare: async (page) => {
      await runRow(page, 'success').click();
      await page
        .locator(
          `[data-flow-node="${DEMO_NOTIFY.node}"][data-flow-state="succeeded"]`,
        )
        .click();
    },
    readyWhen: (page) =>
      page.getByText(t('automationRuns.data.returned'), { exact: true }),
  },
  {
    // The owner's bell, open on the notify demo's message: the step's title
    // and words in the frame that names the automation, and the action that
    // opens the report's site in a new tab.
    name: 'automation-notify-bell',
    section: 'platform',
    route: '/dashboard/:orgId',
    prepare: async (page) => {
      await page
        .getByRole('button', {
          name: new RegExp(`^${t('navigation.notifications')}`),
        })
        .click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('navigation.notifications') })
        .getByText(DEMO_NOTIFY.title, { exact: true }),
    capture: (page) =>
      page.getByRole('dialog', { name: t('navigation.notifications') }),
  },
  {
    // Settings > API > MCP — outbound MCP-server management is retired, so the
    // endpoint (plus the engine method list) is the whole MCP surface. It is an
    // API surface, not one of the per-vendor connectors, and has its own page.
    name: 'settings-mcp-endpoint',
    section: 'platform',
    route: '/dashboard/:orgId/settings/api/mcp',
    // Gate on the Organization slug row, which renders only once the org query
    // resolves — the example request embeds that slug, so waiting for it keeps
    // the field from re-rendering (and un-sanitizing its origin) after
    // `sanitize` runs.
    readyWhen: (page) =>
      page.getByText(t('settings.mcpEndpoint.orgSlug.title')),
    // The endpoint URL and the example request print the rig's origin.
    sanitize: replaceRigNames,
  },
  {
    // Settings > API > Connected agents — coding agents that signed in as the
    // person, each with the access it was given and when it last called. They
    // sign in through the real consent page (`ensureDemoAgents`), so what the
    // list shows is what the product recorded; a rerun adds none. Gate on the
    // last agent's row and the footer that counts them, which only paint once
    // the read returned.
    name: 'settings-connected-agents',
    section: 'platform',
    route: '/dashboard/:orgId/settings/api/agents',
    prepare: async (page, ctx) => {
      await ensureDemoAgents(page, ctx.orgId, DEMO_AGENTS);
    },
    readyWhen: (page) =>
      page
        .getByRole('row')
        .filter({ hasText: DEMO_AGENTS[DEMO_AGENTS.length - 1].name })
        .getByText(DEMO_AGENTS[DEMO_AGENTS.length - 1].name, { exact: true }),
    localizedReadyWhen: (page) =>
      page.getByRole('columnheader', {
        name: t('agentConnections.list.columns.lastUsed'),
      }),
  },
  {
    // The dialog behind Connect a coding agent: the commands for the agent in
    // use, whether one has signed in yet, and what to say to it first. Opened
    // from the list; nothing is copied or run. The commands print the rig's
    // address, so `sanitize` gives them the production-shaped host.
    name: 'settings-connect-agent',
    section: 'platform',
    route: '/dashboard/:orgId/settings/api/agents',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('agentConnections.list.connectAction') })
        .click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('codingAgent.dialog.title') })
        .getByText('claude mcp login tale', { exact: true }),
    sanitize: replaceRigNames,
    capture: (page) =>
      page.getByRole('dialog', { name: t('codingAgent.dialog.title') }),
  },
  {
    // The page a coding agent sends the browser to when it signs in: who is
    // asking, which organization, how much it may do and what that comes to.
    // An app that registered itself is the state a capture can reach without
    // the internet; it shows the Unverified badge and its warning. The agent
    // is registered and never allowed, so no connection is left behind.
    // Cropped to the page's main area, without the logo row. The docs draw an
    // image as wide as their column, so the viewport is only as wide as that
    // column: the form shows at the scale of the page, not blown up from its
    // own 400px. The page scrolls inside its frame and paints only what the
    // viewport shows, so the viewport is as tall as the whole form.
    name: 'agent-consent',
    section: 'platform',
    route: '/oauth/consent',
    viewport: { width: 720, height: 1700 },
    prepare: async (page) => {
      await openConsentPage(page, DEMO_CONSENT_AGENT);
    },
    readyWhen: (page) =>
      page.getByText(
        t('agentConnections.consent.summary.title').replace(
          '{client}',
          DEMO_CONSENT_AGENT,
        ),
        { exact: true },
      ),
    capture: (page) => page.getByRole('main'),
  },
  {
    // Settings > API > WebDAV — connection details and the app-password
    // generator.
    name: 'settings-webdav',
    section: 'platform',
    route: '/dashboard/:orgId/settings/api/webdav',
    prepare: async (page) => {
      // Wait for the organization-derived URL, not the static section title;
      // a late query render would replace the sanitized origin again.
      await expect(
        page.getByText(/\/dav\/[^/]+\/documents\//).first(),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
    },
    readyWhen: (page) => page.getByText(DEMO_WEBDAV_RETIRED_LABEL),
    // The connection URL shows the capture rig's localhost origin.
    sanitize: replaceRigNames,
  },
  {
    // Settings > Account — the sign-in methods a member manages for
    // themselves: the password, two-factor authentication and passkeys, with
    // one passkey registered. `prepare` registers it through the real dialog
    // against a virtual authenticator (the WebAuthn ceremony a browser runs),
    // confirming the password first when the stored session is older than a
    // day. The passkey stays; a later run finds it listed and skips ahead.
    name: 'settings-account-security',
    section: 'platform',
    route: '/dashboard/:orgId/settings/account',
    // Tall enough for the whole page, Profile down to Passkeys.
    viewport: { width: 1440, height: 1260 },
    prepare: async (page) => {
      const passkeys = page.getByRole('region', {
        name: t('twoFactor.passkeys.title'),
      });
      const add = passkeys.getByRole('button', {
        name: t('twoFactor.passkeys.addButton'),
      });
      const listed = passkeys.getByRole('cell', { name: DEMO_PASSKEY_NAME });
      // The list reads after the section paints: wait for its answer.
      await expect(
        listed.or(passkeys.getByText(t('twoFactor.passkeys.empty'))),
      ).toBeVisible({ timeout: TIMEOUT.FIRST_PAINT });
      if (await listed.isVisible()) return;

      const cdp = await page.context().newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      await add.click();
      const dialog = page.getByRole('dialog', {
        name: t('twoFactor.passkeys.addButton'),
      });
      const password = dialog.getByRole('textbox', {
        name: t('twoFactor.confirmPassword.label'),
        exact: true,
      });
      const name = dialog.getByRole('textbox', {
        name: t('twoFactor.passkeys.nameLabel'),
      });
      await expect(password.or(name)).toBeVisible();
      if (await password.isVisible()) {
        await password.fill(DEMO_OWNER.password);
        await dialog
          .getByRole('button', { name: t('twoFactor.confirmPassword.submit') })
          .click();
      }
      await name.fill(DEMO_PASSKEY_NAME);
      await dialog
        .getByRole('button', { name: t('twoFactor.passkeys.addButton') })
        .click();
      await expect(dialog).toBeHidden({ timeout: TIMEOUT.PERSIST });
    },
    readyWhen: (page) =>
      page
        .getByRole('region', { name: t('twoFactor.passkeys.title') })
        .getByRole('cell', { name: DEMO_PASSKEY_NAME }),
  },
  {
    // Settings > Preferences — the custom-instructions section with its
    // toggle over the org default: the per-user layer the chat prompt reads.
    name: 'settings-preferences',
    section: 'platform',
    route: '/dashboard/:orgId/settings/personalization',
    // Gate on the instructions field: it exists only once the preferences
    // read has answered AND the feature is on (the seed turns it on and
    // writes the text), so its presence is the page's settled state.
    readyWhen: (page) =>
      page.getByRole('textbox', {
        name: t('personalization.page.customInstructions.title'),
      }),
  },
  {
    // Settings > Usage — the reader's standing under every budget cap that
    // binds them (the demo org's default and organization rules) and their
    // storage quota. The two reads settle independently: the shared section
    // paints only once the budget read answers, then gate on the storage
    // meter, which waits on the upload-usage read.
    name: 'settings-usage',
    section: 'platform',
    // Taller than the default so the Storage section clears the fold under
    // the owner's six budget rows.
    viewport: { width: 1440, height: 1024 },
    route: '/dashboard/:orgId/settings/usage',
    prepare: async (page) => {
      await expect(
        page.getByRole('heading', { name: t('settings.usage.shared.title') }),
      ).toBeVisible({ timeout: TIMEOUT.PERSIST });
    },
    readyWhen: (page) =>
      page.getByRole('progressbar', {
        name: new RegExp(`^${t('settings.usage.storage.label')}: `),
      }),
  },
  // Settings > Metrics — each page over two months of past work, which only
  // these shots see (`metrics-history.ts`). Tall enough for the first table.
  metricsShot({
    name: 'metrics-overview',
    page: 'overview',
    viewport: { width: 1440, height: 1240 },
  }),
  metricsShot({
    name: 'metrics-usage',
    page: 'usage',
    viewport: { width: 1440, height: 1140 },
  }),
  metricsShot({
    name: 'metrics-chats',
    page: 'chats',
    viewport: { width: 1440, height: 1100 },
  }),
  metricsShot({
    name: 'metrics-runs',
    page: 'runs',
    viewport: { width: 1440, height: 1240 },
  }),
  metricsShot({
    // One project, opened the way a reader opens it: from its row.
    name: 'metrics-project',
    page: 'projects',
    viewport: { width: 1440, height: 1000 },
    open: async (page) => {
      await page
        .getByRole('button', {
          name: t('metrics.table.open').replace(
            '{name}',
            DEMO_PROJECTS[0].name,
          ),
        })
        .click();
      await expect(
        page.getByRole('heading', { name: DEMO_PROJECTS[0].name }),
      ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
    },
  }),
  metricsShot({
    // The period menu over the page it belongs to.
    name: 'metrics-period',
    page: 'usage',
    viewport: { width: 1440, height: 900 },
    open: async (page) => {
      await page
        .getByRole('button', { name: labelStart(t('metrics.range.label')) })
        .click();
      // The calendar arrives after the panel.
      await expect(
        page
          .getByRole('dialog', { name: t('metrics.range.label') })
          .getByRole('table'),
      ).toBeVisible({ timeout: TIMEOUT.VISIBLE });
    },
  }),
  {
    // The independent server-audio selection on Models. Crop to this section
    // so its current pick remains readable at normal documentation width.
    // Wait for the resolved status, not the static title above a skeleton.
    name: 'governance-content-models',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/content-models',
    // The mock gateway lists a speech-to-text model, so Automatic resolves;
    // the "no model available" warning is a broken stack, never the shot.
    readyWhen: (page) => {
      return page
        .getByText(labelPrefix('governance.transcriptionModel.currentModel'))
        .first();
    },
    // The model in use names the provider serving it.
    sanitize: replaceRigNames,
    capture: (page) =>
      page.getByRole('region', {
        name: t('governance.transcriptionModel.title'),
        exact: true,
      }),
  },
  {
    // Governance > Models — image generation switched on with a pinned image
    // model (the demo organization's fixture pins the mock gateway's image
    // model). Gate on the resolved sentence, not the static title above a
    // skeleton; the frame names the vendor a customer's page names.
    name: 'governance-image-generation',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/content-models',
    readyWhen: (page) =>
      imageGenerationSection(page).getByText(
        labelPrefix('governance.imageGeneration.currentModel.pinned'),
      ),
    sanitize: replaceRigNames,
    capture: (page) => imageGenerationSection(page),
  },
  {
    // Governance > Policies & Limits — Chat tools as a new organization has
    // them: files, skills and code all on. The switches read only once the
    // policy has loaded.
    name: 'governance-chat-tools',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/policies-limits',
    readyWhen: (page) =>
      chatToolsSection(page).getByRole('switch', {
        name: t('governance.chatTools.code'),
        checked: true,
      }),
    capture: (page) => chatToolsSection(page),
  },
  {
    // Governance > Models — the organization's standard agent as a new
    // organization has it: on, its agent type and model automatic. The line
    // naming what it runs on for the viewer lands last, once the policy and
    // the viewer's model choice have both answered. It reads one of two
    // ways: the agent works with the chat's own tools and hands over to a
    // runtime, or the runtime runs it throughout.
    name: 'governance-standard-agent',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/content-models',
    readyWhen: (page) =>
      standardAgentSection(page)
        .getByText(labelPrefix('governance.standardAgent.currentNative'))
        .or(
          standardAgentSection(page).getByText(
            labelPrefix('governance.standardAgent.current'),
          ),
        ),
    sanitize: replaceRigNames,
    capture: (page) => standardAgentSection(page),
  },
  {
    // Governance > Models — the model endpoints for API keys, switched on in
    // the demo organization's model access policy. The switch reads on only
    // once the policy has loaded.
    name: 'governance-model-endpoints',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/content-models',
    readyWhen: (page) =>
      modelEndpointsSection(page).getByRole('switch', {
        name: t('governance.modelAccess.modelApi.enabled'),
        checked: true,
      }),
    capture: (page) => modelEndpointsSection(page),
  },
  {
    // Governance > Policies & Limits — budget rules, upload/retention policy,
    // and the feature caps that protect the org. Sandbox limits have their
    // own settings surface next to runtime capacity.
    name: 'governance-policies-limits',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/policies-limits',
    readyWhen: (page) => page.getByText(t('governance.budgets.title')).first(),
    // Land the fold ON a section boundary (measured), not mid-row: any height is
    // a cut somewhere, so cut where the page already has a seam. Here it is the
    // gap under the Retention policy card, which ends at 1595 where Feature
    // controls begins at 1660.
    viewport: { width: 1440, height: 1628 },
  },
  {
    // A budget rule that caps one project: the Project scope, its picker with
    // the project chosen, and a monthly cost cap, with the warning threshold
    // that warns everyone chatting in the project left empty. Captured before
    // it is confirmed, so the demo organization's rules stay as seeded.
    name: 'governance-budget-project-rule',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/policies-limits',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('governance.budgets.addRule') })
        .first()
        .click();
      const dialog = budgetRuleDialog(page);
      await dialog
        .getByRole('combobox', { name: t('governance.budgets.scope') })
        .click();
      await page
        .getByRole('option', {
          name: t('governance.budgets.scopeLabels.project'),
          exact: true,
        })
        .click();
      await dialog.getByLabel(t('governance.budgets.costLimitUsd')).fill('200');
      // The project last: its picker keeps focus without a keyboard ring.
      await dialog
        .getByRole('button', { name: t('governance.budgets.project') })
        .click();
      await page
        .getByRole('option', { name: RELAUNCH_PROJECT, exact: true })
        .click();
    },
    readyWhen: (page) =>
      budgetRuleDialog(page)
        .getByRole('button', { name: t('governance.budgets.project') })
        .filter({ hasText: RELAUNCH_PROJECT }),
    capture: (page) => budgetRuleDialog(page),
  },
  {
    // Governance > Policies & Limits — who may share a skill with the whole
    // organization. The section renders inside a busy skeleton until the
    // policy loads, so wait that out before the crop.
    name: 'governance-skill-sharing',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/policies-limits',
    prepare: async (page) => {
      await expect(skillSharingSection(page)).toBeVisible({
        timeout: TIMEOUT.FIRST_PAINT,
      });
      await expect(
        page.getByRole('status', {
          name: t('governance.skillSharing.title'),
          exact: true,
        }),
      ).toHaveCount(0, { timeout: TIMEOUT.FIRST_PAINT });
    },
    readyWhen: (page) =>
      skillSharingSection(page).getByRole('combobox', {
        name: t('governance.skillSharing.label'),
        exact: true,
      }),
    capture: (page) => skillSharingSection(page),
  },
  {
    // Governance > Policies & Limits — the chat confidentiality notice
    // switched on, its English text saved with a German translation, and
    // French left untranslated so its tab shows the pill. The notice goes
    // back off afterwards: left on, it would appear under every chat shot's
    // composer.
    name: 'governance-confidentiality-notice',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/policies-limits',
    prepare: async (page) => {
      const section = dataNoticeSection(page);
      await section.scrollIntoViewIfNeeded();
      await setDataNotice(page, true);
      const texts = [
        [t('languageSwitcher.locales.en'), DEMO_DATA_NOTICE.en],
        [t('languageSwitcher.locales.de'), DEMO_DATA_NOTICE.de],
        [t('languageSwitcher.locales.fr'), ''],
      ] as const;
      let changed = false;
      for (const [language, text] of texts) {
        await section
          .getByRole('tab', { name: new RegExp(`^${language}`) })
          .click();
        const field = section.getByRole('textbox', {
          // The e2e resolver does not interpolate; fill the one placeholder.
          name: t('governance.dataNotice.textLabel').replace(
            '{language}',
            language,
          ),
          exact: true,
        });
        if ((await field.inputValue()) !== text) {
          await field.fill(text);
          changed = true;
        }
      }
      if (changed) {
        const save = page.getByRole('button', {
          name: t('common.actions.save'),
          exact: true,
        });
        await expect(save).toBeEnabled();
        await save.click();
        await expect(
          page.getByRole('button', {
            name: t('common.actions.saved'),
            exact: true,
          }),
        ).toBeVisible();
      }
      await section
        .getByRole('tab', {
          name: new RegExp(`^${t('languageSwitcher.locales.en')}`),
        })
        .click();
      await section.scrollIntoViewIfNeeded();
    },
    readyWhen: (page) =>
      dataNoticeSection(page).getByRole('tab', {
        name: new RegExp(
          `^${t('languageSwitcher.locales.fr')}.*${t('common.localeTabs.untranslated')}`,
        ),
      }),
    capture: (page) => dataNoticeSection(page),
    restore: (page) => setDataNotice(page, false),
  },
  {
    name: 'settings-sandboxes',
    section: 'platform',
    route: '/dashboard/:orgId/settings/sandboxes',
    prepare: async (page) => {
      const fields = [
        ['project', DEFAULT_SANDBOX_QUOTA.maxSessionsPerOrg],
        ['workflow', DEFAULT_SANDBOX_QUOTA.maxWorkflowSessionsPerOrg],
        ['render', DEFAULT_SANDBOX_QUOTA.maxRenderSessionsPerOrg],
        ['light', DEFAULT_SANDBOX_QUOTA.maxLightSessionsPerOrg],
      ] as const;
      // The dedicated docs org may still hold older saved limits. Set the
      // current defaults through the real editor, so the capture shows the
      // persisted total rather than an unsaved example or fabricated pixels.
      let changed = false;
      for (const [budget, limit] of fields) {
        const input = page.getByRole('spinbutton', {
          name: t(`sandboxes.quota.budgets.${budget}`),
          exact: true,
        });
        await expect(input).toBeEnabled();
        await expect(input).not.toHaveValue('');
        if ((await input.inputValue()) !== String(limit)) {
          await input.fill(String(limit));
          changed = true;
        }
      }
      if (changed) {
        const save = page.getByRole('button', {
          name: t('common.actions.save'),
          exact: true,
        });
        await expect(save).toBeEnabled();
        await save.click();
        await expect(
          page.getByRole('button', {
            name: t('common.actions.saved'),
            exact: true,
          }),
        ).toBeVisible();
        await page.reload();
        for (const [budget, limit] of fields) {
          await expect(
            page.getByRole('spinbutton', {
              name: t(`sandboxes.quota.budgets.${budget}`),
              exact: true,
            }),
          ).toHaveValue(String(limit));
        }
      }
      await expect(
        page.getByRole('status', {
          name: t('sandboxes.limits.total'),
          exact: true,
        }),
      ).toHaveText(
        new RegExp(`^${sandboxQuotaTotal(DEFAULT_SANDBOX_QUOTA)} / \\d+$`),
      );
    },
    readyWhen: (page) =>
      page.getByRole('region', {
        name: t('sandboxes.limits.title'),
        exact: true,
      }),
    capture: (page) =>
      page.getByRole('region', {
        name: t('sandboxes.limits.title'),
        exact: true,
      }),
  },
  {
    name: 'sandbox-workspace-cleanup',
    section: 'platform',
    route: '/dashboard/:orgId/settings/sandboxes',
    prepare: async (page) => {
      // The shot shows the rule every organization starts with: unused
      // workspaces deleted after the default number of days. An earlier run
      // may have saved another value; put the default back through the real
      // editor, so the capture shows the persisted rule.
      const toggle = page.getByRole('switch', {
        name: t('sandboxes.cleanup.deleteUnused'),
        exact: true,
      });
      const days = page.getByRole('spinbutton', {
        name: t('sandboxes.cleanup.unusedDays'),
        exact: true,
      });
      await expect(days).not.toHaveValue('');
      let changed = false;
      if ((await toggle.getAttribute('aria-checked')) !== 'true') {
        await toggle.click();
        changed = true;
      }
      const unusedDays = String(DEFAULT_SANDBOX_WORKSPACES.unusedDays);
      if ((await days.inputValue()) !== unusedDays) {
        await days.fill(unusedDays);
        changed = true;
      }
      // And the disk and size rules it starts with: disk space freed when
      // it runs short, no size cap, the default idle hours.
      const diskSwitch = page.getByRole('switch', {
        name: t('sandboxes.cleanup.reclaimOnDiskPressure'),
        exact: true,
      });
      if ((await diskSwitch.getAttribute('aria-checked')) !== 'true') {
        await diskSwitch.click();
        changed = true;
      }
      const capSwitch = page.getByRole('switch', {
        name: t('sandboxes.cleanup.limitSize'),
        exact: true,
      });
      if ((await capSwitch.getAttribute('aria-checked')) === 'true') {
        await capSwitch.click();
        changed = true;
      }
      const hours = page.getByRole('spinbutton', {
        name: t('sandboxes.cleanup.reclaimMinIdleHours'),
        exact: true,
      });
      const idleHours = String(DEFAULT_SANDBOX_WORKSPACES.reclaimMinIdleHours);
      if ((await hours.inputValue()) !== idleHours) {
        await hours.fill(idleHours);
        changed = true;
      }
      if (changed) {
        const save = page.getByRole('button', {
          name: t('common.actions.save'),
          exact: true,
        });
        await expect(save).toBeEnabled();
        await save.click();
        await expect(
          page.getByRole('button', {
            name: t('common.actions.saved'),
            exact: true,
          }),
        ).toBeVisible();
        await page.reload();
        await expect(
          page.getByRole('spinbutton', {
            name: t('sandboxes.cleanup.unusedDays'),
            exact: true,
          }),
        ).toHaveValue(unusedDays);
      }
    },
    readyWhen: (page) =>
      page.getByRole('spinbutton', {
        name: t('sandboxes.cleanup.unusedDays'),
        exact: true,
      }),
    capture: (page) =>
      page.getByRole('region', {
        name: t('sandboxes.cleanup.title'),
        exact: true,
      }),
  },
  {
    name: 'sandbox-infrastructure-capacity',
    section: 'platform',
    route: '/dashboard/:orgId/settings/sandboxes',
    prepare: async (page) => {
      await expect(
        page.getByRole('button', {
          name: t('sandboxes.capacity.refresh'),
          exact: true,
        }),
      ).toBeEnabled();
      // This shot explains observed capacity. A disconnected spawner must not
      // silently replace the example with four unavailable cards.
      await expect(
        page.getByText(t('sandboxes.capacity.scopes.host'), { exact: true }),
      ).toBeVisible();
    },
    readyWhen: (page) =>
      page.getByRole('region', {
        name: t('sandboxes.capacity.title'),
        exact: true,
      }),
    capture: (page) =>
      page.getByRole('region', {
        name: t('sandboxes.capacity.title'),
        exact: true,
      }),
  },
  {
    // Settings > Sandboxes > Add device — the one-line install-and-connect
    // command and the shorter form for a machine that already has the CLI.
    // Opening the dialog mints a single-use join token; the waiting status
    // renders only once it has arrived.
    name: 'sandbox-add-device',
    section: 'platform',
    route: '/dashboard/:orgId/settings/sandboxes',
    prepare: async (page) => {
      await page
        .getByRole('button', { name: t('sandboxes.devices.add'), exact: true })
        .click();
    },
    readyWhen: (page) =>
      page
        .getByRole('dialog', { name: t('sandboxes.devices.addDialog.title') })
        .getByText(t('sandboxes.devices.addDialog.waiting')),
    // The commands carry the rig's origin and a live join token; the
    // sanitizer swaps in the production-shaped host and the dialog's own
    // stand-in token.
    sanitize: replaceRigNames,
    capture: (page) =>
      page.getByRole('dialog', {
        name: t('sandboxes.devices.addDialog.title'),
      }),
  },
  {
    // Governance > Guardrails — the three filter-layer status cards, the
    // org's custom instructions, and the content-safety, PII, and moderation
    // editors that filter every message in both directions. The enable
    // labels are switches' aria-labels, never text — gate on the recent-events
    // feed's resolved empty state instead: it is the last query on the page to
    // answer, and there are genuinely no events.
    name: 'governance-guardrails',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/guardrails',
    readyWhen: (page) =>
      page
        .getByText(t('governance.guardrailsOverview.recentEvents.empty.title'))
        .first(),
  },
  {
    // Governance > Security & Monitoring — login-attempt limits, password
    // policy, two-factor policy, and the session idle timeout.
    name: 'governance-security-monitoring',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/security-monitoring',
    // Every enable label here is a switch's aria-label, never text, and the
    // four editors reveal together (the route preloads their policies) — gate
    // on the LAST editor's switch; masked leaves are aria-hidden, so the role
    // query resolves only once it has really rendered.
    readyWhen: (page) =>
      page.getByRole('switch', {
        name: t('governance.sessionIdleTimeout.enabled'),
      }),
    // Land the fold ON a section boundary (measured) — 900 sliced the password
    // policy's Save/Discard row, 1120 sliced the two-factor grace-period input.
    viewport: { width: 1440, height: 1260 },
  },
  {
    // Governance > Logs — the audit trail narrowed to the Member category
    // (the `category` search the Filter writes), so the rows are the seed's
    // member and team changes rather than the capture rig's session sweeps.
    // Gate on the row-count footer, which renders once the listing answered.
    name: 'governance-audit-logs',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/logs?category=member',
    readyWhen: (page) => page.locator('output').first(),
    localizedReadyWhen: (page) =>
      page
        .getByRole('heading', { name: t('settings.logs.heading'), exact: true })
        .first(),
  },
  {
    // Governance > Legal hold — the active-holds table and the Place legal
    // hold action that freezes data against the retention sweep.
    name: 'governance-legal-hold',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/legal-hold',
    // Gate on the LAST thing to resolve, not the first. The Place-hold button
    // paints instantly while the release-request tables are still in flight, so
    // gating on it froze two tables mid-skeleton. Their resolved state (the
    // empty-state title — there are genuinely no release requests) is the honest
    // "page is done" marker.
    readyWhen: (page) =>
      page
        .getByText(
          t('governance.legalHold.sections.releaseRequests.empty.title'),
        )
        .first(),
    // Ends after the release-request tables, before the Matters card — 1080 cut
    // straight through that table's header.
    viewport: { width: 1440, height: 960 },
  },
  {
    // Governance > Data subject requests — the DSAR policy and request list
    // with the File request action.
    name: 'governance-data-subject-requests',
    section: 'platform',
    route: '/dashboard/:orgId/settings/governance/data-subject-requests',
    readyWhen: (page) =>
      page
        .getByText(t('governance.dataSubjectRequests.actions.fileRequest'))
        .first(),
  },
  {
    // Settings > Enterprise SSO — the single-sign-on connection form (protocol
    // picker, sign-in fields) plus SCIM provisioning. One connection per org.
    name: 'settings-enterprise-sso',
    section: 'platform',
    route: '/dashboard/:orgId/settings/enterprise-sso',
    // Fill the connection's identity fields so the page shows a configured
    // connection instead of three blank inputs. NEVER saved: persisting an SSO
    // connection would put a live identity provider in front of sign-in and
    // lock the capture rig out of its own workspace.
    prepare: async (page) => {
      // Textbox role, not getByLabel: the settings row wrapping each field is
      // itself aria-labelledby the same label, so a bare label query resolves
      // to the row AND the input (a strict-mode violation).
      await page
        .getByRole('textbox', {
          name: labelStart(t('settings.enterpriseSso.issuerLabel')),
        })
        .fill(DEMO_SSO_EXAMPLE.issuerUrl);
      await page
        .getByRole('textbox', {
          name: labelStart(t('settings.enterpriseSso.clientIdLabel')),
        })
        .fill(DEMO_SSO_EXAMPLE.clientId);
    },
    readyWhen: (page) =>
      page.getByText(t('settings.enterpriseSso.protocolLabel')).first(),
    // The redirect-URL field shows the capture rig's localhost origin.
    sanitize: replaceRigNames,
  },
] as const;
