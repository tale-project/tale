// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type { FilterConfig } from '@tale/ui/data-table/data-table-filters';
import { useListPage } from '@tale/ui/use-list-page';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/tests/utils/i18n-all-languages';
import { render } from '@/tests/utils/render';

vi.mock('@tale/ui/use-list-page', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@tale/ui/use-list-page')>();
  return { ...actual, useListPage: vi.fn(actual.useListPage) };
});

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: 'test-org-id' }),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
  useLocation: () => ({ pathname: '/dashboard/test-org/documents' }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ prefetchQuery: vi.fn() }),
}));
vi.mock('@/app/hooks/use-ability', () => ({
  useAbility: () => ({ can: () => true }),
}));
vi.mock('@tale/ui/use-debounce', () => ({
  useDebounce: (value: string) => value,
}));
vi.mock('@/app/features/settings/teams/hooks/queries', () => ({
  useTeams: () => ({ teams: [], isLoading: false }),
  useTeamNames: () => ({
    teams: [],
    nameOf: () => undefined,
    isLoading: false,
  }),
}));
vi.mock('../hooks/queries', () => ({
  useApproxDocumentCount: () => ({ data: 0 }),
  useFolder: () => ({ data: null }),
  useFolders: () => ({ data: [] }),
  useListDocumentsPaginated: () => ({
    results: [],
    status: 'Exhausted',
    loadMore: vi.fn(),
    isLoading: false,
    error: null,
    retry: vi.fn(),
    isRetrying: false,
    unavailable: false,
    errorCount: 0,
  }),
}));
vi.mock('../hooks/use-documents-table-config', () => ({
  useDocumentsTableConfig: () => ({
    columns: [],
    pageSize: 20,
    searchPlaceholder: 'Search documents',
  }),
}));
vi.mock('./documents-action-menu', () => ({ DocumentsActionMenu: () => null }));
vi.mock('./document-preview-dialog', () => ({
  DocumentPreviewDialog: () => null,
}));
vi.mock('./breadcrumb-navigation', () => ({
  BreadcrumbNavigation: () => null,
}));

import { DocumentsTable } from './documents-table';

/** The Source filter the table hands its list page. */
function sourceFilter(): FilterConfig {
  const call = vi.mocked(useListPage).mock.calls.at(-1)?.[0];
  const configs =
    call?.filters !== undefined && 'configs' in call.filters
      ? call.filters.configs
      : [];
  const source = configs.find((config) => config.key === 'source');
  if (source === undefined) throw new Error('no Source filter');
  return source;
}

beforeEach(() => {
  vi.mocked(useListPage).mockClear();
});

// The Source filter matches a row's `sourceProvider` as the listing names it
// (`filter-documents.ts`): the value of each option is that provider.
describe('the Source filter of the documents table', () => {
  it('lists the WebDAV server beside the sources it already listed', () => {
    render(<DocumentsTable organizationId="org-1" />);

    const options = sourceFilter().options;
    expect(options.map((option) => option.value)).toEqual([
      'upload',
      'onedrive',
      'sharepoint',
      'webdav_remote',
    ]);
    expect(options.at(-1)?.label).toBe('WebDAV server');
  });

  // Not `webdav`: that is what arrives through Tale's own WebDAV server.
  it('filters on the provider a sync stamps, never on Tale’s own WebDAV door', () => {
    render(<DocumentsTable organizationId="org-1" />);

    expect(sourceFilter().options.map((option) => option.value)).not.toContain(
      'webdav',
    );
  });

  it.each([
    ['de', 'WebDAV-Server'],
    ['fr', 'Serveur WebDAV'],
  ] as const)('words the option in %s', (locale, label) => {
    expect(
      i18n.t('filter.source.webdavRemote', { ns: 'documents', lng: locale }),
    ).toBe(label);
  });
});
