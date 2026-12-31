import { expect, type Locator, type Page } from '@playwright/test';

import { TIMEOUT } from './env';
import { t } from './i18n';

/**
 * The page's Save button. The Save/Discard cluster can stand in two places, the
 * header of a wide window and the dock of a narrow one: this is the visible one.
 */
export function visibleSaveButton(page: Page): Locator {
  return page
    .getByRole('button', { name: t('common.actions.save'), exact: true })
    .filter({ visible: true });
}

/**
 * Save the page's form and wait until the server has stored it.
 *
 * Save is disabled while the request is in flight as well as when the form is
 * clean, so a disabled button does not say that anything was stored: a reload
 * right after it cuts the request off, and a working form looks as though it
 * had lost the value. The server's answer says it.
 */
export async function saveChanges(page: Page, pathname: string): Promise<void> {
  const save = visibleSaveButton(page);
  await expect(save).toBeEnabled({ timeout: TIMEOUT.VISIBLE });
  const answer = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === pathname,
  );
  await save.click();
  expect((await answer).ok()).toBe(true);
  await expect(save).toBeDisabled({ timeout: TIMEOUT.PERSIST });
}

/**
 * Confirm in `dialog` with its `button` and wait until the dialog has closed,
 * which it does when the server has answered.
 *
 * While a dialog is open, the page behind it is hidden from `getByRole`. A row
 * looks gone there the moment the button is clicked, before anything has been
 * deleted, and a test that ends on that closes the page over its own request.
 * What it meant to delete is still there for the next test.
 */
export async function confirmInDialog(
  dialog: Locator,
  button: string,
): Promise<void> {
  await dialog.getByRole('button', { name: button, exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: TIMEOUT.PERSIST });
}

/**
 * Save→reload→assert helper. The old depth specs reloaded and immediately
 * asserted a field, which raced the post-reload skeleton (false pass) or the
 * backend commit (false fail), and they keyed success off the transient success
 * toast. The discipline now: reload, wait for a STABLE anchor to settle, then
 * assert the persisted FIELD value (Playwright's web-first `toHaveValue` /
 * `toBeChecked` retry, so no toast dependence). Restores must be unconditional
 * (always write the original value back) so re-runs are idempotent.
 */
export async function reloadAndSettle(
  page: Page,
  anchor: Locator,
): Promise<void> {
  await page.reload();
  await expect(anchor).toBeVisible({ timeout: TIMEOUT.NAV });
}

/**
 * Match a form control by the START of its label.
 *
 * The shared `Input` folds its required marker into the control's accessible
 * name, so a required "Name" field is announced as `Namerequired`. That breaks
 * both obvious locators: `getByLabel('Name', { exact: true })` never matches,
 * and a loose `getByLabel('Name')` is ambiguous the moment the same form also
 * has a "Display name". Anchoring the label is the only form that survives both.
 *
 * Pass the label through `t()` — never a hardcoded English literal.
 */
export function labelStart(label: string): RegExp {
  const escaped = label.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(`^${escaped}`);
}
