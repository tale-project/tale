// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { checkAccessibility } from '@/tests/utils/a11y';
import { render, screen, within } from '@/tests/utils/render';

import { AutomationDetailShell } from './automation-detail-shell';

/**
 * The shell is the automation twin of the project detail layout: breadcrumb
 * row, then a tab strip — Editor, General, Runs, Versions — whose trailing
 * slot the open tab fills. These tests pin the strip's shape and where its tabs lead on
 * both route families, and the not-found state that keeps the trail.
 */

const fixtures = vi.hoisted(() => ({
  automation: { name: 'billing/dunning', deployedVersion: 2 } as unknown,
  isPending: false,
  error: undefined as unknown,
  dirtyKeys: undefined as ReadonlySet<string> | undefined,
  pathname: '/dashboard/org-1/automations/sync-emails',
}));

// The shell reads the location to know which tab is open. No router is
// mounted here.
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({
    pathname: fixtures.pathname,
    search: {},
    state: {},
  }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock('../hooks/queries', () => ({
  useAutomationVersions: () => ({ data: [], isPending: false }),
  useAutomation: () => ({
    data: fixtures.automation,
    isPending: fixtures.isPending,
    isError: fixtures.error !== undefined,
    error: fixtures.error,
  }),
}));

// The trail has its own tests; here it only needs to be the page heading.
vi.mock('./automation-breadcrumbs', () => ({
  AutomationBreadcrumbs: ({ projectId }: { projectId?: string }) => (
    <h1>{projectId === undefined ? 'Automations / Dunning' : 'Project run'}</h1>
  ),
}));

vi.mock('@tale/ui/page-layout', () => ({
  PageLayout: ({
    header,
    children,
  }: {
    header?: ReactNode;
    children: ReactNode;
  }) => (
    <div>
      {header}
      {children}
    </div>
  ),
}));

vi.mock('@tale/ui/adaptive-header', () => ({
  AdaptiveHeaderRoot: ({
    children,
    showBorder,
  }: {
    children: ReactNode;
    showBorder?: boolean;
  }) => (
    <div data-testid="title-row" data-border={showBorder ? 'own' : 'none'}>
      {children}
    </div>
  ),
  AdaptiveHeaderTabActionsSlot: () => <div data-testid="tab-actions-slot" />,
}));

vi.mock('@tale/ui/editor', () => ({
  ActiveEditorProvider: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
  useActiveEditor: () =>
    fixtures.dirtyKeys === undefined ? null : { dirtyKeys: fixtures.dirtyKeys },
}));

// Render the strip as plain links so the test reads what a user would see,
// keeping the trailing children (the actions slot) where the strip puts them.
vi.mock('@/app/components/navigation/tab-navigation', () => ({
  TabNavigation: ({
    items,
    ariaLabel,
    children,
    trailing,
    dirtyKeys,
  }: {
    items: Array<{
      label: string;
      href: string;
      matchMode?: string;
      dirtyKeys?: readonly string[];
      disabled?: boolean;
    }>;
    ariaLabel?: string;
    children?: ReactNode;
    trailing?: ReactNode;
    dirtyKeys?: ReadonlySet<string>;
  }) => (
    <nav aria-label={ariaLabel}>
      {items.map((item) => (
        <a
          key={item.href}
          href={item.href}
          data-match={item.matchMode}
          data-disabled={item.disabled ? 'true' : 'false'}
          data-dirty={
            item.dirtyKeys?.some((key) => dirtyKeys?.has(key))
              ? 'true'
              : 'false'
          }
        >
          {item.label}
        </a>
      ))}
      {children}
      {trailing}
    </nav>
  ),
}));

function renderShell(props: { projectId?: string } = {}) {
  return render(
    <AutomationDetailShell
      organizationId="org-1"
      automationSlug="billing/dunning"
      {...props}
    >
      <div data-testid="outlet">tab page</div>
    </AutomationDetailShell>,
  );
}

beforeEach(() => {
  fixtures.automation = { name: 'billing/dunning', deployedVersion: 2 };
  fixtures.isPending = false;
  fixtures.error = undefined;
  fixtures.dirtyKeys = undefined;
  fixtures.pathname = '/dashboard/org-1/automations/sync-emails';
});

describe('AutomationDetailShell', () => {
  it('carries the Editor, General and Runs tabs on the org route', () => {
    renderShell();
    const strip = screen.getByRole('navigation', {
      name: 'Automations navigation',
    });
    // General sits right of Editor: the workbench first, then the
    // automation's own settings.
    expect(
      within(strip)
        .getAllByRole('link')
        .map((tab) => tab.textContent),
    ).toEqual(['Editor', 'General', 'Runs', 'Versions']);
    expect(screen.getByRole('link', { name: 'Editor' })).toHaveAttribute(
      'href',
      '/dashboard/org-1/automations/billing__dunning/editor',
    );
    expect(screen.getByRole('link', { name: 'General' })).toHaveAttribute(
      'href',
      '/dashboard/org-1/automations/billing__dunning/general',
    );
    expect(screen.getByRole('link', { name: 'Runs' })).toHaveAttribute(
      'href',
      '/dashboard/org-1/automations/billing__dunning/runs',
    );
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveAttribute(
      'href',
      '/dashboard/org-1/automations/billing__dunning/versions',
    );
    // A run's own page is a sub-view of Runs, and so is a version's compare
    // page of Versions; the other tabs match exactly.
    for (const name of ['Runs', 'Versions']) {
      expect(screen.getByRole('link', { name })).toHaveAttribute(
        'data-match',
        'startsWith',
      );
    }
    expect(screen.getByRole('link', { name: 'Editor' })).toHaveAttribute(
      'data-match',
      'exact',
    );
    expect(strip).toContainElement(screen.getByTestId('tab-actions-slot'));
    expect(screen.getByTestId('outlet')).toBeVisible();
  });

  it('keeps every tab inside the project shell on the project route', () => {
    renderShell({ projectId: 'proj-1' });
    for (const [label, tab] of [
      ['Editor', 'editor'],
      ['General', 'general'],
      ['Runs', 'runs'],
      ['Versions', 'versions'],
    ] as const) {
      expect(screen.getByRole('link', { name: label })).toHaveAttribute(
        'href',
        `/dashboard/org-1/projects/proj-1/automations/billing__dunning/${tab}`,
      );
    }
  });

  it('leaves the divider to the tab strip under the title row', () => {
    renderShell();
    expect(screen.getByTestId('title-row')).toHaveAttribute(
      'data-border',
      'none',
    );
  });

  it("lights the Editor tab's unsaved dot from the active editor", () => {
    fixtures.dirtyKeys = new Set(['document']);
    renderShell();
    expect(screen.getByRole('link', { name: 'Editor' })).toHaveAttribute(
      'data-dirty',
      'true',
    );
    expect(screen.getByRole('link', { name: 'General' })).toHaveAttribute(
      'data-dirty',
      'false',
    );
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveAttribute(
      'data-dirty',
      'false',
    );
  });

  it('keeps the version picker on every tab but Versions, which is the history', () => {
    fixtures.pathname = '/dashboard/org-1/automations/billing__dunning/runs';
    const { unmount } = renderShell();
    expect(screen.getByRole('button', { name: 'Version' })).toBeVisible();
    unmount();
    fixtures.pathname =
      '/dashboard/org-1/automations/billing__dunning/versions';
    renderShell();
    expect(screen.queryByRole('button', { name: 'Version' })).toBeNull();
  });

  it("lights the General tab's dot for an unsaved trigger or project set", () => {
    for (const key of ['trigger', 'projects']) {
      fixtures.dirtyKeys = new Set([key]);
      const { unmount } = renderShell();
      expect(screen.getByRole('link', { name: 'General' })).toHaveAttribute(
        'data-dirty',
        'true',
      );
      expect(screen.getByRole('link', { name: 'Editor' })).toHaveAttribute(
        'data-dirty',
        'false',
      );
      unmount();
    }
  });

  it('shows not-found under the trail, with the divider and no tabs', () => {
    fixtures.automation = null;
    renderShell();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Automation not found' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { level: 1 })).toBeVisible();
    expect(screen.getByTestId('title-row')).toHaveAttribute(
      'data-border',
      'own',
    );
    expect(
      screen.queryByRole('navigation', { name: 'Automations navigation' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('outlet')).not.toBeInTheDocument();
  });

  it("shows not-found for the backend's 404 too, not a loading state forever", () => {
    // The route answers 404 for an unknown slug; the fetch layer surfaces it
    // as a structured refusal, never as null data.
    fixtures.automation = undefined;
    fixtures.error = { data: { code: 'automation not found' } };
    renderShell();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Automation not found' }),
    ).toBeVisible();
    expect(
      screen.queryByRole('navigation', { name: 'Automations navigation' }),
    ).not.toBeInTheDocument();
  });

  it.each([undefined, 'proj-1'])(
    'leaves a run page to answer for its run when the automation is not found (project %s) [AUTO-R27]',
    (projectId) => {
      const scope = projectId === undefined ? '' : `/projects/${projectId}`;
      const root = `/dashboard/org-1${scope}/automations/billing__dunning`;
      fixtures.automation = undefined;
      fixtures.error = { data: { code: 'automation not found' } };
      for (const page of ['runs/run-1', 'runs/compare']) {
        fixtures.pathname = `${root}/${page}`;
        const { unmount } = renderShell({ projectId });
        expect(screen.getByTestId('outlet')).toBeVisible();
        expect(
          screen.queryByRole('heading', { name: 'Automation not found' }),
        ).not.toBeInTheDocument();
        // Nothing of the automation itself is offered.
        expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
        unmount();
      }
      for (const page of ['editor', 'general', 'runs', 'versions']) {
        fixtures.pathname = `${root}/${page}`;
        const { unmount } = renderShell({ projectId });
        expect(
          screen.getByRole('heading', { name: 'Automation not found' }),
        ).toBeVisible();
        expect(screen.queryByTestId('outlet')).not.toBeInTheDocument();
        unmount();
      }
    },
  );

  it('passes an axe audit', async () => {
    const { container } = renderShell();
    await checkAccessibility(container);
  });
});

/**
 * A deleted automation keeps its runs until retention removes them, but the
 * shell read the 404 as "not found" and a run link opened a blank page
 * (2026-09-26 evaluation, D-14). The read now says AUTOMATION_DELETED with
 * the date; the Runs pages render under a banner, the other tabs disable.
 */
describe('AutomationDetailShell — a deleted automation', () => {
  beforeEach(() => {
    fixtures.automation = undefined;
    fixtures.error = {
      data: { code: 'AUTOMATION_DELETED', deletedAt: 1789363170729 },
    };
  });

  it('renders the run page under a deletion banner with Editor disabled', () => {
    fixtures.pathname =
      '/dashboard/org-1/automations/billing__dunning/runs/run-1';
    renderShell();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /This automation was deleted on .*\. Its run history stays until retention removes it\./,
    );
    expect(screen.getByTestId('outlet')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Editor' })).toHaveAttribute(
      'data-disabled',
      'true',
    );
    // The versions went with the automation, like its document.
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveAttribute(
      'data-disabled',
      'true',
    );
    expect(screen.getByRole('link', { name: 'Runs' })).toHaveAttribute(
      'data-disabled',
      'false',
    );
    expect(
      screen.queryByRole('heading', { name: 'Automation not found' }),
    ).not.toBeInTheDocument();
  });

  it('points the editor tab at the run history instead of a dead page', () => {
    fixtures.pathname = '/dashboard/org-1/automations/billing__dunning/editor';
    renderShell();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Automation deleted' }),
    ).toBeVisible();
    expect(screen.queryByTestId('outlet')).not.toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open the run history' }),
    ).toHaveAttribute(
      'href',
      '/dashboard/$id/automations/$automationSlug/runs',
    );
  });

  it('keeps plain not-found for a name that was never saved', () => {
    fixtures.error = { data: { code: 'automation not found' } };
    fixtures.pathname = '/dashboard/org-1/automations/billing__dunning/runs';
    renderShell();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Automation not found' }),
    ).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('passes an axe audit', async () => {
    fixtures.pathname =
      '/dashboard/org-1/automations/billing__dunning/runs/run-1';
    const { container } = renderShell();
    await checkAccessibility(container);
  });
});
