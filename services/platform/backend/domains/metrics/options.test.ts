import type { Sql } from 'postgres';
import { expect, it, vi } from 'vitest';

import {
  AUTOMATION_SUBJECT_ID,
  CHAT_ASSISTANT_SLUG,
  TTS_SLUG,
} from '../../../lib/shared/constants/usage.ts';

vi.mock('../../lib/org-config.ts', () => ({
  resolveOrgSlug: async () => 'northlight-labs',
}));
vi.mock('../../core/lib/providers/org_providers.ts', () => ({
  resolveProvidersForOrg: () => [{ name: 'openai', displayName: 'OpenAI' }],
}));
vi.mock('../../core/lib/providers/load_system_config.ts', () => ({
  loadHarnesses: () => [{ slug: 'codex', displayName: 'Codex' }],
}));

const { readMetricsOptions } = await import('./options.ts');

/** A database that answers each read by the table it asks. */
function database(answers: Record<string, readonly object[]>): Sql {
  const tag = (strings: TemplateStringsArray) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');
    const table = Object.keys(answers).find((name) => text.includes(name));
    return Promise.resolve(table === undefined ? [] : answers[table]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reads use the tag alone
  return tag as unknown as Sql;
}

it('offers every team and project, and of the rest what the days used [MET-R5]', async () => {
  const options = await readMetricsOptions(
    database({
      'FROM "team" WHERE': [
        { value: 'team-growth', label: 'Growth' },
        { value: 'team-legal', label: 'Legal' },
      ],
      'FROM app.projects': [{ value: 'project-site', label: 'Website' }],
      'array_agg(DISTINCT person_id)': [
        {
          people: ['user-ada', 'key-team', AUTOMATION_SUBJECT_ID],
          sources: ['voice', 'chat'],
          runtimes: ['codex'],
          providers: ['openai', 'long-gone'],
          models: ['gpt-5.5'],
          agents: ['agent-1', CHAT_ASSISTANT_SLUG, TTS_SLUG],
        },
      ],
      'FROM "user" WHERE': [
        { id: 'user-ada', name: 'Ada' },
        { id: 'key-team', name: 'CI pipeline' },
      ],
      'FROM app.api_key_owners': [{ id: 'key-team' }],
      'FROM app.project_agents': [{ id: 'agent-1', name: 'Content editor' }],
    }),
    'org-1',
    { from: '2026-11-01', to: '2026-11-30' },
  );
  expect(options).toEqual({
    // Legal used nothing: that is worth knowing.
    team: [
      { value: 'team-growth', label: 'Growth' },
      { value: 'team-legal', label: 'Legal' },
    ],
    project: [{ value: 'project-site', label: 'Website' }],
    // Neither a key of a team nor an automation is a person.
    person: [{ value: 'user-ada', label: 'Ada' }],
    // In the order every page lists them.
    source: ['chat', 'voice'],
    runtime: [{ value: 'codex', label: 'Codex' }],
    // A provider that is gone keeps its slug.
    provider: [
      { value: 'long-gone', label: 'long-gone' },
      { value: 'openai', label: 'OpenAI' },
    ],
    model: [{ value: 'gpt-5.5', label: 'gpt-5.5' }],
    // Speech is no assistant anybody could pick.
    agent: [
      { value: CHAT_ASSISTANT_SLUG, label: CHAT_ASSISTANT_SLUG },
      { value: 'agent-1', label: 'Content editor' },
    ],
  });
});
