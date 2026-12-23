// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useT } from '@/lib/i18n/client';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen } from '@/tests/utils/render';

import {
  OneDriveSettingsStage,
  type SettingsStageCopy,
} from './onedrive-settings-stage';
import type { ImportType } from './types';

// The import-mode choice every drive's import dialog shares (OneDrive, Google
// Drive, a WebDAV server): one-time or kept in sync. Each option is a card
// whose control is a radio button; the card used to be a button of its own, so
// a radio button sat inside a button.

const COPY: SettingsStageCopy = {
  importSettings: 'Import settings',
  settingsDescription: 'Choose how to bring in 2 items.',
  oneTimeImport: 'One-time import',
  oneTimeDescription: 'Import files once and store them in your workspace',
  syncImport: 'Sync import',
  syncDescription: 'Keep files automatically synchronized',
  importing: 'Importing…',
  syncing: 'Syncing…',
  importItems: 'Import 2 items',
  syncItems: 'Sync 2 items',
};

/** What can be pressed, typed in or picked: nothing of it may sit inside
 * another of it. */
const INTERACTIVE =
  'a[href], button, input, select, textarea, summary, [role="button"], [role="radio"], [role="checkbox"], [role="switch"], [role="combobox"], [role="tab"], [role="link"]';

function Stage({
  supportsSync = true,
  onChange = vi.fn(),
}: {
  supportsSync?: boolean;
  onChange?: (type: ImportType) => void;
}) {
  const { t } = useT('documents');
  const { t: tCommon } = useT('common');
  const [importType, setImportType] = useState<ImportType>('one-time');
  const stage = OneDriveSettingsStage({
    selectedItemCount: 2,
    importType,
    isImporting: false,
    supportsSync,
    teams: [],
    isLoadingTeams: false,
    t,
    tCommon,
    copy: COPY,
    onImportTypeChange: (type) => {
      setImportType(type);
      onChange(type);
    },
    onSelectTeam: vi.fn(),
    onBack: vi.fn(),
    onImport: vi.fn(),
  });
  return <>{stage.content}</>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the import settings of a cloud or server import', () => {
  it('draws no control inside another control, and React says nothing of the nesting', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<Stage />);

    const nested = [...container.querySelectorAll(INTERACTIVE)].filter(
      (control) => control.parentElement?.closest(INTERACTIVE) != null,
    );
    expect(nested.map((control) => control.outerHTML)).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it('offers the two modes as the radio buttons of one group, named by their title and described by their sentence', () => {
    render(<Stage />);

    const group = screen.getByRole('radiogroup');
    expect(group).toBeVisible();
    const oneTime = screen.getByRole('radio', { name: COPY.oneTimeImport });
    const sync = screen.getByRole('radio', { name: COPY.syncImport });
    expect(oneTime).toBeChecked();
    expect(sync).not.toBeChecked();
    expect(oneTime).toHaveAccessibleDescription(COPY.oneTimeDescription);
    expect(sync).toHaveAccessibleDescription(COPY.syncDescription);
  });

  it('leaves out the sync mode for a source that cannot sync', () => {
    render(<Stage supportsSync={false} />);

    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(
      screen.queryByRole('radio', { name: COPY.syncImport }),
    ).not.toBeInTheDocument();
  });

  it('chooses a mode from anywhere on its card, the sentence under the title included', async () => {
    const onChange = vi.fn();
    const { user } = render(<Stage onChange={onChange} />);

    await user.click(screen.getByText(COPY.syncDescription));

    expect(onChange).toHaveBeenCalledWith('sync');
    expect(screen.getByRole('radio', { name: COPY.syncImport })).toBeChecked();

    await user.click(screen.getByText(COPY.oneTimeImport));

    expect(onChange).toHaveBeenLastCalledWith('one-time');
    expect(
      screen.getByRole('radio', { name: COPY.oneTimeImport }),
    ).toBeChecked();
  });

  it('is one tab stop, and the arrow keys move the choice between the modes', async () => {
    const onChange = vi.fn();
    const { user } = render(<Stage onChange={onChange} />);

    await user.tab();
    expect(
      screen.getByRole('radio', { name: COPY.oneTimeImport }),
    ).toHaveFocus();

    // Radix selects on the focus an arrow key causes, so the key stays down
    // for a tick.
    await user.keyboard('{ArrowDown>}');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await user.keyboard('{/ArrowDown}');

    expect(screen.getByRole('radio', { name: COPY.syncImport })).toHaveFocus();
    expect(screen.getByRole('radio', { name: COPY.syncImport })).toBeChecked();
    expect(onChange).toHaveBeenLastCalledWith('sync');
  });

  it('passes the accessibility audit, which refuses a control inside a control', async () => {
    const { container } = render(<Stage />);

    await checkAccessibility(container);
  });
});
