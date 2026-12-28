import { loadLocale } from '@tale/ui/i18n/load-locale';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RUN_FAILURE_CODES } from '@/backend/core/automations/failure';
import {
  reasonFamily,
  STEP_FAILURE_META,
  STEP_FAILURE_REASONS,
  type StepFailureReason,
} from '@/lib/engine/core/record/failure';
import type { StepFailure } from '@/lib/engine/core/record/types';
import { i18n } from '@/tests/utils/i18n-all-languages';

import {
  failureParamsForText,
  type FailureTextContext,
  RUN_FAILURE_DERIVED_PARAMS,
  runFailureText,
  stepFailureText,
} from './run-failure';

/** What each param holds at its raising site, as the engine sets it. */
const SAMPLE: StepFailure['params'] = {
  field: 'input.query',
  expr: 'nodes.fetch.output.customer.email',
  key: 'email',
  base: 'undefined',
  chain: 'nodes.fetch.output.customer',
  source: 'fetch',
  name: 'nodez',
  callee: 'nodes.fetch.output.items.mapp',
  errorName: 'TypeError',
  errorCode: '40001',
  detail: 'ENGINE ENGLISH',
  limitMs: 5000,
  kind: 'object',
  connector: 'github',
  action: 'github.list_issues',
  keyword: 'required',
  property: '/to',
  status: 404,
  model: 'claude-sonnet-5-5',
  providerCode: 'credit_exhausted',
  agentCode: 'turn_crashed',
  harness: 'claude-code',
  attempts: 3,
  automation: 'billing/dunning-reminder',
  version: 4,
  childPath: 'send_reminder',
  max: 8,
  limit: 10_000,
  message: 'the conversation was closed meanwhile',
  host: 'api.example.com',
  method: 'GET',
  why: 'private',
  target: 'https://elsewhere.example.com/orders',
  baseUrl: 'https://api.example.com/v2',
  header: 'Authorization',
  contentType: 'text/html',
  perMinute: 120,
  atOnce: 10,
  assignee: 'nobody@example.com',
  projectId: 'prj_relaunch',
  recipient: 'noah@example.com',
  member: 'usr_ada',
};

/** The run-level code each reason's failure carries. */
function codeOf(reason: StepFailureReason): string {
  if (reason === 'LLM_PROVIDER') return 'credit_exhausted';
  if (reason === 'AGENT_FAILED') return 'turn_crashed';
  return reasonFamily(reason);
}

/** A failure of `reason` with every param it may carry, or only the ones it
 * always carries. */
function failureOf(reason: StepFailureReason, full: boolean): StepFailure {
  const meta = STEP_FAILURE_META[reason];
  const names = [
    ...meta.params,
    ...(meta.technical ?? []),
    ...(full ? (meta.optional ?? []) : []),
  ];
  return {
    code: codeOf(reason),
    reason,
    params: Object.fromEntries(names.map((name) => [name, SAMPLE[name]])),
    message: 'ENGINE ENGLISH',
  };
}

const LOCALES = ['en', 'de', 'fr', 'de-CH'] as const;

function context(locale: string): FailureTextContext {
  return { locale, t: i18n.getFixedT(locale, 'automationRuns') };
}

interface IcuFormat {
  options: { parseErrorHandler: (error: unknown) => unknown };
}

function icuFormat(): IcuFormat {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- i18next-icu registers itself as the instance's i18nFormat service
  return (i18n.services as unknown as { i18nFormat: IcuFormat }).i18nFormat;
}

// The ICU formatter answers a message it cannot format with the raw message;
// here it throws, so a missing value or a malformed translation fails.
let restore: ((error: unknown) => unknown) | undefined;
beforeAll(async () => {
  await loadLocale(i18n, 'de-CH');
  restore = icuFormat().options.parseErrorHandler;
  icuFormat().options.parseErrorHandler = (error) => {
    throw error;
  };
});
afterAll(() => {
  if (restore !== undefined) icuFormat().options.parseErrorHandler = restore;
});

function expectWords(parts: readonly string[], where: string): void {
  for (const part of parts) {
    expect(part.trim(), where).not.toBe('');
    // A key that did not resolve, or an argument left in the text.
    expect(part, where).not.toMatch(/codes\.|runFailure\.|\{[a-zA-Z]+\}/);
    expect(part, where).not.toContain('NaN');
    // The engine's English stays in the technical details.
    expect(part, where).not.toContain('ENGINE ENGLISH');
    expect(part, where).not.toMatch(/\bnone\b/);
  }
}

