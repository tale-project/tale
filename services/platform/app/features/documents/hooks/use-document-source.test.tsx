// @vitest-environment jsdom
import { AppShell } from '@tale/ui/app-shell';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/tests/utils/i18n-all-languages';
import { forgetSavedLocale, saveLocale } from '@/tests/utils/lapsed-session';

import { useDocumentSource } from './use-document-source';

function Providers({ children }: { children: ReactNode }) {
  return (
    <AppShell i18n={i18n} locale={{ mode: 'client' }}>
      {children}
    </AppShell>
  );
}

function sourceOf(sourceProvider?: string, sourceMode?: 'auto' | 'manual') {
  return renderHook(() => useDocumentSource(sourceProvider, sourceMode), {
    wrapper: Providers,
  }).result.current;
}

describe('useDocumentSource', () => {
  // The preview sidebar kept its own map of three providers and printed the
  // slug for every other one (`google_drive`, `agent`); the Source column and
  // the preview now read this one map.
  it.each([
    ['onedrive', 'auto', 'OneDrive (synced)', true],
    ['onedrive', 'manual', 'OneDrive (not synced)', false],
    ['sharepoint', 'manual', 'SharePoint (not synced)', false],
    ['google_drive', 'auto', 'Google Drive (synced)', true],
    ['google_drive', 'manual', 'Google Drive (not synced)', false],
    ['gdrive', 'auto', 'Google Drive (synced)', true],
  ] as const)('names %s (%s) as "%s"', (provider, mode, label, synced) => {
    expect(sourceOf(provider, mode)).toMatchObject({
      label,
      brand: true,
      synced,
    });
  });

  it.each([
    ['upload', 'Upload'],
    ['agent', 'Agent'],
    ['knowledge', 'Knowledge entry'],
    ['api_import', 'API'],
    ['webdav', 'WebDAV'],
    ['confluence', 'Confluence'],
  ] as const)('names %s as "%s" with no sync state', (provider, label) => {
    const source = sourceOf(provider, 'manual');
    expect(source).toMatchObject({ label, brand: false });
    expect(source?.synced).toBeUndefined();
  });

  // A member's own WebDAV server (a Synology NAS): a generic mark, never a
  // vendor's, and the same synced / not synced treatment the drives get.
  it.each([
    ['auto', 'WebDAV server (synced)', true],
    ['manual', 'WebDAV server (not synced)', false],
  ] as const)(
    'names webdav_remote (%s) as "%s" with a generic mark',
    (mode, label, synced) => {
      expect(sourceOf('webdav_remote', mode)).toMatchObject({
        label,
        brand: false,
        synced,
      });
    },
  );

  // `webdav` is what arrives through Tale's own WebDAV server: not a source
  // that can be synced, and not the remote server's label.
  it('keeps the provenance of Tale’s own WebDAV server apart from a remote one', () => {
    const own = sourceOf('webdav', 'auto');
    const remote = sourceOf('webdav_remote', 'auto');
    expect(own).toMatchObject({ label: 'WebDAV', brand: false });
    expect(own?.synced).toBeUndefined();
    expect(remote?.label).not.toBe(own?.label);
    expect(remote?.Icon).not.toBe(own?.Icon);
  });

  // The app shell applies the saved language when it mounts, so each case
  // saves its language first.
  describe.each([
    [
      'de',
      'WebDAV-Server (synchronisiert)',
      'WebDAV-Server (nicht synchronisiert)',
    ],
    ['fr', 'Serveur WebDAV (synchronisé)', 'Serveur WebDAV (non synchronisé)'],
  ] as const)('in %s', (locale, synced, notSynced) => {
    beforeEach(() => saveLocale(locale));
    afterEach(forgetSavedLocale);

    it.each([
      ['auto', synced],
      ['manual', notSynced],
    ] as const)('names a remote server (%s) as "%s"', async (mode, label) => {
      const { result } = renderHook(
        () => useDocumentSource('webdav_remote', mode),
        { wrapper: Providers },
      );
      await waitFor(() => expect(result.current?.label).toBe(label));
    });
  });

  it('keeps a provenance a REST caller named in its own words', () => {
    expect(sourceOf('erp-export')).toMatchObject({
      label: 'erp-export',
      brand: false,
    });
  });

  it('has nothing to say without a provenance', () => {
    expect(sourceOf(undefined)).toBeNull();
    expect(sourceOf('')).toBeNull();
  });
});
