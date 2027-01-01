import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import i18next from 'i18next';
import ICU from 'i18next-icu';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { initReactI18next } from 'react-i18next';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render } from '@/tests/utils/render';

import enMessages from '../../i18n/messages/en.yml';
import { SearchCommand } from './search-command';
import type { SearchResult, SearchSource, SearchSourceState } from './types';

// Assert against the shipped translation values rather than hardcoded English
// copy, so a copy tweak or locale-wiring change can't break these tests for the
// wrong reason (project rule: never compare against an English literal).
const L = enMessages.search;
const TRY_AGAIN = enMessages.common.actions.tryAgain;

// --- a controllable mock source ------------------------------------------
type MockMode =
  | { kind: 'ready'; results: SearchResult[] }
  | { kind: 'loading' }
  | { kind: 'error' };

let respond: (query: string) => MockMode = () => ({
  kind: 'ready',
  results: [],
});

// Stable module-scope source (a hook). Identity never changes, so the order
// of hooks it calls is stable across renders — the SearchSource contract.
// Named with a `use` prefix so the rules-of-hooks lint recognises it.
function useMockSource(query: string): SearchSourceState {
  const [state, setState] = useState<SearchSourceState>({
    results: [],
    status: 'idle',
  });
  useEffect(() => {
    if (!query) {
      setState({ results: [], status: 'idle' });
      return;
    }
    const r = respond(query);
    if (r.kind === 'loading') setState({ results: [], status: 'loading' });
    else if (r.kind === 'error')
      setState({ results: [], status: 'error', error: new Error('boom') });
    else setState({ results: r.results, status: 'ready' });
  }, [query]);
  return state;
}
const mockSource: SearchSource = useMockSource;

// Every letter starts the search over, and with it the selection. A test that
// moves the selection gives its rows to the whole word alone: with rows for its
// first letters as well, a key pressed before the last one counts is lost. And
// like every source it answers after the query, in an effect of its own.
function createScopedSource(
  scope: 'everything' | 'chats',
  results: Record<'everything' | 'chats', SearchResult[]>,
): SearchSource {
  return function useScopedSource(query: string): SearchSourceState {
    const [answered, setAnswered] = useState('');
    useEffect(() => setAnswered(query), [query]);
    return answered === 'query' && query === answered
      ? { results: results[scope], status: 'ready' }
      : { results: [], status: 'idle' };
  };
}

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    id: 'a',
    title: 'Configuration',
    href: '/platform/configuration',
    group: 'platform',
    body: 'config body',
    matchedTerms: ['configuration'],
    queryTerms: ['config'],
    match: { configuration: ['title'] },
    ...overrides,
  };
}

beforeAll(async () => {
  if (!i18next.isInitialized) {
    await i18next
      .use(ICU)
      .use(initReactI18next)
      .init({
        lng: 'en',
        fallbackLng: 'en',
        resources: { en: enMessages },
        interpolation: { escapeValue: false, prefix: '{', suffix: '}' },
        react: { useSuspense: false },
      });
  }
});