describe('stepFailureText — every reason in every language', () => {
  for (const locale of LOCALES) {
    it(`${locale}: renders title, explanation, cause and fix`, () => {
      for (const reason of STEP_FAILURE_REASONS) {
        for (const full of [true, false]) {
          const text = stepFailureText(
            failureOf(reason, full),
            context(locale),
          );
          const where = `${reason} (${full ? 'every param' : 'required only'})`;
          expect(text.known, where).toBe(true);
          expectWords(
            [text.title, text.explanation, text.cause, text.fix],
            where,
          );
        }
      }
    });
  }

  it('names things the way the canvas does, in the language’s quotes', () => {
    const en = context('en');
    const missing = stepFailureText(failureOf('EXPR_READ_MISSING', true), en);
    expect(missing.cause).toBe(
      'nodes.fetch.output.customer.email reads "email" of nodes.fetch.output.customer, which is missing. That value comes from what "Fetch" returned.',
    );
    expect(missing.fix).toContain('nodes.fetch.output.customer?.email');
    const de = stepFailureText(
      failureOf('CONNECTOR_AUTH', true),
      Object.assign(context('de'), {
        connectorLabel: (name: string) =>
          name === 'github' ? 'GitHub' : undefined,
        actionLabel: () => 'Issues auflisten',
      }),
    );
    expect(de.cause).toBe('GitHub antwortete auf „Issues auflisten“ mit 404.');
  });

  it('names the error that was thrown with the article its name takes', () => {
    const threw = (
      reason: 'CODE_FAILED' | 'EXPR_FAILED',
      errorName: string,
      locale: string,
    ) => {
      const failure = failureOf(reason, false);
      return stepFailureText(
        { ...failure, params: { ...failure.params, errorName } },
        context(locale),
      ).cause;
    };
    expect(threw('CODE_FAILED', 'Error', 'en')).toBe(
      'The code threw an error.',
    );
    expect(threw('CODE_FAILED', 'EvalError', 'en')).toBe(
      'The code threw an EvalError.',
    );
    expect(threw('CODE_FAILED', 'TypeError', 'en')).toBe(
      'The code threw a TypeError.',
    );
    expect(threw('EXPR_FAILED', 'Error', 'en')).toBe(
      'nodes.fetch.output.customer.email threw an error.',
    );
    expect(threw('CODE_FAILED', 'Error', 'de')).toBe(
      'Der Code hat einen Fehler ausgelöst.',
    );
    expect(threw('CODE_FAILED', 'Error', 'fr')).toBe(
      'Le code a levé une erreur.',
    );
  });

  it('leads with the run-level code of a provider’s or an agent’s failure', () => {
    const provider = stepFailureText(
      failureOf('LLM_PROVIDER', true),
      context('en'),
    );
    expect(provider.title).toBe("The provider's credit is used up");
    expect(provider.cause).toBe('It happened calling claude-sonnet-5-5.');
    const agent = stepFailureText(failureOf('AGENT_FAILED', true), {
      ...context('en'),
      harnessLabel: () => 'Claude Code',
    });
    expect(agent.title).toBe('The agent stopped unexpectedly');
    expect(agent.cause).toBe('Claude Code stopped after 3 attempts.');
  });

  it('explains a simulated failure without saying the step did not run', () => {
    // The step's skip rules ran and its input was resolved: only its call
    // was replaced.
    const failure = failureOf('SIMULATED_FAILURE', true);
    expect(stepFailureText(failure, context('en')).explanation).toBe(
      'The test made this step fail on purpose, to check what happens next.',
    );
    expect(stepFailureText(failure, context('de')).explanation).toBe(
      'Der Test hat diesen Schritt absichtlich fehlschlagen lassen, um zu prüfen, was danach passiert.',
    );
    expect(stepFailureText(failure, context('fr')).explanation).toBe(
      'Le test a fait échouer cette étape exprès, pour vérifier ce qui se passe ensuite.',
    );
  });

  it('reads a reason this build does not know as the run’s code', () => {
    const text = stepFailureText(
      {
        code: 'connector_error',
        reason: 'CONNECTOR_FROM_THE_FUTURE',
        params: {},
        message: 'ENGINE ENGLISH',
      },
      context('fr'),
    );
    expect(text.known).toBe(false);
    expect(text.title).toBe('Un appel de service a échoué');
    expect(text.cause).toBe('');
  });
});

