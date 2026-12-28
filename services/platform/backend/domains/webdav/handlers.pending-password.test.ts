// @vitest-environment node

import type { Sql } from 'postgres';
import { expect, it } from 'vitest';

import { webdavHandlers } from './handlers.ts';

/**
 * An app password made since an admin set the person's password is no
 * candidate until they have replaced it (USER-R11). The database decides, so
 * the statement is what this pins.
 */
it('leaves out app passwords made with a pending admin-set password [USER-R11]', async () => {
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray) => {
    statements.push(strings.join('?').replace(/\s+/g, ' '));
    return Promise.resolve([]);
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  const handlers = webdavHandlers(sql as unknown as Sql);
  await handlers['webdav/app_password_queries:findCandidatesByPrefix']?.({
    organizationId: 'org-1',
    prefix: 'abcd',
  });
  expect(statements).toHaveLength(1);
  expect(statements[0]).toMatch(
    /NOT EXISTS \( SELECT 1 FROM app\.user_password_metadata m WHERE m\.user_id = p\.user_id AND m\.force_change_on_next_login AND p\.created_at_ms >= m\.password_changed_at \)/,
  );
});