beforeEach(() => {
  respond = () => ({ kind: 'ready', results: [] });
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

function renderCommand(
  props: Partial<Parameters<typeof SearchCommand>[0]> = {},
) {
  const onOpenChange = props.onOpenChange ?? vi.fn();
  const onSelect = props.onSelect ?? vi.fn();
  const utils = render(
    <SearchCommand
      open
      onOpenChange={onOpenChange}
      onSelect={onSelect}
      source={mockSource}
      debounceMs={0}
      recentsStorageKey="tale.test.recentSearches.v1"
      {...props}
    />,
  );
  return { ...utils, onOpenChange, onSelect };
}

describe('SearchCommand', () => {
  it('renders the search input from the i18n placeholder', () => {
    renderCommand();
    expect(screen.getByPlaceholderText(L.placeholder)).toBeInTheDocument();
  });

  it('shows the empty state when the query is empty', () => {
    renderCommand();
    expect(screen.getByText(L.empty)).toBeInTheDocument();
  });

  it('shows the "keep typing" hint below minQueryLength', async () => {
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'a');
    expect(screen.getByText(L.keepTyping)).toBeInTheDocument();
  });

  it('renders results once the query reaches minQueryLength', async () => {
    respond = () => ({ kind: 'ready', results: [result({ id: '1' })] });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(screen.getByText('Configuration')).toBeInTheDocument(),
    );
  });

  it('renders the no-results state when the source returns []', async () => {
    respond = () => ({ kind: 'ready', results: [] });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'xyz');
    await waitFor(() =>
      expect(screen.getByText(L.noResultsTitle)).toBeInTheDocument(),
    );
  });

  it('shows the skeleton while loading with no stale results', async () => {
    respond = () => ({ kind: 'loading' });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(screen.getByTestId('search-skeleton')).toBeInTheDocument(),
    );
  });

  it('selects on Enter, closes and reports the result', async () => {
    respond = () => ({
      kind: 'ready',
      results: [result({ id: '1', href: '/foo' })],
    });
    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    const { user } = renderCommand({ onSelect, onOpenChange });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() => screen.getByRole('option'));
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ href: '/foo' }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('navigates rows in DOM (visual) order when groups interleave by score', async () => {
    const rows = [
      result({ id: 'a1', title: 'A1', group: 'alpha', href: '/a/1' }),
      result({ id: 'b1', title: 'B1', group: 'bravo', href: '/b/1' }),
      result({ id: 'a2', title: 'A2', group: 'alpha', href: '/a/2' }),
      result({ id: 'b2', title: 'B2', group: 'bravo', href: '/b/2' }),
    ];
    respond = (query) => ({
      kind: 'ready',
      results: query === 'foo' ? rows : [],
    });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'foo');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(4));
    // Grouping clusters alpha then bravo: A1, A2, B1, B2.
    const titles = screen
      .getAllByRole('option')
      .map((o) => o.querySelector('.min-w-0 > span')?.textContent);
    expect(titles).toEqual(['A1', 'A2', 'B1', 'B2']);

    await user.keyboard('{ArrowDown}'); // → A2 (visual index 1)
    const active = screen
      .getAllByRole('option')
      .findIndex((o) => o.getAttribute('aria-selected') === 'true');
    expect(active).toBe(1);
  });

  it('Enter navigates the visually-selected row, not the score-ordered one', async () => {
    const rows = [
      result({ id: 'a1', title: 'A1', group: 'alpha', href: '/a/1' }),
      result({ id: 'b1', title: 'B1', group: 'bravo', href: '/b/1' }),
      result({ id: 'a2', title: 'A2', group: 'alpha', href: '/a/2' }),
    ];
    respond = (query) => ({
      kind: 'ready',
      results: query === 'foo' ? rows : [],
    });
    const onSelect = vi.fn();
    const { user } = renderCommand({ onSelect });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'foo');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    // Visual order: A1, A2, B1 → ArrowDown twice = B1.
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ href: '/b/1' }),
    );
  });

  it('keeps the selection valid when a scope narrows the result set', async () => {
    const everything = Array.from({ length: 5 }, (_, index) =>
      result({ id: `project-${index}`, title: `Project ${index}` }),
    );
    const chat = result({ id: 'chat-1', title: 'Chat result', group: 'chat' });
    const results = { everything, chats: [chat] };
    const onSelect = vi.fn();
    const { user, rerender } = render(
      <SearchCommand
        open
        onOpenChange={vi.fn()}
        onSelect={onSelect}
        source={createScopedSource('everything', results)}
        debounceMs={0}
      />,
    );
    const input = screen.getByRole('combobox');
    await user.type(input, 'query');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5));

    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(input).toHaveAttribute(
      'aria-activedescendant',
      expect.stringContaining('4'),
    );

    rerender(
      <SearchCommand
        open
        onOpenChange={vi.fn()}
        onSelect={onSelect}
        source={createScopedSource('chats', results)}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));

    const chatOption = screen.getByRole('option');
    expect(input).toHaveAttribute(
      'aria-activedescendant',
      chatOption.getAttribute('id'),
    );
    expect(chatOption).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'chat-1' }),
    );
  });

  it('does not crash on arrow keys with no results', () => {
    renderCommand();
    const input = screen.getByPlaceholderText(L.placeholder);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toBeInTheDocument();
  });

  it('saves a recent search (with href) after selecting a result', async () => {
    respond = () => ({
      kind: 'ready',
      results: [result({ id: '1', title: 'Configuration', href: '/cfg' })],
    });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() => screen.getByRole('option'));
    await user.keyboard('{Enter}');
    const stored = JSON.parse(
      window.localStorage.getItem('tale.test.recentSearches.v1') ?? '[]',
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].query).toBe('config');
    expect(stored[0].href).toBe('/cfg');
  });

  it('applies label overrides over the i18n defaults', () => {
    renderCommand({
      labels: { empty: 'Custom empty copy.', placeholder: 'Find anything' },
    });
    expect(screen.getByText('Custom empty copy.')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Find anything')).toBeInTheDocument();
  });

  it('renders a localized error state when the source fails', async () => {
    respond = () => ({ kind: 'error' });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(L.errorTitle),
    );
    // An error must not masquerade as loading or as an empty result set.
    expect(screen.queryByTestId('search-skeleton')).not.toBeInTheDocument();
    expect(screen.queryByText(L.noResultsTitle)).not.toBeInTheDocument();
  });

  it('fills the query when a recent search is picked', async () => {
    window.localStorage.setItem(
      'tale.test.recentSearches.v1',
      JSON.stringify([{ query: 'previous query', savedAt: 1 }]),
    );
    const { user } = renderCommand();
    await user.click(screen.getByText('previous query'));
    expect(screen.getByPlaceholderText(L.placeholder)).toHaveValue(
      'previous query',
    );
  });

  it('removes a single recent and clears the rest', async () => {
    window.localStorage.setItem(
      'tale.test.recentSearches.v1',
      JSON.stringify([
        { query: 'alpha', savedAt: 2 },
        { query: 'beta', savedAt: 1 },
      ]),
    );
    const { user } = renderCommand();
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();

    await user.click(screen.getAllByLabelText(L.removeRecent)[0]);
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();

    await user.click(screen.getByText(L.clearRecent));
    expect(screen.queryByText('beta')).not.toBeInTheDocument();
    expect(screen.getByText(L.empty)).toBeInTheDocument();
  });

  it('labels the catch-all group when results have no group', async () => {
    respond = () => ({
      kind: 'ready',
      results: [result({ id: '1', group: undefined })],
    });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(screen.getByText(L.resultsGroup)).toBeInTheDocument(),
    );
  });

  it('renders nothing when closed', () => {
    renderCommand({ open: false });
    expect(
      screen.queryByPlaceholderText(L.placeholder),
    ).not.toBeInTheDocument();
  });

  describe('accessibility', () => {
    it('passes axe audit when open on the empty state', async () => {
      const { container } = renderCommand();
      await checkAccessibility(container);
    });

    const groupedResults = () => {
      respond = () => ({
        kind: 'ready',
        results: [
          result({ id: 'a1', title: 'First', group: 'alpha' }),
          result({ id: 'b1', title: 'Second', group: 'beta' }),
          result({ id: 'a2', title: 'Third', group: 'alpha' }),
        ],
      });
    };

    it('owns every result through a group named by its heading', async () => {
      groupedResults();
      const { user } = renderCommand();
      await user.type(screen.getByRole('combobox'), 'grouped');
      await waitFor(() =>
        expect(screen.getAllByRole('option')).toHaveLength(3),
      );

      const listbox = screen.getByRole('listbox');
      const groups = within(listbox).getAllByRole('group');
      expect(groups).toHaveLength(2);
      expect(groups[0]).toHaveAccessibleName('Alpha');
      expect(groups[1]).toHaveAccessibleName('Beta');
      expect(within(groups[0]!).getAllByRole('option')).toHaveLength(2);
      expect(within(groups[1]!).getAllByRole('option')).toHaveLength(1);
      // A list or list item between the listbox and an option breaks the
      // ownership a screen reader counts results by.
      expect(within(listbox).queryByRole('list')).toBeNull();
      expect(within(listbox).queryByRole('listitem')).toBeNull();
      await checkAccessibility(screen.getByRole('dialog'), {
        rules: {
          'aria-required-children': { enabled: true },
          'aria-required-parent': { enabled: true },
        },
      });
    });

    it('keeps the results out of the Tab order', async () => {
      groupedResults();
      const { user } = renderCommand();
      await user.type(screen.getByRole('combobox'), 'grouped');
      await waitFor(() =>
        expect(screen.getAllByRole('option')).toHaveLength(3),
      );
      for (const option of screen.getAllByRole('option')) {
        expect(option).toHaveAttribute('tabindex', '-1');
      }
      expect(screen.getByRole('listbox')).toHaveAttribute('tabindex', '-1');
    });

    it('marks the content as a modal dialog (aria-modal)', () => {
      renderCommand();
      expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    });
  });

  // A result's status label. The palette shows archived work (#2999), so the
  // row has to be able to say a hit is archived.
  it('renders a result badge beside the title', async () => {
    respond = () => ({
      kind: 'ready',
      results: [result({ id: '1', badge: 'Archived' })],
    });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(screen.getByText('Archived')).toBeInTheDocument(),
    );
  });

  it('renders no badge when a result carries none', async () => {
    respond = () => ({ kind: 'ready', results: [result({ id: '1' })] });
    const { user } = renderCommand();
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await waitFor(() =>
      expect(
        screen.getByRole('option', { name: /Configuration/ }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText('Archived')).not.toBeInTheDocument();
  });
});