describe('the folder-projects failures that say why', () => {
  const causeOf = (
    reason: StepFailureReason,
    params: StepFailure['params'],
    locale: string,
  ) =>
    stepFailureText(
      { code: codeOf(reason), reason, params, message: 'ENGINE ENGLISH' },
      context(locale),
    ).cause;

  it('words a listing without usable ids by what is wrong with it, in every language [CONN-R36]', () => {
    const causes = (locale: string) =>
      ['unsupported', 'missing', 'duplicate'].map((why) =>
        causeOf('FOLDER_PROJECTS_NO_FOLDER_IDS', { why }, locale),
      );
    for (const locale of LOCALES) {
      const [unsupported, missing, duplicate] = causes(locale);
      // Three different sentences, none a raw key or an argument left over.
      expect(new Set([unsupported, missing, duplicate]).size, locale).toBe(3);
      for (const cause of [unsupported, missing, duplicate]) {
        expect(cause, locale).not.toMatch(/codes\.|\{[a-zA-Z]+\}/);
      }
    }
    expect(causes('en')).toEqual([
      'This server tells folders apart by their path alone.',
      'The server gave some of the folders an id and others none.',
      'The server gave two of the folders the same id.',
    ]);
    expect(causes('de')[2]).toBe(
      'Der Server hat zwei Ordnern dieselbe ID gegeben.',
    );
    expect(causes('fr')[1]).toBe(
      'Le serveur a donné un identifiant à certains dossiers et pas à d’autres.',
    );
  });

  it('says a connection nobody vouched for as the rule and names the member, in every language [CONN-R46]', () => {
    for (const locale of LOCALES) {
      const cause = causeOf(
        'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
        { member: 'usr_mia' },
        locale,
      );
      expect(cause, locale).toContain('usr_mia');
      expect(cause, locale).not.toMatch(/codes\.|\{[a-zA-Z]+\}/);
    }
    expect(
      causeOf(
        'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
        { member: 'usr_mia' },
        'en',
      ),
    ).toBe(
      "The own connection of usr_mia can't be used here: neither usr_mia nor an owner or admin set this automation up.",
    );
  });

  describe('a connection nobody vouched for says which of its two causes it is [CONN-R46]', () => {
    const textOf = (params: StepFailure['params'], locale: string) =>
      stepFailureText(
        {
          code: codeOf('FOLDER_PROJECTS_CONNECTION_NOT_THEIRS'),
          reason: 'FOLDER_PROJECTS_CONNECTION_NOT_THEIRS',
          params,
          message: 'ENGINE ENGLISH',
        },
        context(locale),
      );

    it('says a run someone else started as that, and lets the member, an admin or the schedule start it [CONN-R46]', () => {
      const en = textOf({ member: 'Mia Meier', why: 'started' }, 'en');
      expect(en.cause).toBe(
        "The own connection of Mia Meier can't be used here: this run was started by someone who is neither Mia Meier nor an owner or admin.",
      );
      expect(en.fix).toBe(
        'Ask Mia Meier, or an owner or admin, to start the run, or let the schedule run it.',
      );
      // Saving a new version would not help the one who starts it again.
      expect(en.fix).not.toMatch(/save|deploy|version|template/i);
    });

    it('says what it reads was saved by someone else as that, and has the member or an admin save it again [CONN-R46]', () => {
      const en = textOf({ member: 'Mia Meier', why: 'saved' }, 'en');
      expect(en.cause).toBe(
        "The own connection of Mia Meier can't be used here: neither Mia Meier nor an owner or admin set this automation up.",
      );
      expect(en.fix).toBe(
        'Ask Mia Meier, or an owner or admin, to save and deploy a new version of the automation and then save its trigger, or to create it again from the template, then run again.',
      );
    });

    it('reads a run recorded before the cause was told as what it reads being saved by someone else [CONN-R46]', () => {
      const old = textOf({ member: 'Mia Meier' }, 'en');
      const saved = textOf({ member: 'Mia Meier', why: 'saved' }, 'en');
      expect(old.cause).toBe(saved.cause);
      expect(old.fix).toBe(saved.fix);
    });

    it('says both causes, with the member by name, in every language [CONN-R46]', () => {
      for (const locale of LOCALES) {
        const started = textOf({ member: 'Mia Meier', why: 'started' }, locale);
        const saved = textOf({ member: 'Mia Meier', why: 'saved' }, locale);
        expectWords(
          [started.cause, started.fix, saved.cause, saved.fix],
          locale,
        );
        expect(started.cause, locale).toContain('Mia Meier');
        expect(started.fix, locale).toContain('Mia Meier');
        expect(saved.fix, locale).toContain('Mia Meier');
        // Two different causes read differently, and so do their remedies.
        expect(started.cause, locale).not.toBe(saved.cause);
        expect(started.fix, locale).not.toBe(saved.fix);
      }
      expect(textOf({ member: 'Mia Meier', why: 'started' }, 'de').fix).toBe(
        'Bitte Mia Meier oder einen Inhaber oder Admin, den Lauf zu starten, oder lass ihn vom Zeitplan ausführen.',
      );
      expect(textOf({ member: 'Mia Meier', why: 'started' }, 'fr').fix).toBe(
        'Demande à Mia Meier, ou à un propriétaire ou un admin, de lancer l’exécution, ou laisse la planification l’exécuter.',
      );
    });
  });

  it('says a base folder another sync holds in every language, with the sync’s own sentence in the technical details [CONN-R47]', () => {
    for (const locale of LOCALES) {
      const text = stepFailureText(
        {
          code: codeOf('FOLDER_PROJECTS_BASE_FOLDER_SYNCED'),
          reason: 'FOLDER_PROJECTS_BASE_FOLDER_SYNCED',
          params: { detail: 'That folder of the server is already synced.' },
          message: 'ENGINE ENGLISH',
        },
        context(locale),
      );
      expect(text.title, locale).not.toBe('');
      expect(text.cause, locale).not.toMatch(/codes\.|\{[a-zA-Z]+\}/);
      expect(text.fix, locale).not.toMatch(/codes\.|\{[a-zA-Z]+\}/);
    }
  });

  it('words a member who cannot sync by what they lack, naming them, in every language [CONN-R45]', () => {
    for (const locale of LOCALES) {
      const teams = causeOf(
        'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
        { member: 'usr_lena', why: 'teams' },
        locale,
      );
      const role = causeOf(
        'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
        { member: 'usr_lena', why: 'role' },
        locale,
      );
      expect(teams, locale).toContain('usr_lena');
      expect(role, locale).toContain('usr_lena');
      expect(teams, locale).not.toBe(role);
      for (const cause of [teams, role]) {
        expect(cause, locale).not.toMatch(/codes\.|\{[a-zA-Z]+\}/);
      }
    }
    expect(
      causeOf(
        'FOLDER_PROJECTS_MEMBER_CANNOT_SYNC',
        { member: 'usr_lena', why: 'teams' },
        'en',
      ),
    ).toBe(
      "usr_lena doesn't belong to any of the teams the new projects are open to.",
    );
  });
});

describe('failureParamsForText', () => {
  it('gives each reason exactly its own params and the derived ones', () => {
    for (const reason of STEP_FAILURE_REASONS) {
      const meta = STEP_FAILURE_META[reason];
      const technical = new Set(meta.technical ?? []);
      const own = [...meta.params, ...(meta.optional ?? [])].filter(
        (name) => !technical.has(name),
      );
      const values = failureParamsForText(
        failureOf(reason, true),
        context('en'),
      );
      expect(Object.keys(values).sort(), reason).toEqual(
        [...new Set([...own, ...RUN_FAILURE_DERIVED_PARAMS[reason]])].sort(),
      );
    }
  });

  it('words a limit, a property and a read that cannot fail', () => {
    const values = (reason: StepFailureReason, params: StepFailure['params']) =>
      failureParamsForText(
        { code: 'node_error', reason, params, message: '' },
        context('en'),
      );
    expect(values('CODE_TIMEOUT', { limitMs: 1500 }).limit).toBe('1.5 seconds');
    expect(
      values('CONNECTOR_INPUT_REFUSED', {
        connector: 'gmail',
        action: 'gmail.send',
        property: '/to/0',
      }).propertyLabel,
    ).toBe('"to.0"');
    expect(
      values('EXPR_READ_MISSING', {
        expr: 'x',
        key: 'first name',
        base: 'null',
        chain: 'input.person',
      }).suggestion,
    ).toBe('input.person?.["first name"]');
  });
});

describe('runFailureText', () => {
  for (const locale of LOCALES) {
    it(`${locale}: says every run code, and something for no code`, () => {
      for (const code of [...RUN_FAILURE_CODES, null, 'from_the_future']) {
        const text = runFailureText(code, context(locale));
        expect(text.known, String(code)).toBe(
          code !== null && code !== 'from_the_future',
        );
        expectWords([text.title, text.explanation, text.fix], String(code));
      }
    });
  }
});