/**
 * A source whose state the test sets, as a backend read moves from failed
 * to retrying to answered under a query that stays the same.
 */
function createControlledSource(initial: SearchSourceState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (onChange: () => void) => {
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  };
  function useControlledSource(query: string): SearchSourceState {
    const current = useSyncExternalStore(subscribe, () => state);
    return query ? current : { results: [], status: 'idle' };
  }
  return {
    source: useControlledSource as SearchSource,
    set: (next: SearchSourceState) => {
      act(() => {
        state = next;
        for (const listener of listeners) listener();
      });
    },
  };
}

// #4890: a failed search said "No results", so a chat that exists looked
// missing, and nothing offered to ask again.
describe('a search that fails', () => {
  it('offers Try again on the error, outside the listbox, and asks the source again', async () => {
    const retry = vi.fn();
    const { source } = createControlledSource({
      results: [],
      status: 'error',
      error: new Error('boom'),
      retry,
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(L.errorTitle);
    expect(alert).toHaveTextContent(L.errorHint);
    // Never the payload: the alert carries the fixed words only.
    expect(alert).not.toHaveTextContent('boom');
    expect(alert.closest('[role="listbox"]')).toBeNull();
    expect(screen.queryByText(L.noResultsTitle)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: TRY_AGAIN }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('keeps the failure up while the retry runs, its Try again busy and inert', async () => {
    const retry = vi.fn();
    const { source } = createControlledSource({
      results: [],
      status: 'error',
      retry,
      retrying: true,
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');

    const tryAgain = await screen.findByRole('button', { name: TRY_AGAIN });
    expect(tryAgain).toHaveAttribute('aria-busy', 'true');
    expect(tryAgain).toHaveAttribute('aria-disabled', 'true');
    // Busy, not disabled: it keeps the focus of the reader who pressed it.
    expect(tryAgain).not.toBeDisabled();
    await user.click(tryAgain);
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(L.errorTitle);
    expect(screen.queryByTestId('search-skeleton')).not.toBeInTheDocument();
  });

  it('writes the failure afresh when a retry settles still failing', async () => {
    const retry = vi.fn();
    const failed: SearchSourceState = { results: [], status: 'error', retry };
    const { source, set } = createControlledSource(failed);
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    const before = await screen.findByText(L.errorTitle);

    set({ ...failed, retrying: true });
    expect(screen.getByText(L.errorTitle)).toBe(before);
    set(failed);
    // A new node in the alert: read out again, not left silent.
    expect(screen.getByText(L.errorTitle)).not.toBe(before);
  });

  it('hands the focus to the query when the answer replaces a focused Try again', async () => {
    const retry = vi.fn();
    const { source, set } = createControlledSource({
      results: [],
      status: 'error',
      retry,
    });
    const { user } = renderCommand({ source });
    const input = screen.getByPlaceholderText(L.placeholder);
    await user.type(input, 'config');
    await user.click(await screen.findByRole('button', { name: TRY_AGAIN }));

    set({ results: [result({ id: '1' })], status: 'ready' });
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByRole('option')).toBeInTheDocument();
  });

  it('offers no Try again when the source cannot ask again', async () => {
    const { source } = createControlledSource({ results: [], status: 'error' });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await screen.findByRole('alert');
    expect(
      screen.queryByRole('button', { name: TRY_AGAIN }),
    ).not.toBeInTheDocument();
  });

  it('keeps the results that loaded and says the rest could not load', async () => {
    const retry = vi.fn();
    const { source } = createControlledSource({
      results: [result({ id: '1' })],
      status: 'ready',
      partialFailure: true,
      retry,
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');

    await screen.findByRole('option', { name: /Configuration/ });
    const line = screen.getByText(L.partialFailure).closest('[role="status"]');
    expect(line).not.toBeNull();
    // About the results, not one of them.
    expect(line?.closest('[role="listbox"]')).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: TRY_AGAIN }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('says part of the search failed beside "No results"', async () => {
    const { source } = createControlledSource({
      results: [],
      status: 'ready',
      partialFailure: true,
      retry: vi.fn(),
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');

    expect(await screen.findByText(L.noResultsTitle)).toBeInTheDocument();
    expect(screen.getByText(L.partialFailure)).toBeInTheDocument();
  });

  it('shows no partial-failure line when the whole search answered', async () => {
    const { source } = createControlledSource({
      results: [result({ id: '1' })],
      status: 'ready',
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await screen.findByRole('option', { name: /Configuration/ });
    expect(screen.queryByText(L.partialFailure)).not.toBeInTheDocument();
  });

  it('passes axe audit on the error and on the partial failure', async () => {
    const { source, set } = createControlledSource({
      results: [],
      status: 'error',
      retry: vi.fn(),
    });
    const { user } = renderCommand({ source });
    await user.type(screen.getByPlaceholderText(L.placeholder), 'config');
    await screen.findByRole('alert');
    await checkAccessibility(screen.getByRole('dialog'));

    set({
      results: [result({ id: '1' })],
      status: 'ready',
      partialFailure: true,
      retry: vi.fn(),
    });
    const line = (await screen.findByText(L.partialFailure)).closest(
      '[role="status"]',
    );
    if (line === null) throw new Error('the partial-failure line is missing');
    // The line alone: the result rows' own markup is not this audit's.
    await checkAccessibility(line);
  });
});
