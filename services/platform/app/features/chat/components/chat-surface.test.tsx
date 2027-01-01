// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { Toaster } from '@tale/ui/toaster';
import { QueryClient } from '@tanstack/react-query';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BackendApiError } from '@/app/lib/backend/api-client';
import { checkAccessibility } from '@/tests/utils/a11y';
import { act, fireEvent, render, screen, waitFor } from '@/tests/utils/render';

const navigateMock = vi.hoisted(() => vi.fn());
// Whether the rendered viewer could open Settings → AI providers; the
// provider-setup guidance branches on it.
const canManageProvidersMock = vi.hoisted(() => ({ value: false }));
const uploadRecovery = vi.hoisted(() => ({
  notify: undefined as ((reason?: string) => void) | undefined,
  attachments: [] as {
    fileId: string;
    fileName: string;
    fileType: string;
    fileSize: number;
  }[],
  clearAttachments: vi.fn(() => []),
}));

vi.mock('@tanstack/react-router', () => ({
  // Router-only props stay behind; everything else (an accessible name, a
  // class) reaches the anchor as the real Link passes it through.
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    ...rest
  }: {
    children: React.ReactNode;
    to: string;
    params?: unknown;
    search?: unknown;
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => navigateMock,
}));

vi.mock('@/app/hooks/use-ability', () => ({
  useAbility: () => ({
    can: () => canManageProvidersMock.value,
    cannot: () => !canManageProvidersMock.value,
  }),
}));

// The seam states these tests steer — threads, the model listing, and the
// send write. The defaults mirror the provider-less test environment
// (everything unavailable); suites override per scenario and the shared
// afterEach below restores the defaults.
// The notice resolves its own policy (data-notice-footer.test.tsx covers
// that); this stand-in pins only WHERE the surface mounts it.
vi.mock('@/app/features/governance/components/data-notice-footer', () => ({
  DataNoticeFooter: () => (
    <div role="note" aria-label="Confidentiality notice" />
  ),
}));

function queryNotice() {
  return screen.queryByRole('note', { name: 'Confidentiality notice' });
}

// The draft key wants the signed-in user's id; this harness has no Convex
// auth provider, so the hook answers "still loading" and the key falls back
// to the org-scoped form.
vi.mock('@/app/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ status: 'loading', data: undefined }),
}));

// The budget banner's Convex read has no client in this harness; a null
// status keeps the real component mounted but rendering nothing.
vi.mock(
  '@/app/features/settings/governance/hooks/queries',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@/app/features/settings/governance/hooks/queries')
      >();
    return {
      ...original,
      useMyBudgetStatus: vi.fn(() => ({ data: null })),
      // The picker-accept derivation reads the org upload policy through a
      // Convex query none of these tests provide: policy off = full family.
      useUploadPolicy: vi.fn(() => ({
        maxFileSize: Infinity,
        allowedTypes: [],
        allowedExtensions: [],
        blockedExtensions: [],
        documentMaxFileSize: Infinity,
        policyEnabled: false,
      })),
    };
  },
);

// The image-attachment upload lane talks to Convex (upload handoff, policy
// read, file-metadata registration) — none of which exists here. An inert
// stand-in keeps the composer's attach surface mounted with nothing staged.
vi.mock('@/app/features/shared/files/use-file-upload', () => ({
  useFileUpload: (config: {
    onTranscriptionUnavailable?: (reason?: string) => void;
  }) => {
    uploadRecovery.notify = config.onTranscriptionUnavailable;
    const [attachments, setAttachments] = React.useState(
      uploadRecovery.attachments,
    );
    return {
      attachments,
      setAttachments,
      uploadingFiles: [],
      isUploading: false,
      uploadFiles: vi.fn(),
      cancelUpload: vi.fn(),
      removeAttachment: vi.fn(),
      retryAttachmentTranscription: vi.fn(),
      clearAttachments: uploadRecovery.clearAttachments,
    };
  },
}));
// Mutable so a test can put a staged clip mid-transcription and assert the
// send gate; reset in the root beforeEach.
const transcriptionState = {
  statusMap: new Map<string, { status?: string }>(),
  isTranscribing: false,
  isQueryLoading: false,
};
vi.mock('../hooks/use-file-transcription-status', () => ({
  useFileTranscriptionStatus: () => transcriptionState,
}));
// Mirrors the transcription mock for staged documents: mutable so a test can
// stage a document a send waits for and assert the send gate.
const indexingState = {
  statusMap: new Map<string, { status?: string }>(),
  waitingForDocuments: false,
  waitingForDocumentsUnknown: false,
};
vi.mock('../hooks/use-file-indexing-status', () => ({
  useFileIndexingStatus: () => indexingState,
}));
vi.mock('@/app/features/shared/files/use-file-url', () => ({
  useFileUrl: () => ({ data: null }),
  useFileUrls: () => ({ data: [] }),
}));
// Video-link jobs ride a Convex subscription this harness lacks. Mutable so
// a test can stage a failed chip and assert the send gate; the owner-only
// reads below run the real hook.
const videoLinksState = {
  jobs: [] as never[],
  isAnyProcessing: false,
  hasFailedJobs: false,
  ingestUrlsFromText: vi.fn(() => Promise.resolve(0)),
  cancelJob: vi.fn(() => Promise.resolve()),
  retryJob: vi.fn(() => Promise.resolve()),
  markJobsSent: vi.fn(),
  unmarkJobsSent: vi.fn(),
};
vi.mock('../hooks/use-chat-video-links', () => ({
  useChatVideoLinks: vi.fn(() => videoLinksState),
}));
// The task dialog loads on first open (a lazy chunk); a marker stands in for
// it so the cases below see what the surface hands it.
vi.mock('./create-task-from-chat', () => ({
  CreateTaskFromChat: ({ threadId }: { threadId: string }) => (
    <div data-testid="create-task-from-chat">{threadId}</div>
  ),
}));

// The parked-sends tray subscribes to Convex on its own; inert here, and
// counted where it mounts.
vi.mock('./deferred-send-tray', () => ({
  DeferredSendTray: vi.fn(() => null),
}));

vi.mock('../hooks/use-thread-view', () => ({
  useThreadView: vi.fn(() => ({
    status: 'unavailable' as const,
    items: [],
    generation: null,
    streamingMessageId: undefined,
    pendingConsumed: false,
  })),
}));

vi.mock('../data/chat-backend', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../data/chat-backend')>();
  return {
    ...original,
    useComposerModels: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatThreads: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatThread: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatGeneration: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatSend: vi.fn(() => ({
      available: false,
      start: () => Promise.reject(new Error('unavailable')),
      stop: () => Promise.resolve(),
    })),
    useChatModelPreference: vi.fn(() => ({
      preference: { status: 'unavailable' as const },
      save: vi.fn(),
    })),
    // The HTTP lane serves provider-less renders for real now; keep this
    // file's everything-unavailable default so renders stay calibrated.
    useChatProjects: vi.fn(() => ({ status: 'unavailable' as const })),
    useArchivedThreads: vi.fn(() => ({ status: 'unavailable' as const })),
    useVoiceMode: vi.fn(() => ({ status: 'unavailable' as const })),
    useThreadHolds: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatMessages: vi.fn(() => ({ status: 'unavailable' as const })),
    useThreadFeedback: vi.fn(() => ({ status: 'unavailable' as const })),
    useThreadBranches: vi.fn(() => ({ status: 'unavailable' as const })),
    useArenaPair: vi.fn(() => ({ status: 'unavailable' as const })),
    useChatQueryClient: vi.fn(() => ({}) as never),
    useComposerSkills: vi.fn(() => ({ enabled: false, skills: [] })),
    useConversationSkills: vi.fn(() => ({ save: vi.fn() })),
  };
});

// The arena writes: `settle` answers the surviving thread. Mutable so a test
// scripts the verdict's outcome; reset in the shared afterEach.
const arenaSettle = vi.hoisted(() =>
  vi.fn<() => Promise<{ continueThreadId: string } | { refused: string }>>(() =>
    Promise.resolve({ refused: 'not_found' }),
  ),
);
// The pair's fanned turn: a test holds its answer open; reset in the shared
// afterEach.
const arenaStartTurn = vi.hoisted(() => vi.fn());
// The bare conversation a comparison starts from on the index; reset in the
// shared afterEach.
const arenaCreateThread = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | null>>(() =>
    Promise.resolve(null),
  ),
);
vi.mock('../data/arena-actions', () => ({
  useArenaActions: () => ({
    available: true,
    createThread: arenaCreateThread,
    ensurePair: vi.fn(() => Promise.resolve({ refused: 'error' })),
    startTurn: arenaStartTurn,
    settle: arenaSettle,
  }),
}));
// The split view's columns subscribe to their own transcripts; this stand-in
// keeps the surface's contract — the verdict callback, the Model B pick it
// is handed and one it hands back — and nothing of the columns.
vi.mock('./arena/arena-split-view', () => ({
  ArenaSplitView: ({
    modelBId,
    onModelBChange,
    onVerdict,
  }: {
    modelBId?: string;
    onModelBChange: (modelId: string, providerSlug: string) => void;
    onVerdict: (verdict: 'a_better' | 'b_better') => void;
  }) => (
    <div data-testid="arena-split-view" data-model-b={modelBId}>
      <button
        type="button"
        onClick={() => onModelBChange('deepseek-v4-pro', 'deepseek-cn')}
      >
        B on DeepSeek CN
      </button>
      <button type="button" onClick={() => onVerdict('b_better')}>
        B is better
      </button>
    </div>
  ),
}));
import { HomePanelProvider } from '@/app/features/home/components/home-panel-context';
import { useMyBudgetStatus } from '@/app/features/settings/governance/hooks/queries';

import { useBranchActions } from '../data/branch-actions';
import {
  useArenaPair,
  useChatGeneration,
  useChatMessages,
  useChatModelPreference,
  useChatProjects,
  useChatQueryClient,
  useChatSend,
  useChatThread,
  useChatThreads,
  useComposerModels,
  useComposerSkills,
  useConversationSkills,
  useThreadBranches,
  useThreadFeedback,
} from '../data/chat-backend';
import { useChatVideoLinks } from '../hooks/use-chat-video-links';
import { useThreadView } from '../hooks/use-thread-view';
import { toSettledItems } from '../lib/thread-view-core';
import type { ChatMessageView } from '../types';
import {
  buildPendingShellItem,
  buildPendingUserItem,
} from '../utils/pending-messages';
import { ChatSurface } from './chat-surface';
import { DeferredSendTray } from './deferred-send-tray';

vi.mock('../data/branch-actions', () => ({
  useBranchActions: vi.fn(),
}));

const editBranchActions = {
  available: true,
  branchForEdit: vi.fn(),
  branchForRegenerate: vi.fn(),
  regenerate: vi.fn(),
  fork: vi.fn(),
  select: vi.fn(),
  discard: vi.fn(),
};

beforeEach(() => {
  vi.mocked(useBranchActions).mockReturnValue(editBranchActions);
  for (const action of Object.values(editBranchActions)) {
    if (typeof action === 'function') action.mockReset();
  }
});

afterEach(() => {
  navigateMock.mockReset();
  canManageProvidersMock.value = false;
  uploadRecovery.notify = undefined;
  uploadRecovery.attachments = [];
  uploadRecovery.clearAttachments.mockClear();
  transcriptionState.statusMap = new Map();
  transcriptionState.isTranscribing = false;
  transcriptionState.isQueryLoading = false;
  indexingState.statusMap = new Map();
  indexingState.waitingForDocuments = false;
  indexingState.waitingForDocumentsUnknown = false;
  videoLinksState.isAnyProcessing = false;
  videoLinksState.hasFailedJobs = false;
  // Drafts persist per conversation in localStorage — never across tests.
  localStorage.clear();
  vi.mocked(useComposerModels).mockImplementation(() => ({
    status: 'unavailable' as const,
  }));
  vi.mocked(useChatThreads).mockImplementation(() => ({
    status: 'unavailable' as const,
  }));
  // No open chat is nothing to ask about: the hook then answers `loading` for
  // as long as it takes.
  vi.mocked(useChatThread).mockImplementation((_organizationId, threadId) => ({
    status: threadId === undefined ? 'loading' : 'unavailable',
  }));
  vi.mocked(useThreadView).mockImplementation(() => ({
    status: 'unavailable' as const,
    items: [],
    generation: null,
    streamingMessageId: undefined,
    pendingConsumed: false,
  }));
  vi.mocked(useChatGeneration).mockImplementation(() => ({
    status: 'unavailable' as const,
  }));
  vi.mocked(useChatSend).mockImplementation(() => ({
    available: false,
    start: () => Promise.reject(new Error('unavailable')),
    defer: () => Promise.reject(new Error('unavailable')),
    unbindVideoJobs: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  }));
  vi.mocked(useChatModelPreference).mockImplementation(() => ({
    preference: { status: 'unavailable' as const },
    save: vi.fn(),
  }));
  vi.mocked(useArenaPair).mockImplementation(() => ({
    status: 'unavailable' as const,
  }));
  vi.mocked(useThreadBranches).mockImplementation(() => ({
    status: 'unavailable' as const,
  }));
  vi.mocked(useComposerSkills).mockImplementation(() => ({
    enabled: false,
    skills: [],
  }));
  vi.mocked(useConversationSkills).mockImplementation(() => ({
    save: vi.fn(),
  }));
  arenaSettle.mockReset();
  arenaSettle.mockImplementation(() =>
    Promise.resolve({ refused: 'not_found' }),
  );
  arenaStartTurn.mockReset();
  arenaCreateThread.mockClear();
});

it.each([
  ['another thread', 'org-1', 't2'],
  ['another organization', 'org-2', 't2'],
])(
  'ignores a late transcription refusal after navigating to %s',
  (_label, nextOrg, nextThread) => {
    const { rerender } = render(
      <ChatSurface organizationId="org-1" threadId="t1" />,
    );
    const previousRequest = uploadRecovery.notify;
    expect(previousRequest).toBeDefined();
    rerender(<ChatSurface organizationId={nextOrg} threadId={nextThread} />);
    act(() => previousRequest?.('TRANSCRIPTION_MODEL_UNAVAILABLE'));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => uploadRecovery.notify?.('NO_TRANSCRIPTION_MODEL'));
    expect(
      screen.getByRole('dialog', { name: /No compatible model/ }),
    ).toBeInTheDocument();
    act(() => previousRequest?.('TRANSCRIPTION_MODEL_UNAVAILABLE'));
    expect(
      screen.getByRole('dialog', { name: /No compatible model/ }),
    ).toBeInTheDocument();
  },
);

/**
 * The chat Convex functions are not deployed yet, so the seam reports
 * `unavailable` for every read. These tests pin what the screen does with
 * that answer — it must say so, and it must not present an empty
 * conversation as a loaded one.
 */
/** Open the composer's one picker, then one of its section submenus. */
async function openSection(
  user: ReturnType<typeof render>['user'],
  name: RegExp,
) {
  await user.click(
    screen.getByRole('button', {
      name: 'Choose model, reasoning effort and skills',
    }),
  );
  await user.click(screen.getByRole('menuitem', { name }));
}

describe('ChatSurface while the chat backend is unavailable', () => {
  it('states that chat is not connected instead of showing an empty thread', () => {
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('heading', { name: "Chat isn't connected yet" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'What are we working on?' }),
    ).toBeNull();
  });

  it('keeps the composer visible but refuses to take a message it would drop', () => {
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('textbox', { name: 'Message input' }),
    ).toBeDisabled();
  });

  it('passes an axe audit', async () => {
    const { container } = render(<ChatSurface organizationId="org-1" />);
    // An async audit is not a DOM polling assertion: waitFor's 1s clock can
    // abort it while axe is still running. Await the audit within the test budget.
    await checkAccessibility(container);
  });
});

/**
 * The model listing ANSWERED and is empty: the org holds no active provider
 * credential. The index must guide to provider settings instead of blaming
 * the connection — an empty catalog is a setup gap, not an outage.
 */
describe('ChatSurface when the model listing answers and is empty', () => {
  beforeEach(() => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
  });

  it('guides an admin to provider settings instead of claiming a connection problem', () => {
    canManageProvidersMock.value = true;
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('heading', { name: 'No AI provider connected yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Connect an AI provider to start chatting.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: "Chat isn't connected yet" }),
    ).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Open AI providers' }),
    ).toHaveAttribute('href', '/dashboard/$id/settings/providers');
  });

  it('tells a member to ask their admin, without a settings link they could not open', () => {
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('heading', { name: 'No AI provider connected yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Ask your workspace admin to connect an AI provider.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Open AI providers' }),
    ).toBeNull();
  });

  it('keeps the connection message on an open thread — a missing conversation is not a catalog gap', () => {
    render(<ChatSurface organizationId="org-1" threadId="t1" />);

    expect(
      screen.getByRole('heading', { name: "Chat isn't connected yet" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'No AI provider connected yet' }),
    ).toBeNull();
  });

  it('passes an axe audit', async () => {
    const { container } = render(<ChatSurface organizationId="org-1" />);
    await checkAccessibility(container);
  });
});

/**
 * The reads are merely still LOADING (a navigation just mounted the surface):
 * the composer must render ready — placeholder shown, text accepted — with
 * only SEND held back, and an open thread masks its conversation in place
 * instead of blanking the column.
 */
describe('ChatSurface while its reads are still loading', () => {
  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'loading' as const });
    vi.mocked(useThreadView).mockReturnValue({
      status: 'loading',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready' as const,
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      defer: () => Promise.resolve({ threadId: 't-new' }),
      unbindVideoJobs: () => Promise.resolve(),
      start: () =>
        Promise.resolve({
          threadId: 't-new',
          boundVideoJobIds: [],
          outcome: Promise.resolve({ status: 'completed' as const }),
        }),
      stop: () => Promise.resolve(),
    });
  });

  it('takes text immediately and holds only the send button', async () => {
    const { user } = render(<ChatSurface organizationId="org-1" />);

    const input = screen.getByRole('textbox', { name: 'Message input' });
    expect(input).toBeEnabled();
    expect(screen.getByText(/ask a question/i)).toBeInTheDocument();

    await user.type(input, 'draft while the list loads');
    expect(input).toHaveValue('draft while the list loads');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it('masks the open conversation in place instead of blanking the column', () => {
    render(<ChatSurface organizationId="org-1" threadId="t1" />);

    expect(
      screen.getByRole('status', { name: /loading conversation/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: "Chat isn't connected yet" }),
    ).toBeNull();
  });

  it('enables send once the reads settle', () => {
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready' as const,
      data: [],
    });
    render(<ChatSurface organizationId="org-1" />);

    // Still disabled only because the field is empty — not because of a
    // loading read.
    const input = screen.getByRole('textbox', { name: 'Message input' });
    expect(input).toBeEnabled();
  });
});

/**
 * The backend is live: threads answer, the listing carries a model, sending
 * is available. The index welcomes instead of alarming, the default model is
 * seeded so sending needs no menu visit, and a send starts the turn and
 * navigates into the thread it created.
 */
describe('ChatSurface when the backend is live and a model is listed', () => {
  const MODEL = {
    id: 'deepseek-v4-flash',
    label: 'deepseek-v4-flash',
    providerSlug: 'deepseek',
    credential: { authMethod: 'api-key' as const },
  };

  const SECOND_MODEL = {
    id: 'deepseek-v4-pro',
    label: 'deepseek-v4-pro',
    providerSlug: 'deepseek',
    credential: { authMethod: 'api-key' as const },
  };

  const start = vi.fn();

  beforeEach(() => {
    start.mockReset();
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start,
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
  });

  it.each([true, false])(
    'retains original attachments on a text-only edit (attached: %s)',
    async (attached) => {
      vi.mocked(useThreadView).mockClear();
      uploadRecovery.attachments = [
        {
          fileId: 's3:draft',
          fileName: 'draft.pdf',
          fileType: 'application/pdf',
          fileSize: 512,
        },
      ];
      const attachments = attached
        ? [
            {
              type: 'attachment' as const,
              fileId: 's3:audit',
              name: 'audit.pdf',
              mediaType: 'application/pdf',
              sizeBytes: 128,
            },
            {
              type: 'attachment' as const,
              fileId: 's3:chart',
              name: 'chart.png',
              mediaType: 'image/png',
              sizeBytes: 256,
            },
          ]
        : [];
      const rows = toSettledItems([
        {
          id: 'm-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Read this audit' }, ...attachments],
          sequence: 0,
          createdAt: 1,
        },
        {
          id: 'm-answer',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Audit read' }],
          sequence: 1,
          createdAt: 2,
        },
      ]);
      vi.mocked(useThreadView).mockReturnValue({
        status: 'ready',
        items: rows,
        generation: null,
        streamingMessageId: undefined,
        pendingConsumed: false,
      });
      editBranchActions.branchForEdit.mockResolvedValue({
        status: 'created',
        id: 't-edit',
        parentId: 't1',
        forkSequence: 0,
      });
      start.mockResolvedValue({
        threadId: 't-edit',
        outcome: Promise.resolve({ status: 'complete' }),
      });

      const { user } = render(
        <ChatSurface organizationId="org-1" threadId="t1" />,
      );
      uploadRecovery.clearAttachments.mockClear();
      editBranchActions.branchForRegenerate.mockResolvedValue({
        status: 'created',
        id: 't-regen',
        parentId: 't1',
        forkSequence: 0,
      });
      editBranchActions.regenerate.mockResolvedValue({ refused: false });
      await user.click(await screen.findByTestId('message-more-button'));
      await user.click(screen.getByRole('menuitem', { name: 'Try again' }));
      await waitFor(() =>
        expect(editBranchActions.regenerate).toHaveBeenCalledWith(
          't-regen',
          expect.objectContaining({ modelId: MODEL.id }),
        ),
      );
      expect(editBranchActions.branchForRegenerate).toHaveBeenCalledWith(
        't1',
        'm-answer',
      );
      expect(start).not.toHaveBeenCalled();
      await user.click(await screen.findByTestId('message-edit-button'));
      const editor = screen.getByRole('textbox', { name: 'Edit message' });
      await user.clear(editor);
      await user.type(editor, 'Read this audit (edited){Enter}');

      const expectedAttachments = attachments.map((part) => ({
        fileId: part.fileId,
        fileName: part.name,
        fileType: part.mediaType,
        fileSize: part.sizeBytes,
      }));
      await waitFor(() =>
        expect(start).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: 't-edit',
            text: 'Read this audit (edited)',
            ...(attached ? { attachments: expectedAttachments } : {}),
          }),
        ),
      );
      expect(editBranchActions.branchForEdit).toHaveBeenCalledWith(
        't1',
        'm-user',
      );
      const request = start.mock.calls[0]?.[0];
      expect(request.attachments ?? []).toEqual(expectedAttachments);
      // The thread shows the edited message while it is on its way.
      const pending = await waitFor(() => {
        const send = vi
          .mocked(useThreadView)
          .mock.calls.map((call) => call[2])
          .find((shown) => shown?.threadId === 't-edit');
        expect(send).toBeDefined();
        return send;
      });
      expect(pending?.attachments ?? []).toEqual(expectedAttachments);
      expect(rows[0]?.parts).toEqual([
        { type: 'text', text: 'Read this audit' },
        ...attachments,
      ]);
      expect(uploadRecovery.clearAttachments).not.toHaveBeenCalled();
      expect(uploadRecovery.attachments).toEqual([
        {
          fileId: 's3:draft',
          fileName: 'draft.pdf',
          fileType: 'application/pdf',
          fileSize: 512,
        },
      ]);
    },
  );

  /** Answer `(pointer: fine)` the way a desktop does, restoring the harness
   * mock afterwards — every other query keeps answering "no". */
  function withFinePointer<T>(run: () => T): T {
    const matchMedia = vi.mocked(window.matchMedia);
    const previous = matchMedia.getMockImplementation();
    matchMedia.mockImplementation((query: string) => ({
      matches: query === '(pointer: fine)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      return run();
    } finally {
      if (previous) matchMedia.mockImplementation(previous);
    }
  }

  // 2026-09-26 evaluation, G-11: nothing was focused on a new chat, and the
  // page's skip link landed on `main`, which begins with the sidebar — ~290
  // Tabs to the message box.
  it('starts a new chat in the message box for a pointer user', () => {
    withFinePointer(() => {
      render(<ChatSurface organizationId="org-1" />);
      expect(
        screen.getByRole('textbox', { name: 'Message input' }),
      ).toHaveFocus();
    });
  });

  it('leaves the focus alone on a coarse pointer and on an open thread', () => {
    const { unmount } = render(<ChatSurface organizationId="org-1" />);
    expect(
      screen.getByRole('textbox', { name: 'Message input' }),
    ).not.toHaveFocus();
    unmount();

    withFinePointer(() => {
      render(<ChatSurface organizationId="org-1" threadId="t1" />);
      expect(
        screen.getByRole('textbox', { name: 'Message input' }),
      ).not.toHaveFocus();
    });
  });

  it('offers a skip link that lands in the message box', async () => {
    // The harness answers no media query, so nothing auto-focuses here.
    const { user } = render(<ChatSurface organizationId="org-1" />);
    const input = screen.getByRole('textbox', { name: 'Message input' });
    expect(input).toBeEnabled();
    expect(input).not.toHaveFocus();

    await user.click(screen.getByRole('link', { name: 'Skip to message box' }));

    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('id', 'chat-composer');
  });

  it('welcomes on the index instead of claiming a connection problem', () => {
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('heading', { name: 'What are we working on?' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: "Chat isn't connected yet" }),
    ).toBeNull();
  });

  it('keeps text chat quiet and shows dismissible member guidance only after an upload refusal', async () => {
    const { user } = render(<ChatSurface organizationId="org-1" />);
    expect(screen.queryByText(/No compatible model.*audio-file/)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'Hello',
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uploadRecovery.notify).toBeDefined();
    act(() => uploadRecovery.notify?.('NO_TRANSCRIPTION_MODEL'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText(/Ask an admin/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Configure AI providers' }),
    ).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(/No compatible model.*audio-file/)).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message input' })).toHaveValue(
      'Hello',
    );
  });

  it.each([
    [
      'NO_TRANSCRIPTION_MODEL',
      'Configure AI providers',
      '/dashboard/$id/settings/providers',
    ],
    [
      'TRANSCRIPTION_MODEL_UNAVAILABLE',
      'Review transcription model',
      '/dashboard/$id/settings/governance/content-models',
    ],
  ])(
    'routes authorized recovery using the actual failure %s',
    async (reason, label, to) => {
      canManageProvidersMock.value = true;
      const { user } = render(<ChatSurface organizationId="org-1" />);
      expect(screen.queryByRole('button', { name: label })).toBeNull();
      act(() => uploadRecovery.notify?.(reason));
      await user.click(screen.getByRole('button', { name: label }));
      expect(navigateMock).toHaveBeenCalledWith({
        to,
        params: { id: 'org-1' },
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it('mounts the confidentiality notice below the composer', () => {
    render(<ChatSurface organizationId="org-1" />);

    const composer = screen.getByRole('textbox', { name: 'Message input' });
    const notice = queryNotice();
    expect(notice).not.toBeNull();
    // After the field it governs, so it reads before the first send.
    expect(
      composer.compareDocumentPosition(notice as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('fills the composer from a starter instead of firing it as a message', async () => {
    const { user } = render(<ChatSurface organizationId="org-1" />);

    await user.click(
      screen.getByRole('button', {
        name: 'Help me write a clear, professional email',
      }),
    );

    expect(start).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Message input' })).toHaveValue(
      'Help me write a clear, professional email',
    );
  });

  it('seeds the default model and keeps the composer usable', () => {
    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('textbox', { name: 'Message input' }),
    ).toBeEnabled();
    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent('deepseek-v4-flash');
  });

  // Send-then-wait: processing media no longer blocks the button — a click
  // parks the message server-side (chatSend.defer) and the watcher fires it
  // when the media settles. The direct action must NOT start. The send mock
  // installs BEFORE render: `handleSend` closes over the render-time hook.
  async function expectSendParks() {
    const defer = vi.fn(() => Promise.resolve({ threadId: 't-new' }));
    const directStart = vi.fn();
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: directStart,
      defer,
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    const { user } = render(<ChatSurface organizationId="org-1" />);
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'what did they decide?');
    const send = screen.getByRole('button', { name: 'Send message' });
    expect(send).toBeEnabled();
    await user.click(send);
    await waitFor(() => expect(defer).toHaveBeenCalledTimes(1));
    expect(directStart).not.toHaveBeenCalled();
  }

  it('parks the send while a staged clip is still transcribing', async () => {
    transcriptionState.isTranscribing = true;
    await expectSendParks();
  });

  it('parks the send until the transcription status is actually known', async () => {
    // Pessimistic during the first read: an unknown status could be
    // `running`, and parking is always safe — blocking is not.
    transcriptionState.isQueryLoading = true;
    await expectSendParks();
  });

  it('parks the send while a staged document is read [CHAT-R47]', async () => {
    // The turn tells the model the document is readable — so the turn must
    // not start before its read is decided (or, for a document too large to
    // read before its index, before the index is).
    indexingState.waitingForDocuments = true;
    await expectSendParks();
  });

  it('parks the send while a staged document’s status has not answered yet', async () => {
    indexingState.waitingForDocumentsUnknown = true;
    await expectSendParks();
  });

  it('parks the send while a pasted video link still processes', async () => {
    videoLinksState.isAnyProcessing = true;
    await expectSendParks();
  });

  it('sends directly once nothing is processing', async () => {
    const directStart = vi.fn(() =>
      Promise.resolve({
        threadId: 't-new',
        boundVideoJobIds: [],
        outcome: Promise.resolve({ status: 'completed' as const }),
      }),
    );
    const defer = vi.fn(() => Promise.resolve({ threadId: 't-new' }));
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: directStart,
      defer,
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    const { user } = render(<ChatSurface organizationId="org-1" />);

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'what did they decide?',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect(directStart).toHaveBeenCalledTimes(1));
    expect(defer).not.toHaveBeenCalled();
  });

  // A refusal answers on the turn's outcome promise; whether the composer
  // gets its text back depends on whether the exchange is already on the
  // thread's record.
  async function sendAndRefuse(outcome: {
    status: 'refused';
    reason: string;
    persisted?: boolean;
  }) {
    const unbindVideoJobs = vi.fn(() => Promise.resolve());
    const directStart = vi.fn(() =>
      Promise.resolve({
        threadId: 't-new',
        boundVideoJobIds: ['job-1'],
        outcome: Promise.resolve(outcome),
      }),
    );
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: directStart,
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs,
      stop: vi.fn(() => Promise.resolve()),
    });
    videoLinksState.unmarkJobsSent.mockClear();
    const { user } = render(<ChatSurface organizationId="org-1" />);
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'this word is verboten here');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    // The outcome handler is queued before the navigation that follows the
    // started turn, so once the navigation happened the refusal was handled.
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    return { input, unbindVideoJobs };
  }

  it('restores the composer after a refusal that wrote nothing', async () => {
    const { input, unbindVideoJobs } = await sendAndRefuse({
      status: 'refused',
      reason: 'Model "x" is not available for your account.',
      persisted: false,
    });

    await waitFor(() =>
      expect(input).toHaveValue('this word is verboten here'),
    );
    expect(unbindVideoJobs).toHaveBeenCalledWith(['job-1']);
    // No chip is staged in this harness, so the unmark carries no ids — what
    // matters is that the rollback ran at all.
    expect(videoLinksState.unmarkJobsSent).toHaveBeenCalledTimes(1);
  });

  it('keeps the composer clear when the refusal is already on the record', async () => {
    // The guardrail block appended the user row and a blocked reply: the
    // thread shows the exchange, so handing the text back would duplicate
    // the message on the next Send, and the video jobs stay bound to it.
    const { input, unbindVideoJobs } = await sendAndRefuse({
      status: 'refused',
      reason: 'The chat_filter guardrail refused this message.',
      persisted: true,
    });

    expect(input).toHaveValue('');
    expect(unbindVideoJobs).not.toHaveBeenCalled();
    expect(videoLinksState.unmarkJobsSent).not.toHaveBeenCalled();
  });

  it('blocks send only for a FAILED video chip — the user must retry or remove', async () => {
    videoLinksState.hasFailedJobs = true;
    const { user } = render(<ChatSurface organizationId="org-1" />);

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'what did they decide?',
    );

    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it("seeds the user's sticky pick over the listing default", () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: {
        status: 'ready',
        data: {
          modelId: SECOND_MODEL.id,
          providerSlug: SECOND_MODEL.providerSlug,
        },
      },
      save: vi.fn(),
    });

    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent('deepseek-v4-pro');
  });

  // 2026-09-26 evaluation, A-06: after "B is better" the composer stayed on
  // Model A, so the next message went to the model the user had just judged
  // worse, with no hint.
  it('follows the winning Model B into the surviving conversation after "B is better"', async () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    const save = vi.fn();
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: {
        status: 'ready',
        data: { modelId: MODEL.id, providerSlug: MODEL.providerSlug },
      },
      save,
    });
    vi.mocked(useArenaPair).mockReturnValue({
      status: 'ready',
      data: {
        pairId: 'pair-1',
        threadIdA: 't1',
        threadIdB: 't2',
        createdAt: 1,
      },
    });
    arenaSettle.mockResolvedValue({ continueThreadId: 't2' });

    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="t1" />,
    );
    const picker = screen.getByRole('button', {
      name: 'Choose model, reasoning effort and skills',
    });
    expect(picker).toHaveTextContent('deepseek-v4-flash');
    // Column B is seeded to the other listed model.
    expect(screen.getByTestId('arena-split-view')).toHaveAttribute(
      'data-model-b',
      'deepseek-v4-pro',
    );

    await user.click(screen.getByRole('button', { name: 'B is better' }));

    await waitFor(() => expect(picker).toHaveTextContent('deepseek-v4-pro'));
    expect(arenaSettle).toHaveBeenCalledWith('t1', 'b_better');
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ params: { id: 'org-1', threadId: 't2' } }),
    );
    // Session-only, like the Auto pin on entering Arena: the sticky
    // preference stays what the user last picked by hand.
    expect(save).not.toHaveBeenCalled();
  });

  it("seeds the sticky pick's own provider when two providers list the id", async () => {
    // The same id under a shipped provider and an org-defined one on another
    // endpoint: the copy the user picked is the one whose key they meant —
    // seeding by id alone landed on the first copy and its refusal.
    const TWIN = {
      ...SECOND_MODEL,
      providerSlug: 'deepseek-cn',
      providerLabel: 'DeepSeek CN',
    };
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL, TWIN],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: {
        status: 'ready',
        data: { modelId: TWIN.id, providerSlug: TWIN.providerSlug },
      },
      save: vi.fn(),
    });
    start.mockResolvedValue({
      threadId: 't-twin',
      boundVideoJobIds: [],
      outcome: Promise.resolve({ status: 'completed' as const }),
    });

    const { user } = render(<ChatSurface organizationId="org-1" />);

    // The picker's sections read the providers' display names.
    await openSection(user, /^Model/);
    expect(await screen.findByText('DeepSeek CN')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'which copy?',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          modelId: TWIN.id,
          providerSlug: 'deepseek-cn',
        }),
      );
    });
  });

  it('seeds an id-only pick saved before providers were part of it', () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: { status: 'ready', data: { modelId: SECOND_MODEL.id } },
      save: vi.fn(),
    });

    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent('deepseek-v4-pro');
  });

  // #5269: a pick was dropped only when NO provider listed its id, so a pick
  // whose own provider stopped listing it kept that provider — the trigger
  // named the model, no row was checked, and the turn started on a provider
  // that no longer serves it.
  describe('when the listing no longer serves a pick under its own provider', () => {
    const TWIN = {
      ...SECOND_MODEL,
      providerSlug: 'deepseek-cn',
      providerLabel: 'DeepSeek CN',
    };
    const listing = (models: readonly (typeof MODEL)[]) =>
      ({
        status: 'ready',
        data: {
          models,
          voice: { ttsAvailable: false, transcriptionAvailable: false },
        },
      }) as const;
    const trigger = () =>
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      });

    beforeEach(() => {
      vi.mocked(useComposerModels).mockReturnValue(
        listing([MODEL, SECOND_MODEL, TWIN]),
      );
      start.mockResolvedValue({
        threadId: 't-stale',
        boundVideoJobIds: [],
        outcome: Promise.resolve({ status: 'completed' as const }),
      });
    });

    it.each([
      {
        name: 'another provider still lists its id',
        next: [MODEL, SECOND_MODEL],
      },
      {
        name: 'no provider lists its id',
        next: [MODEL, { ...MODEL, providerSlug: 'deepseek-cn' }],
      },
    ])(
      'falls a session pick back to the default seed when $name',
      async ({ next }) => {
        vi.mocked(useChatModelPreference).mockReturnValue({
          preference: { status: 'ready', data: undefined },
          save: vi.fn(),
        });
        const { user, rerender } = render(
          <ChatSurface organizationId="org-1" />,
        );
        await openSection(user, /^Model/);
        fireEvent.click(
          await screen.findByRole('menuitemradio', {
            name: (name: string) =>
              name.startsWith('deepseek-v4-pro') &&
              name.includes('DeepSeek CN'),
          }),
        );
        await waitFor(() => expect(trigger()).toHaveTextContent(TWIN.label));

        vi.mocked(useComposerModels).mockReturnValue(listing(next));
        rerender(<ChatSurface organizationId="org-1" />);

        await waitFor(() => expect(trigger()).toHaveTextContent('Auto'));
        await user.type(
          screen.getByRole('textbox', { name: 'Message input' }),
          'still there?',
        );
        await user.click(screen.getByRole('button', { name: 'Send message' }));
        await waitFor(() => {
          expect(start).toHaveBeenCalledWith(
            expect.objectContaining({ modelSelection: 'auto' }),
          );
        });
        const request = start.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(request.modelId).toBeUndefined();
        expect(request.providerSlug).toBeUndefined();
      },
    );

    it('re-seeds a saved pick on the provider that still lists its id, checked and sent alike', async () => {
      vi.mocked(useChatModelPreference).mockReturnValue({
        preference: {
          status: 'ready',
          data: { modelId: TWIN.id, providerSlug: TWIN.providerSlug },
        },
        save: vi.fn(),
      });
      const { user, rerender } = render(<ChatSurface organizationId="org-1" />);

      vi.mocked(useComposerModels).mockReturnValue(
        listing([MODEL, SECOND_MODEL]),
      );
      rerender(<ChatSurface organizationId="org-1" />);

      expect(trigger()).toHaveTextContent('deepseek-v4-pro');
      await openSection(user, /^Model/);
      expect(
        await screen.findByRole('menuitemradio', {
          name: (name: string) => name.startsWith('deepseek-v4-pro'),
        }),
      ).toHaveAttribute('aria-checked', 'true');
      await user.keyboard('{Escape}');

      await user.type(
        screen.getByRole('textbox', { name: 'Message input' }),
        'which copy now?',
      );
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => {
        expect(start).toHaveBeenCalledWith(
          expect.objectContaining({
            modelId: 'deepseek-v4-pro',
            providerSlug: 'deepseek',
          }),
        );
      });
    });

    it("falls column B's pick back to its default, and sends the duel there", async () => {
      vi.mocked(useChatModelPreference).mockReturnValue({
        preference: {
          status: 'ready',
          data: {
            modelId: SECOND_MODEL.id,
            providerSlug: SECOND_MODEL.providerSlug,
          },
        },
        save: vi.fn(),
      });
      vi.mocked(useArenaPair).mockReturnValue({
        status: 'ready',
        data: {
          pairId: 'pair-1',
          threadIdA: 't1',
          threadIdB: 't2',
          createdAt: 1,
        },
      });
      // A thread's composer waits for its read; the duel's columns own theirs.
      vi.mocked(useThreadView).mockImplementation(() => ({
        status: 'ready',
        items: [],
        generation: null,
        streamingMessageId: undefined,
        pendingConsumed: false,
      }));
      arenaStartTurn.mockReturnValue(new Promise(() => {}));
      const { user, rerender } = render(
        <ChatSurface organizationId="org-1" threadId="t1" />,
      );
      await user.click(
        screen.getByRole('button', { name: 'B on DeepSeek CN' }),
      );
      expect(screen.getByTestId('arena-split-view')).toHaveAttribute(
        'data-model-b',
        TWIN.id,
      );

      vi.mocked(useComposerModels).mockReturnValue(
        listing([MODEL, SECOND_MODEL]),
      );
      rerender(<ChatSurface organizationId="org-1" threadId="t1" />);

      // Column B's default: the first listed model other than column A's.
      expect(screen.getByTestId('arena-split-view')).toHaveAttribute(
        'data-model-b',
        MODEL.id,
      );
      await user.type(
        screen.getByRole('textbox', { name: 'Message input' }),
        'duel on',
      );
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      await waitFor(() => {
        expect(arenaStartTurn).toHaveBeenCalledWith(
          expect.objectContaining({
            modelIdA: SECOND_MODEL.id,
            providerSlugA: 'deepseek',
            modelIdB: MODEL.id,
            providerSlugB: 'deepseek',
          }),
        );
      });
    });
  });

  it('saves an explicit model pick, and only an explicit one', async () => {
    const save = vi.fn();
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: { status: 'ready', data: undefined },
      save,
    });

    const { user } = render(<ChatSurface organizationId="org-1" />);

    // Seeding picked MODEL by default — that must not have been saved.
    expect(save).not.toHaveBeenCalled();

    await openSection(user, /^Model/);
    fireEvent.click(
      await screen.findByRole('menuitemradio', {
        name: (name: string) => name.startsWith('deepseek-v4-pro'),
      }),
    );

    expect(save).toHaveBeenCalledWith({
      modelId: 'deepseek-v4-pro',
      providerSlug: 'deepseek',
    });
  });

  it('defaults a fresh session to Auto when the catalog offers a choice', () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: { status: 'ready', data: undefined },
      save: vi.fn(),
    });

    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent('Auto');
  });

  it('seeds the single model of a one-model catalog, never Auto', () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: { status: 'ready', data: undefined },
      save: vi.fn(),
    });

    render(<ChatSurface organizationId="org-1" />);

    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent(MODEL.label);
  });

  it('clears the sticky pick when the user chooses Auto', async () => {
    const save = vi.fn();
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: {
        status: 'ready',
        data: {
          modelId: SECOND_MODEL.id,
          providerSlug: SECOND_MODEL.providerSlug,
        },
      },
      save,
    });

    const { user } = render(<ChatSurface organizationId="org-1" />);

    // Sticky pick seeded — nothing saved yet.
    expect(save).not.toHaveBeenCalled();

    await openSection(user, /^Model/);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Auto' }));

    expect(save).toHaveBeenCalledWith(undefined);
  });

  it('sends the Auto mode on the wire, never a model id', async () => {
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [MODEL, SECOND_MODEL],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatModelPreference).mockReturnValue({
      preference: { status: 'ready', data: undefined },
      save: vi.fn(),
    });
    start.mockResolvedValue({
      threadId: 't-auto',
      boundVideoJobIds: [],
      outcome: Promise.resolve({ status: 'completed' as const }),
    });
    const { user } = render(<ChatSurface organizationId="org-1" />);

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'pick for me',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ modelSelection: 'auto' }),
      );
    });
    const request = start.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(request.modelId).toBeUndefined();
  });

  it('starts the turn and navigates into the thread it created', async () => {
    start.mockResolvedValue({
      threadId: 't-1',
      outcome: Promise.resolve({ status: 'completed' as const }),
    });
    const { user } = render(<ChatSurface organizationId="org-1" />);

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'Hello there',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      expect(start).toHaveBeenCalledWith({
        text: 'Hello there',
        modelId: 'deepseek-v4-flash',
        providerSlug: 'deepseek',
        // The UI's language rides the send: the reply's default, and the
        // words the turn's hand-over note quotes.
        locale: 'en-US',
      });
      expect(navigateMock).toHaveBeenCalledWith({
        to: '/dashboard/$id/chat/$threadId',
        params: { id: 'org-1', threadId: 't-1' },
      });
    });
  });

  it('keeps a New-chat effort pick after the first send hydrates the thread', async () => {
    const reasoningModel = {
      ...MODEL,
      reasoning: { knob: 'effort' as const },
    };
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [reasoningModel],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    start.mockResolvedValue({
      threadId: 't-new',
      boundVideoJobIds: [],
      outcome: Promise.resolve({ status: 'completed' as const }),
    });

    const { user, rerender } = render(<ChatSurface organizationId="org-1" />);

    await openSection(user, /Reasoning effort/);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Low' }));

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'hello',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ reasoningEffort: 'low' }),
      );
      expect(navigateMock).toHaveBeenCalledWith({
        to: '/dashboard/$id/chat/$threadId',
        params: { id: 'org-1', threadId: 't-new' },
      });
    });

    // The new row can arrive without the pick (the race this test locks).
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [
        {
          id: 't-new',
          kind: 'direct',
          archived: false,
          createdAt: 0,
          updatedAt: 0,
          generating: false,
          viewerIsOwner: true,
        },
      ],
    });
    rerender(<ChatSurface organizationId="org-1" threadId="t-new" />);

    expect(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toHaveTextContent(/Low/);
  });

  // A turn whose request never settles (the send door refused the body, the
  // network dropped) writes no rows, so nothing can ever adopt the optimistic
  // overlay: the surface must take it back itself, or the bubble and its
  // "Thinking" shell sit there until a reload while the thread is idle.
  it('drops the optimistic overlay when the turn request fails', async () => {
    // Held open so the overlay can be observed on screen before the request
    // fails; the surface owns the rejection, the extra catch only keeps the
    // runner from seeing it unhandled.
    let failTurn!: (error: Error) => void;
    const outcome = new Promise<never>((_resolve, reject) => {
      failTurn = reject;
    });
    outcome.catch(() => undefined);
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(() =>
        Promise.resolve({
          threadId: 't-1',
          boundVideoJobIds: [],
          outcome,
        }),
      ),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-1' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    // The real hook merges the pending send into the rows it renders; mirror
    // that with the production builders so the overlay is on screen exactly
    // while the surface holds one.
    vi.mocked(useThreadView).mockImplementation((_org, _threadId, pending) => ({
      status: 'ready',
      items:
        pending === undefined || pending === null
          ? []
          : [buildPendingUserItem(pending), buildPendingShellItem(pending)],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    }));

    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="t-1" />,
    );
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'read this file for me');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    // The overlay stands while the turn is in flight…
    expect(await screen.findByTestId('thinking-gap-shell')).toBeInTheDocument();

    await act(async () => {
      failTurn(new Error('Turn request failed with status 400'));
      await Promise.resolve();
    });

    // …and comes down with the failure, text back in hand for a retry.
    await waitFor(() =>
      expect(
        screen.queryByTestId('thinking-gap-shell'),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(input).toHaveValue('read this file for me'));
  });

  // The surface outlives a switch of conversation (the chat layout renders it
  // above the child routes), so a send that fails once the reader has left —
  // a dropped connection, a late refusal — must not write into the composer
  // now on screen: its field, tray and saved draft belong to another
  // conversation. The words and files wait for the one they came out of.
  describe('a send that fails once the reader has left its conversation', () => {
    type TurnOutcome = {
      status: 'completed' | 'refused';
      reason?: string;
      persisted?: boolean;
    };
    const FILE = {
      fileId: 's3:thread-a-file',
      fileName: 'thread-a-file.txt',
      fileType: 'text/plain',
      fileSize: 42,
    };

    beforeEach(() => {
      vi.mocked(useThreadView).mockImplementation(() => ({
        status: 'ready',
        items: [],
        generation: null,
        streamingMessageId: undefined,
        pendingConsumed: false,
      }));
    });

    /** A promise the test settles by hand; the surface owns its rejection,
     * the extra catch only keeps the runner from seeing it unhandled. */
    function held<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      promise.catch(() => undefined);
      return { promise, resolve, reject };
    }

    /** The send door with every call held open, but the ones a test replaces. */
    function wireSend(replace: Partial<ReturnType<typeof useChatSend>>) {
      vi.mocked(useChatSend).mockReturnValue({
        available: true,
        start: vi.fn(() => new Promise<never>(() => undefined)),
        defer: vi.fn(() => new Promise<never>(() => undefined)),
        unbindVideoJobs: vi.fn(() => Promise.resolve()),
        stop: vi.fn(() => Promise.resolve()),
        ...replace,
      });
    }

    /** A turn that started in `threadId`, its outcome in the test's hands. */
    function holdTurn(threadId: string) {
      const outcome = held<TurnOutcome>();
      wireSend({
        start: vi.fn(() =>
          Promise.resolve({
            threadId,
            boundVideoJobIds: [],
            outcome: outcome.promise,
          }),
        ),
      });
      return outcome;
    }

    /** Let the failure through and wait until everything it set off has run:
     * a timer fires only after every promise reaction has. */
    async function failNow(fail: () => void) {
      await act(async () => {
        fail();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    const surface = (organizationId: string, threadId?: string) => (
      <ChatSurface
        organizationId={organizationId}
        {...(threadId !== undefined ? { threadId } : {})}
      />
    );
    const composer = () =>
      screen.getByRole('textbox', { name: 'Message input' });
    const sendButton = () =>
      screen.getByRole('button', { name: 'Send message' });

    const failures: {
      name: string;
      /** A staged file travels with the send (a duel stages none). */
      withFile: boolean;
      /** Holds the send door; the function it returns lets the failure in. */
      hold: () => () => void;
    }[] = [
      {
        name: 'the turn request fails',
        withFile: true,
        hold: () => {
          const outcome = holdTurn('thread-a');
          return () => outcome.reject(new TypeError('Failed to fetch'));
        },
      },
      {
        name: 'the turn of an edited version fails',
        withFile: true,
        hold: () => {
          // The version on screen is an edit of `thread-a`: its turn runs in
          // the sibling, while the composer's slot stays the conversation's.
          vi.mocked(useThreadBranches).mockReturnValue({
            status: 'ready',
            data: {
              branches: [
                {
                  id: 'thread-a-edit',
                  parentId: 'thread-a',
                  forkSequence: 0,
                  createdAt: 1,
                },
              ],
              selections: JSON.stringify({ 'thread-a:0': 'thread-a-edit' }),
            },
          });
          const outcome = holdTurn('thread-a-edit');
          return () => outcome.reject(new TypeError('Failed to fetch'));
        },
      },
      {
        name: 'the turn is refused before it writes anything',
        withFile: true,
        hold: () => {
          const outcome = holdTurn('thread-a');
          return () =>
            outcome.resolve({
              status: 'refused',
              reason: 'The model did not answer.',
              persisted: false,
            });
        },
      },
      {
        name: 'the turn cannot start',
        withFile: true,
        hold: () => {
          const started = held<never>();
          wireSend({ start: vi.fn(() => started.promise) });
          return () => started.reject(new TypeError('Failed to fetch'));
        },
      },
      {
        name: 'the send cannot be parked',
        withFile: true,
        hold: () => {
          // A document still being read: Send parks the message, not starts it.
          indexingState.waitingForDocuments = true;
          const parked = held<never>();
          wireSend({ defer: vi.fn(() => parked.promise) });
          return () => parked.reject(new TypeError('Failed to fetch'));
        },
      },
      {
        name: 'a duel turn is refused before it writes anything',
        withFile: false,
        hold: () => {
          // A pair is the owner's to read: the caller's list holds both
          // conversations.
          vi.mocked(useChatThreads).mockReturnValue({
            status: 'ready',
            data: ['thread-a', 'thread-b'].map((id) => ({
              id,
              kind: 'direct' as const,
              archived: false,
              createdAt: 0,
              updatedAt: 0,
              generating: false,
              viewerIsOwner: true,
            })),
          });
          vi.mocked(useArenaPair).mockImplementation(
            (_organizationId, threadId) => ({
              status: 'ready',
              data:
                threadId === 'thread-a'
                  ? {
                      pairId: 'pair-1',
                      threadIdA: 'thread-a',
                      threadIdB: 'thread-a-b',
                      createdAt: 1,
                    }
                  : null,
            }),
          );
          const duel = held<unknown>();
          arenaStartTurn.mockReturnValue(duel.promise);
          const refused = {
            status: 'refused',
            reason: 'The model did not answer.',
            persisted: false,
          };
          return () => duel.resolve({ a: refused, b: { status: 'completed' } });
        },
      },
    ];

    it.each(failures)(
      'leaves the conversation on screen alone and returns its words when $name',
      async ({ withFile, hold }) => {
        if (withFile) uploadRecovery.attachments = [FILE];
        const fail = hold();
        const { user, rerender } = render(surface('org-1', 'thread-a'));
        await user.type(composer(), 'private draft from A');
        if (withFile) {
          expect(screen.getByText(FILE.fileName)).toBeInTheDocument();
        }
        await user.click(sendButton());
        expect(composer()).toHaveValue('');
        expect(screen.queryByText(FILE.fileName)).not.toBeInTheDocument();

        // The reader opens another conversation while the send is out.
        rerender(surface('org-1', 'thread-b'));
        expect(composer()).toHaveValue('');
        await failNow(fail);

        // Its field, its tray and its saved draft are what they were…
        expect(composer()).toHaveValue('');
        expect(screen.queryByText(FILE.fileName)).not.toBeInTheDocument();
        expect(localStorage.getItem('chat-draft-org-1-thread-b')).toBeNull();

        // …and the sender finds the words, and the file, back on return.
        rerender(surface('org-1', 'thread-a'));
        await waitFor(() =>
          expect(composer()).toHaveValue('private draft from A'),
        );
        if (withFile) {
          expect(screen.getByText(FILE.fileName)).toBeInTheDocument();
        }
      },
    );

    // A first message creates its conversation and the surface follows it
    // there, so a failure belongs to that chat — where the reader is, or
    // where they come back to — not only to the empty index it left.
    it.each([
      { where: 'still in the chat it created', leaves: false },
      { where: 'in another chat by then', leaves: true },
    ])(
      'puts a first message back in the chat it created, the reader being $where',
      async ({ leaves }) => {
        const outcome = holdTurn('t-new');
        const { user, rerender } = render(surface('org-1'));
        await user.type(composer(), 'kick off the audit');
        await user.click(sendButton());
        await waitFor(() =>
          expect(navigateMock).toHaveBeenCalledWith({
            to: '/dashboard/$id/chat/$threadId',
            params: { id: 'org-1', threadId: 't-new' },
          }),
        );
        rerender(surface('org-1', 't-new'));
        if (leaves) rerender(surface('org-1', 'thread-b'));
        await failNow(() => outcome.reject(new TypeError('Failed to fetch')));

        if (leaves) {
          expect(composer()).toHaveValue('');
          expect(localStorage.getItem('chat-draft-org-1-thread-b')).toBeNull();
          rerender(surface('org-1', 't-new'));
        }
        await waitFor(() =>
          expect(composer()).toHaveValue('kick off the audit'),
        );
      },
    );

    // Every organization has its own new-chat composer: a first message that
    // fails after the reader switched organization is not for that one.
    it("keeps a first message out of another organization's new chat", async () => {
      const outcome = holdTurn('t-new');
      const { user, rerender } = render(surface('org-1'));
      await user.type(composer(), 'kick off the audit');
      await user.click(sendButton());
      await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
      rerender(surface('org-2'));
      await failNow(() => outcome.reject(new TypeError('Failed to fetch')));

      expect(composer()).toHaveValue('');
      expect(localStorage.getItem('chat-draft-org-2-new')).toBeNull();
      rerender(surface('org-1', 't-new'));
      await waitFor(() => expect(composer()).toHaveValue('kick off the audit'));
    });
  });

  // A request the door refused outright (no turn refusal: a body it would
  // not take, a thread it cannot find) used to toast a bare "Couldn't send
  // message" — the door's own words were dropped on the way.
  it('names why the door refused the send request', async () => {
    let failTurn!: (error: Error) => void;
    const outcome = new Promise<never>((_resolve, reject) => {
      failTurn = reject;
    });
    outcome.catch(() => undefined);
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(() =>
        Promise.resolve({ threadId: 't-1', boundVideoJobIds: [], outcome }),
      ),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-1' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    vi.mocked(useThreadView).mockImplementation(() => ({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    }));

    const { user } = render(
      <>
        <ChatSurface organizationId="org-1" threadId="t-1" />
        <Toaster />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'read this file for me');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await act(async () => {
      failTurn(
        new BackendApiError(
          400,
          'text: Too big: expected string to have <=200000 characters',
          'invalid body',
        ),
      );
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(
        screen.getAllByText(
          'text: Too big: expected string to have <=200000 characters',
        ),
      ).not.toHaveLength(0),
    );
    expect(screen.getAllByText("Couldn't send message")).not.toHaveLength(0);
  });

  // A parked send (media still processing) the door refused for anything but
  // a cap used to toast a bare "Couldn't send message".
  it('names why the door refused to park the send', async () => {
    indexingState.waitingForDocuments = true;
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() =>
        Promise.reject(
          new BackendApiError(409, 'Too many parked sends', 'QUEUE_FULL'),
        ),
      ),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });

    const { user } = render(
      <>
        <ChatSurface organizationId="org-1" />
        <Toaster />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'what did they decide?');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(screen.getAllByText('Too many parked sends')).not.toHaveLength(0),
    );
    expect(screen.getAllByText("Couldn't send message")).not.toHaveLength(0);
    // Nothing was parked: the words come back to the composer.
    expect(input).toHaveValue('what did they decide?');
  });

  it.each(['new chat start', 'existing thread outcome'])(
    'restores text and staged attachment after a failed %s for retry',
    async (failurePath) => {
      const attachment = {
        fileId: 's3:retry-file',
        fileName: 'retry-file.txt',
        fileType: 'text/plain',
        fileSize: 42,
      };
      uploadRecovery.attachments = [attachment];
      vi.mocked(useThreadView).mockReturnValue({
        status: 'ready',
        items: [],
        generation: null,
        streamingMessageId: undefined,
        pendingConsumed: false,
      });
      let failRequest!: (error: Error) => void;
      const failedRequest = new Promise<never>((_resolve, reject) => {
        failRequest = reject;
      });
      failedRequest.catch(() => undefined);
      const existingThread = failurePath === 'existing thread outcome';
      start.mockImplementationOnce(() =>
        existingThread
          ? Promise.resolve({
              threadId: 't-1',
              boundVideoJobIds: [],
              outcome: failedRequest,
            })
          : failedRequest,
      );
      start.mockResolvedValueOnce({
        threadId: 't-1',
        boundVideoJobIds: [],
        outcome: new Promise(() => undefined),
      });
      const { user } = render(
        <ChatSurface
          organizationId="org-1"
          {...(existingThread ? { threadId: 't-1' } : {})}
        />,
      );
      const input = screen.getByRole('textbox', { name: 'Message input' });
      await user.type(input, 'read this file for me');
      expect(screen.getByText(attachment.fileName)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      expect(input).toHaveValue('');
      expect(start).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          attachments: [attachment],
          ...(existingThread ? { threadId: 't-1' } : {}),
        }),
      );
      expect(screen.queryByText(attachment.fileName)).not.toBeInTheDocument();
      await act(async () => {
        failRequest(new TypeError('Failed to fetch'));
      });
      await waitFor(() => expect(input).toHaveValue('read this file for me'));
      expect(screen.getByText(attachment.fileName)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Send message' }));
      expect(start).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          text: 'read this file for me',
          attachments: [attachment],
        }),
      );
    },
  );

  // The first message of a new chat creates its thread first; a door that
  // refused the thread (an archived project) used to toast a bare title.
  it('names why the door refused the new chat the send needed', async () => {
    start.mockRejectedValueOnce(
      new BackendApiError(403, 'Project is archived', 'PROJECT_ARCHIVED'),
    );

    const { user } = render(
      <>
        <ChatSurface organizationId="org-1" />
        <Toaster />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'Message input' });
    await user.type(input, 'kick off the audit');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(screen.getAllByText('Project is archived')).not.toHaveLength(0),
    );
    expect(screen.getAllByText("Couldn't send message")).not.toHaveLength(0);
    await waitFor(() => expect(input).toHaveValue('kick off the audit'));
  });

  it('keeps the bare title when the new chat got no answer', async () => {
    start.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const { user } = render(
      <>
        <ChatSurface organizationId="org-1" />
        <Toaster />
      </>,
    );
    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'kick off the audit',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() =>
      expect(screen.getAllByText("Couldn't send message")).not.toHaveLength(0),
    );
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });

  it('offers a working Stop for any in-flight generation', async () => {
    const stop = vi.fn(() => Promise.resolve());
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop,
    });
    vi.mocked(useChatGeneration).mockReturnValue({
      status: 'ready',
      data: { status: 'streaming' },
    });
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    });

    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="t-1" />,
    );

    const stopButton = await screen.findByRole('button', {
      name: 'Stop generating',
    });
    await user.click(stopButton);
    expect(stop).toHaveBeenCalledWith('t-1');
  });

  it('passes an axe audit', async () => {
    const { container } = render(<ChatSurface organizationId="org-1" />);
    await checkAccessibility(container);
  });
});

/**
 * The Home panel folds away from a toggle in the conversation header and the
 * choice persists per org — the same key the index.html pre-hydration script
 * reads to decide whether the served boot shell shows the panel skeleton, so
 * these tests also pin that storage contract.
 */
describe('ChatSurface Home panel toggle', () => {
  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
  });

  afterEach(() => {
    window.localStorage.removeItem('chat-history-panel-open-org-1');
  });

  // The Home panel lives in the dashboard shell, beside every Home route; the
  // conversation header only toggles it through the shared panel state.
  function renderInHome() {
    return render(
      <HomePanelProvider organizationId="org-1">
        <ChatSurface organizationId="org-1" />
      </HomePanelProvider>,
    );
  }

  it('offers no toggle outside a Home frame', () => {
    render(<ChatSurface organizationId="org-1" />);
    expect(
      screen.queryByRole('button', { name: 'Hide sidebar' }),
    ).not.toBeInTheDocument();
  });

  it('hides the panel, flips the toggle, and persists the choice', async () => {
    const { user } = renderInHome();

    const toggle = screen.getByRole('button', { name: 'Hide sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // No panel element in this render, so the toggle names none.
    expect(toggle).not.toHaveAttribute('aria-controls');
    await user.click(toggle);

    expect(
      screen.getByRole('button', { name: 'Show sidebar' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(window.localStorage.getItem('chat-history-panel-open-org-1')).toBe(
      'false',
    );
  });

  it('mounts folded when the persisted state says so', () => {
    window.localStorage.setItem('chat-history-panel-open-org-1', 'false');
    renderInHome();

    expect(
      screen.getByRole('button', { name: 'Show sidebar' }),
    ).toBeInTheDocument();
  });

  it('passes an axe audit while folded', async () => {
    window.localStorage.setItem('chat-history-panel-open-org-1', 'false');
    const { container } = renderInHome();
    await checkAccessibility(container);
  });
});

/**
 * The header names the open chat even when the chat list does not hold it —
 * an archived chat, or a teammate's shared into a project — from the
 * thread's own read, so its title and the Share/Export menu never vanish.
 */
describe('ChatSurface header for a chat outside the list', () => {
  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: {
        id: 't-archived',
        title: 'Launch retro',
        kind: 'direct',
        archived: true,
        createdAt: 1,
        updatedAt: 2,
        generating: false,
      },
    });
  });

  it('still names an archived chat and offers its conversation menu', () => {
    render(<ChatSurface organizationId="org-1" threadId="t-archived" />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Launch retro' }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole('button', { name: 'Conversation actions' }).length,
    ).toBeGreaterThan(0);
  });
});

/**
 * The header's context line names the chat's project beside the project's
 * icon. The icon is decoration there: as a named image it read the name a
 * second time to a screen reader (#5382).
 */
describe("ChatSurface header for a project's chat", () => {
  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useChatProjects).mockReturnValue({
      status: 'ready',
      data: [
        { id: 'project-2', name: 'Review Crew', icon: 'Rocket', color: 'blue' },
      ],
    });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: {
        id: 't-project',
        title: 'Launch plan',
        kind: 'direct',
        archived: false,
        projectId: 'project-2',
        createdAt: 1,
        updatedAt: 2,
        generating: false,
      },
    });
  });

  afterEach(() => {
    vi.mocked(useChatProjects).mockImplementation(() => ({
      status: 'unavailable' as const,
    }));
  });

  it("shows the project's name with no image named after it", () => {
    render(<ChatSurface organizationId="org-1" threadId="t-project" />);

    expect(screen.getAllByText('Review Crew').length).toBeGreaterThan(0);
    expect(
      screen.queryByRole('img', { name: 'Review Crew' }),
    ).not.toBeInTheDocument();
  });
});

describe('ChatSurface reads the budget standing of the chat’s project [GOV-R6]', () => {
  beforeEach(() => {
    vi.mocked(useMyBudgetStatus).mockClear();
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
  });

  it('with the project a new chat is started in', () => {
    render(<ChatSurface organizationId="org-1" projectId="project-1" />);

    expect(vi.mocked(useMyBudgetStatus)).toHaveBeenLastCalledWith(
      'org-1',
      'project-1',
    );
  });

  it('with the project of the open chat', () => {
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: {
        id: 't-project',
        title: 'Launch plan',
        kind: 'direct',
        archived: false,
        projectId: 'project-2',
        createdAt: 1,
        updatedAt: 2,
        generating: false,
      },
    });
    render(<ChatSurface organizationId="org-1" threadId="t-project" />);

    expect(vi.mocked(useMyBudgetStatus)).toHaveBeenLastCalledWith(
      'org-1',
      'project-2',
    );
  });
});

describe('ChatSurface on a dead thread link', () => {
  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    });
    // The open-thread read answers null: deleted, foreign, or revoked.
    vi.mocked(useChatThread).mockReturnValue({ status: 'ready', data: null });
  });

  it('shows an explicit not-found state instead of a live empty chat', () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-gone" />);

    expect(screen.getByText('This chat is not available.')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'New chat' }),
    ).toBeInTheDocument();
    // No composer: typing into a dead thread only earns a post-hoc refusal.
    expect(screen.queryByRole('textbox', { name: 'Message input' })).toBeNull();
  });

  it('shows no confidentiality notice without a composer', () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-gone" />);

    expect(queryNotice()).toBeNull();
  });

  it('routes the way out to a fresh chat', async () => {
    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="thread-gone" />,
    );

    await user.click(screen.getByRole('button', { name: 'New chat' }));

    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/dashboard/$id/chat',
        search: { new: true },
      }),
    );
  });
});

describe('ChatSurface resume on the chat index', () => {
  it('opens the most recent thread when landing without a fresh intent', async () => {
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [
        {
          id: 'older',
          kind: 'direct',
          archived: false,
          createdAt: 1,
          updatedAt: 1,
          lastReplyAt: 10,
          generating: false,
        },
        {
          id: 'newer',
          kind: 'direct',
          archived: false,
          createdAt: 2,
          updatedAt: 2,
          lastReplyAt: 50,
          generating: false,
        },
      ],
    });

    render(<ChatSurface organizationId="org-1" />);

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith({
        to: '/dashboard/$id/chat/$threadId',
        params: { id: 'org-1', threadId: 'newer' },
        replace: true,
      });
    });
  });

  it('stays on the blank composer when startFresh is set', () => {
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [
        {
          id: 'existing',
          kind: 'direct',
          archived: false,
          createdAt: 1,
          updatedAt: 1,
          generating: false,
        },
      ],
    });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });

    render(<ChatSurface organizationId="org-1" startFresh />);

    expect(
      screen.getByRole('textbox', { name: 'Message input' }),
    ).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/dashboard/$id/chat/$threadId',
      }),
    );
  });
});

describe('ChatSurface on an archived thread', () => {
  const ARCHIVED_THREAD = {
    id: 'thread-archived',
    title: 'Old plans',
    kind: 'direct' as const,
    archived: true,
    createdAt: 1,
    updatedAt: 2,
    generating: false,
    viewerIsOwner: true,
  };

  beforeEach(() => {
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [ARCHIVED_THREAD],
    });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: ARCHIVED_THREAD,
    });
  });

  it('replaces the composer with the archived banner and its unarchive action', () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-archived" />);

    // 'Archived' also names the sidebar's archived-chats section — the banner
    // is the instance sitting beside the Unarchive action.
    expect(
      screen
        .getAllByText('Archived')
        .some((el) => el.parentElement?.querySelector('button') !== null),
    ).toBe(true);
    expect(
      screen.getByRole('button', { name: 'Unarchive' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Message input' })).toBeNull();
  });

  it('takes the confidentiality notice away with the composer', () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-archived" />);

    expect(queryNotice()).toBeNull();
  });
});

/**
 * An archived chat is no row of the caller's own list, so only its summary
 * says it is archived, and that read and the messages answer in either order.
 * The chat the reader came from stays whole until both did: the footer and
 * the message actions never belong to another chat than the messages [#5403].
 */
describe('ChatSurface moving between active and archived chats', () => {
  const summaryOf = (id: string, archived: boolean) => ({
    id,
    title: id,
    kind: 'direct' as const,
    archived,
    createdAt: 1,
    updatedAt: 2,
    generating: false,
    viewerIsOwner: true,
  });
  const ACTIVE = summaryOf('t-active', false);
  const ARCHIVED = summaryOf('t-archived', true);
  type Summary = ReturnType<typeof useChatThread>;
  let summaries: Record<string, Summary>;
  let answered: Set<string>;

  const surface = (threadId: string) => (
    <ChatSurface organizationId="org-1" threadId={threadId} />
  );
  const messageBox = () =>
    screen.queryByRole('textbox', { name: 'Message input' });
  const unarchive = () => screen.queryByRole('button', { name: 'Unarchive' });
  const editButtons = () => screen.queryAllByRole('button', { name: /^Edit/ });
  const masks = () =>
    screen.queryByRole('status', { name: /loading conversation/i });

  beforeEach(() => {
    summaries = {
      [ACTIVE.id]: { status: 'ready', data: ACTIVE },
      [ARCHIVED.id]: { status: 'ready', data: ARCHIVED },
    };
    answered = new Set([ACTIVE.id, ARCHIVED.id]);
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [ACTIVE],
    });
    vi.mocked(useChatThread).mockImplementation(
      (_organizationId, threadId) =>
        summaries[threadId ?? ''] ?? { status: 'loading' },
    );
    vi.mocked(useThreadView).mockImplementation((_organizationId, threadId) => {
      const ready = threadId !== undefined && answered.has(threadId);
      return {
        status: ready ? 'ready' : 'loading',
        items: ready
          ? toSettledItems([
              {
                id: `m-${threadId}`,
                role: 'user',
                parts: [{ type: 'text', text: `Question in ${threadId}` }],
                sequence: 0,
                status: 'complete',
                createdAt: 1,
              },
            ])
          : [],
        generation: null,
        streamingMessageId: undefined,
        pendingConsumed: false,
      };
    });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: false, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
  });

  function expectActiveWhole() {
    expect(screen.getByText('Question in t-active')).toBeInTheDocument();
    expect(screen.queryByText('Question in t-archived')).toBeNull();
    expect(messageBox()).toBeInTheDocument();
    expect(editButtons()).toHaveLength(1);
    expect(unarchive()).toBeNull();
    expect(masks()).toBeNull();
  }
  function expectArchivedWhole() {
    expect(screen.getByText('Question in t-archived')).toBeInTheDocument();
    expect(screen.queryByText('Question in t-active')).toBeNull();
    expect(messageBox()).toBeNull();
    expect(editButtons()).toHaveLength(0);
    expect(unarchive()).toBeInTheDocument();
    expect(masks()).toBeNull();
  }

  it.each(['messages', 'summary'])(
    'opens an archived chat from an active one in one step, the %s answering first',
    (first) => {
      const { rerender } = render(surface(ACTIVE.id));
      expectActiveWhole();

      summaries[ARCHIVED.id] = { status: 'loading' };
      answered.delete(ARCHIVED.id);
      rerender(surface(ARCHIVED.id));
      expectActiveWhole();

      if (first === 'messages') answered.add(ARCHIVED.id);
      else summaries[ARCHIVED.id] = { status: 'ready', data: ARCHIVED };
      rerender(surface(ARCHIVED.id));
      expectActiveWhole();

      answered.add(ARCHIVED.id);
      summaries[ARCHIVED.id] = { status: 'ready', data: ARCHIVED };
      rerender(surface(ARCHIVED.id));
      expectArchivedWhole();
    },
  );

  it('opens an active chat from an archived one in one step', () => {
    const { rerender } = render(surface(ARCHIVED.id));
    expectArchivedWhole();

    summaries[ACTIVE.id] = { status: 'loading' };
    answered.delete(ACTIVE.id);
    rerender(surface(ACTIVE.id));
    expectArchivedWhole();

    // In the caller's list, so known active without its summary.
    answered.add(ACTIVE.id);
    rerender(surface(ACTIVE.id));
    expectActiveWhole();
  });

  it('sends nothing while the previous chat is still on screen', async () => {
    const start = vi.fn();
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start,
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    const { rerender, user } = render(surface(ACTIVE.id));
    summaries[ARCHIVED.id] = { status: 'loading' };
    rerender(surface(ARCHIVED.id));

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'Too early{Enter}',
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the header of the chat on screen, its actions waiting', () => {
    const heading = () => screen.queryByRole('heading', { level: 1 });
    const menus = () =>
      screen.getAllByRole('button', { name: 'Conversation actions' });
    const { rerender } = render(surface(ACTIVE.id));
    expect(heading()).toHaveTextContent('t-active');

    summaries[ARCHIVED.id] = { status: 'loading' };
    rerender(surface(ARCHIVED.id));
    expect(heading()).toHaveTextContent('t-active');
    for (const menu of menus()) expect(menu).toBeDisabled();

    summaries[ARCHIVED.id] = { status: 'ready', data: ARCHIVED };
    rerender(surface(ARCHIVED.id));
    expect(heading()).toHaveTextContent('t-archived');
    for (const menu of menus()) expect(menu).toBeEnabled();
  });

  it('stops nothing while the previous chat is still on screen', async () => {
    const stop = vi.fn(() => Promise.resolve());
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop,
    });
    vi.mocked(useChatGeneration).mockReturnValue({
      status: 'ready',
      data: { status: 'streaming' },
    });
    const { rerender, user } = render(surface(ACTIVE.id));
    summaries[ARCHIVED.id] = { status: 'loading' };
    rerender(surface(ARCHIVED.id));

    await user.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect(stop).not.toHaveBeenCalled();
  });

  it('keeps the parked sends of the chat on screen until the next one opens', () => {
    const trayThread = () =>
      vi.mocked(DeferredSendTray).mock.calls.at(-1)?.[0].threadId;
    const { rerender } = render(surface(ACTIVE.id));
    expect(trayThread()).toBe(ACTIVE.id);

    vi.mocked(DeferredSendTray).mockClear();
    summaries[ARCHIVED.id] = { status: 'loading' };
    rerender(surface(ARCHIVED.id));
    expect(trayThread()).toBe(ACTIVE.id);

    vi.mocked(DeferredSendTray).mockClear();
    summaries[ARCHIVED.id] = { status: 'ready', data: ARCHIVED };
    rerender(surface(ARCHIVED.id));
    expectArchivedWhole();
    expect(DeferredSendTray).not.toHaveBeenCalled();
  });

  it('offers the message box where no chat is open', () => {
    const { rerender } = render(<ChatSurface organizationId="org-1" />);
    expect(messageBox()).toBeInTheDocument();

    rerender(surface(ARCHIVED.id));
    expectArchivedWhole();
    rerender(<ChatSurface organizationId="org-1" />);
    expect(messageBox()).toBeInTheDocument();
    expect(unarchive()).toBeNull();
  });

  it('opens a direct link with neither the message box nor the archived bar', () => {
    summaries[ARCHIVED.id] = { status: 'loading' };
    const { rerender } = render(surface(ARCHIVED.id));
    expect(masks()).toBeInTheDocument();
    expect(messageBox()).toBeNull();
    expect(unarchive()).toBeNull();
    expect(screen.queryByText('Question in t-archived')).toBeNull();

    summaries[ARCHIVED.id] = { status: 'ready', data: ARCHIVED };
    rerender(surface(ARCHIVED.id));
    expectArchivedWhole();
  });

  it('shows the messages when the summary read failed', () => {
    const { rerender } = render(surface(ACTIVE.id));
    summaries[ARCHIVED.id] = { status: 'loading' };
    rerender(surface(ARCHIVED.id));
    expectActiveWhole();

    summaries[ARCHIVED.id] = { status: 'unavailable' };
    rerender(surface(ARCHIVED.id));
    expect(screen.getByText('Question in t-archived')).toBeInTheDocument();
    expect(messageBox()).toBeInTheDocument();
  });

  it('brings the message box back on Unarchive and keeps it', () => {
    const { rerender } = render(surface(ARCHIVED.id));
    expectArchivedWhole();

    const restored = { ...ARCHIVED, archived: false };
    summaries[ARCHIVED.id] = { status: 'ready', data: restored };
    rerender(surface(ARCHIVED.id));
    expect(messageBox()).toBeInTheDocument();
    expect(unarchive()).toBeNull();

    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [ACTIVE, restored],
    });
    rerender(surface(ARCHIVED.id));
    expect(messageBox()).toBeInTheDocument();
    expect(screen.getByText('Question in t-archived')).toBeInTheDocument();
    expect(masks()).toBeNull();
  });
});

/**
 * A project member opening a conversation someone else shared with the
 * project reads it. The transcript's thread id is its DATA key: withholding
 * it to strip the per-message actions drew the read-only pill over an empty
 * conversation, because the transcript then subscribed to nothing.
 */
describe('ChatSurface on a conversation shared with the project', () => {
  const SHARED_THREAD = {
    id: 'thread-shared',
    title: 'Release checklist',
    kind: 'direct' as const,
    projectId: 'project-1',
    sharedWithProject: true,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
    generating: false,
    viewerIsOwner: false,
  };

  const ROWS = toSettledItems([
    {
      id: 'm-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Which files ship in this release?' }],
      sequence: 0,
      status: 'complete',
      createdAt: 1,
    },
    {
      id: 'm-2',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Three files ship: a, b and c.' }],
      sequence: 1,
      status: 'complete',
      createdAt: 2,
    },
  ]);

  beforeEach(() => {
    // Someone else's conversation is never a row of the reader's own list.
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: SHARED_THREAD,
    });
    vi.mocked(useComposerModels).mockReturnValue({
      status: 'ready',
      data: {
        models: [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            providerSlug: 'deepseek',
            credential: { authMethod: 'api-key' as const },
          },
        ],
        voice: { ttsAvailable: true, transcriptionAvailable: false },
      },
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: vi.fn(),
      defer: vi.fn(() => Promise.resolve({ threadId: 't-new' })),
      unbindVideoJobs: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
    });
    // The real hook's contract: a view without a thread id has no rows.
    vi.mocked(useThreadView).mockImplementation((_org, viewedThreadId) =>
      viewedThreadId === undefined
        ? {
            status: 'loading',
            items: [],
            generation: null,
            streamingMessageId: undefined,
            pendingConsumed: false,
          }
        : {
            status: 'ready',
            items: ROWS,
            generation: null,
            streamingMessageId: undefined,
            pendingConsumed: false,
          },
    );
  });

  it('shows the messages under the read-only note', async () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-shared" />);

    expect(
      screen.getByText('Shared with the project — read-only'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Which files ship in this release?'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText('Three files ship: a, b and c.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('What are we working on?')).toBeNull();
  });

  it('offers the reader nothing that writes', async () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-shared" />);

    // The reply's toolbar is up (Copy is a read) before the absences count.
    expect(
      await screen.findByTestId('message-copy-button'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('message-thumbs-up')).toBeNull();
    expect(screen.queryByTestId('message-thumbs-down')).toBeNull();
    expect(screen.queryByTestId('message-fork-button')).toBeNull();
    expect(screen.queryByTestId('message-more-button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
    expect(
      screen.getByRole('textbox', { name: 'Message input' }),
    ).toBeDisabled();
  });

  it('keeps Export and Create task in the conversation menu and leaves Share to the owner', async () => {
    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="thread-shared" />,
    );

    const [menu] = screen.getAllByRole('button', {
      name: 'Conversation actions',
    });
    if (menu === undefined) throw new Error('no conversation menu');
    await user.click(menu);

    expect(
      await screen.findByRole('menuitem', { name: 'Export' }),
    ).toBeInTheDocument();
    // A reader may hand the conversation to a project agent too — without
    // the owner's files, which a task takes only from its creator.
    expect(
      screen.getByRole('menuitem', { name: 'Create task from chat' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Share' })).toBeNull();
  });

  it('puts Create task in the header as its own verb, and the desktop menu does not repeat it', async () => {
    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="thread-shared" />,
    );

    expect(
      screen.getByRole('button', { name: 'Create task' }),
    ).toBeInTheDocument();
    // The phone header's menu comes first and keeps the entry; the desktop
    // header's menu, beside the verb, leaves it out.
    const menus = screen.getAllByRole('button', {
      name: 'Conversation actions',
    });
    const desktop = menus.at(-1);
    if (desktop === undefined || menus.length < 2) {
      throw new Error('expected a phone and a desktop conversation menu');
    }
    await user.click(desktop);
    await screen.findByRole('menuitem', { name: 'Export' });
    expect(
      screen.queryByRole('menuitem', { name: 'Create task from chat' }),
    ).toBeNull();
  });

  it('opens the task dialog from the header verb, loading it on first open', async () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-shared" />);

    expect(screen.queryByTestId('create-task-from-chat')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    expect(
      await screen.findByTestId('create-task-from-chat'),
    ).toHaveTextContent('thread-shared');
  });

  it('starts loading the task dialog when the header verb is pointed at', async () => {
    render(<ChatSurface organizationId="org-1" threadId="thread-shared" />);

    const verb = screen.getByRole('button', { name: 'Create task' });
    fireEvent.pointerEnter(verb);
    fireEvent.click(verb);
    expect(
      await screen.findByTestId('create-task-from-chat'),
    ).toHaveTextContent('thread-shared');
  });

  it('passes an axe audit', async () => {
    const { container } = render(
      <ChatSurface organizationId="org-1" threadId="thread-shared" />,
    );
    await screen.findByTestId('message-copy-button');
    await checkAccessibility(container);
  });
});

/**
 * The reads only a chat's owner may make (CHAT-R2): its live lane, its
 * video-link jobs, its versions, its arena pair, its parked sends and the
 * caller's ratings. A project reader's surface asked for them all, and the
 * lane and the jobs answered 404 — the jobs again and again, under the
 * app's retry policy. The lane and the jobs run for real here, against a
 * stubbed `EventSource` and `fetch`; a reader's view, and one whose
 * ownership has not answered yet, opens neither, and the owner's opens both.
 */
describe('ChatSurface — the reads only the owner makes [CHAT-R2]', () => {
  const THREAD = 'thread-shared';
  const SUMMARY = {
    id: THREAD,
    title: 'Release checklist',
    kind: 'direct' as const,
    projectId: 'project-1',
    sharedWithProject: true,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
    generating: true,
  };
  const ROWS: readonly ChatMessageView[] = [
    {
      id: 'm-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Which files ship in this release?' }],
      sequence: 0,
      status: 'complete',
      createdAt: 1,
    },
    // The owner's turn is still writing its reply.
    {
      id: 'm-2',
      role: 'assistant',
      parts: [],
      sequence: 1,
      status: 'pending',
      createdAt: 2,
    },
  ];

  /** Records the lanes the surface opens; nothing arrives on them. */
  class FakeEventSource {
    static readonly opened: string[] = [];
    constructor(url: string) {
      FakeEventSource.opened.push(url);
    }
    addEventListener() {}
    removeEventListener() {}
    close() {}
  }
  let requested: string[] = [];

  /** The thread ids a read was asked for, over every render. */
  function readsOf(hook: {
    mock: { calls: readonly (readonly unknown[])[] };
  }): unknown[] {
    return hook.mock.calls.map((call) => call[1]);
  }
  const jobsRequests = () =>
    requested.filter((url) => url.startsWith('/api/app/video-links/'));
  /** The roles of the rows the transcript draws, top to bottom. */
  const drawnRoles = () =>
    screen
      .queryAllByTestId('chat-message')
      .map((row) => row.getAttribute('data-message-role'));

  beforeEach(async () => {
    const actualBackend = await vi.importActual<
      typeof import('../data/chat-backend')
    >('../data/chat-backend');
    const actualView = await vi.importActual<
      typeof import('../hooks/use-thread-view')
    >('../hooks/use-thread-view');
    const actualJobs = await vi.importActual<
      typeof import('../hooks/use-chat-video-links')
    >('../hooks/use-chat-video-links');
    vi.mocked(useThreadView).mockImplementation(actualView.useThreadView);
    vi.mocked(useChatGeneration).mockImplementation(
      actualBackend.useChatGeneration,
    );
    vi.mocked(useChatVideoLinks).mockImplementation(
      actualJobs.useChatVideoLinks,
    );
    vi.mocked(useChatQueryClient).mockReturnValue(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    );
    vi.mocked(useChatMessages).mockReturnValue({ status: 'ready', data: ROWS });
    for (const hook of [
      useThreadBranches,
      useArenaPair,
      useThreadFeedback,
      useChatGeneration,
      DeferredSendTray,
    ]) {
      vi.mocked(hook).mockClear();
    }
    FakeEventSource.opened.length = 0;
    vi.stubGlobal('EventSource', FakeEventSource);
    requested = [];
    vi.spyOn(window, 'fetch').mockImplementation(async (input) => {
      requested.push(
        typeof input === 'string'
          ? input
          : input instanceof Request
            ? input.url
            : input.href,
      );
      return new Response(JSON.stringify({ jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(window.fetch).mockRestore();
    vi.mocked(useChatVideoLinks).mockImplementation(() => videoLinksState);
    vi.mocked(useChatQueryClient).mockImplementation(() => ({}) as never);
    vi.mocked(useChatMessages).mockImplementation(() => ({
      status: 'unavailable' as const,
    }));
  });

  function expectNoOwnerReads() {
    expect(FakeEventSource.opened).toEqual([]);
    expect(jobsRequests()).toEqual([]);
    for (const hook of [
      useThreadBranches,
      useArenaPair,
      useThreadFeedback,
      useChatGeneration,
    ]) {
      expect(readsOf(vi.mocked(hook))).not.toHaveLength(0);
      expect(readsOf(vi.mocked(hook))).not.toContain(THREAD);
    }
    expect(DeferredSendTray).not.toHaveBeenCalled();
  }

  it('opens no lane and reads no jobs for a project reader, and shows the conversation without the running reply', async () => {
    // Someone else's conversation is never a row of the reader's own list.
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: { ...SUMMARY, viewerIsOwner: false },
    });

    render(<ChatSurface organizationId="org-1" threadId={THREAD} />);

    expect(
      await screen.findByText('Which files ship in this release?'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Shared with the project — read-only'),
    ).toBeInTheDocument();
    // The reply the owner's turn is still writing is left out: neither
    // half-written nor a thinking bubble.
    expect(drawnRoles()).toEqual(['user']);
    expectNoOwnerReads();
  });

  it('makes none of them while the ownership has not answered', async () => {
    vi.mocked(useChatThreads).mockReturnValue({ status: 'loading' });
    vi.mocked(useChatThread).mockReturnValue({ status: 'loading' });

    render(<ChatSurface organizationId="org-1" threadId={THREAD} />);

    // Whose it is and whether it is archived decide what its messages offer,
    // so the conversation waits for that answer behind its mask.
    expect(
      await screen.findByRole('status', { name: /loading conversation/i }),
    ).toBeInTheDocument();
    expect(drawnRoles()).toEqual([]);
    expectNoOwnerReads();
  });

  it.each([
    ['their own list holds it', true],
    ['its summary says so, the list not holding it', false],
  ])(
    'opens the lane and reads the jobs for the owner — %s',
    async (_label, listed) => {
      vi.mocked(useChatThreads).mockReturnValue({
        status: 'ready',
        data: listed ? [{ ...SUMMARY, viewerIsOwner: true }] : [],
      });
      vi.mocked(useChatThread).mockReturnValue({
        status: 'ready',
        data: { ...SUMMARY, viewerIsOwner: true },
      });

      render(<ChatSurface organizationId="org-1" threadId={THREAD} />);

      await waitFor(() => {
        expect(jobsRequests()).toEqual([
          `/api/app/video-links/thread/${THREAD}?orgId=org-1`,
        ]);
      });
      expect(FakeEventSource.opened).toEqual([
        expect.stringContaining(`/chat/threads/${THREAD}/stream`),
      ]);
      // The owner follows the turn: its running reply is drawn.
      expect(drawnRoles()).toEqual(['user', 'assistant']);
      for (const hook of [
        useThreadBranches,
        useArenaPair,
        useThreadFeedback,
        useChatGeneration,
      ]) {
        expect(readsOf(vi.mocked(hook))).toContain(THREAD);
      }
      expect(vi.mocked(DeferredSendTray).mock.calls.at(-1)?.[0]).toMatchObject({
        threadId: THREAD,
      });
    },
  );
});

describe('ChatSurface — the skills a conversation uses [CHAT-R29]', () => {
  const MODEL = {
    id: 'deepseek-v4-flash',
    label: 'deepseek-v4-flash',
    providerSlug: 'deepseek',
    credential: { authMethod: 'api-key' as const },
  };
  const READY_MODELS = {
    status: 'ready' as const,
    data: {
      models: [MODEL],
      voice: { ttsAvailable: false, transcriptionAvailable: false },
    },
  };

  it('shows the skills the conversation uses, and saves a change on it', async () => {
    vi.mocked(useComposerModels).mockReturnValue(READY_MODELS);
    vi.mocked(useComposerSkills).mockReturnValue({
      enabled: true,
      skills: [{ slug: 'docx' }, { slug: 'pdf' }],
    });
    const save = vi.fn();
    vi.mocked(useConversationSkills).mockReturnValue({ save });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: () => Promise.reject(new Error('unavailable')),
      defer: () => Promise.reject(new Error('unavailable')),
      unbindVideoJobs: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    } as never);
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    } as never);
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [
        {
          id: 't1',
          kind: 'direct',
          archived: false,
          createdAt: 0,
          updatedAt: 0,
          generating: false,
          viewerIsOwner: true,
          capabilities: { skills: ['docx'], connectors: [] },
        },
      ],
    });

    const { user } = render(
      <ChatSurface organizationId="org-1" threadId="t1" />,
    );
    // The trigger says how many skills the conversation reads.
    await user.click(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills, 1 skill',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: /Skills/ }));

    expect(
      screen.getByRole('menuitemcheckbox', { name: 'docx' }),
    ).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'pdf' }));
    expect(save).toHaveBeenCalledWith('t1', ['docx', 'pdf']);
  });

  it('reads the skills of a chat the list does not hold from the chat itself', async () => {
    vi.mocked(useComposerModels).mockReturnValue(READY_MODELS);
    vi.mocked(useComposerSkills).mockReturnValue({
      enabled: true,
      skills: [{ slug: 'docx' }, { slug: 'pdf' }],
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: () => Promise.reject(new Error('unavailable')),
      defer: () => Promise.reject(new Error('unavailable')),
      unbindVideoJobs: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    } as never);
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    } as never);
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useChatThread).mockReturnValue({
      status: 'ready',
      data: {
        id: 't1',
        kind: 'direct',
        archived: false,
        createdAt: 0,
        updatedAt: 0,
        generating: false,
        viewerIsOwner: true,
        capabilities: { skills: ['pdf'], connectors: [] },
      },
    } as never);

    render(<ChatSurface organizationId="org-1" threadId="t1" />);

    expect(
      await screen.findByRole('button', {
        name: 'Choose model, reasoning effort and skills, 1 skill',
      }),
    ).toBeInTheDocument();
  });

  it('does not carry one chat’s skills into the next while its row loads', async () => {
    vi.mocked(useComposerModels).mockReturnValue(READY_MODELS);
    vi.mocked(useComposerSkills).mockReturnValue({
      enabled: true,
      skills: [{ slug: 'docx' }],
    });
    vi.mocked(useChatThreads).mockReturnValue({
      status: 'ready',
      data: [
        {
          id: 't1',
          kind: 'direct',
          archived: false,
          createdAt: 0,
          updatedAt: 0,
          generating: false,
          viewerIsOwner: true,
          capabilities: { skills: ['docx'], connectors: [] },
        },
      ],
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: () => Promise.reject(new Error('unavailable')),
      defer: () => Promise.reject(new Error('unavailable')),
      unbindVideoJobs: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    } as never);
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    } as never);
    vi.mocked(useChatThread).mockReturnValue({ status: 'loading' } as never);

    const { rerender } = render(
      <ChatSurface organizationId="org-1" threadId="t1" />,
    );
    expect(
      await screen.findByRole('button', {
        name: 'Choose model, reasoning effort and skills, 1 skill',
      }),
    ).toBeInTheDocument();

    rerender(<ChatSurface organizationId="org-1" threadId="t2" />);

    expect(
      await screen.findByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    ).toBeInTheDocument();
  });

  it('starts a comparison from a new chat with the skills chosen for it', async () => {
    vi.mocked(useComposerModels).mockReturnValue({
      ...READY_MODELS,
      data: {
        ...READY_MODELS.data,
        models: [
          MODEL,
          { ...MODEL, id: 'deepseek-v4-pro', label: 'deepseek-v4-pro' },
        ],
      },
    });
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useComposerSkills).mockReturnValue({
      enabled: true,
      skills: [{ slug: 'xlsx' }],
    });
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start: () => Promise.reject(new Error('unavailable')),
      defer: () => Promise.reject(new Error('unavailable')),
      unbindVideoJobs: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    } as never);
    vi.mocked(useThreadView).mockReturnValue({
      status: 'ready',
      items: [],
      generation: null,
      streamingMessageId: undefined,
      pendingConsumed: false,
    } as never);

    const { user } = render(<ChatSurface organizationId="org-1" />);
    await user.click(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: /Skills/ }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'xlsx' }));
    await user.keyboard('{Escape}{Escape}');
    await user.click(screen.getByRole('button', { name: 'Open chat menu' }));
    await user.click(
      screen.getByRole('menuitemcheckbox', { name: 'Arena Mode' }),
    );

    await waitFor(() => {
      expect(arenaCreateThread).toHaveBeenCalled();
    });
    expect(arenaCreateThread.mock.calls[0]?.[2]).toEqual(['xlsx']);
  });

  it('starts a new chat with the skills chosen for it', async () => {
    vi.mocked(useComposerModels).mockReturnValue(READY_MODELS);
    vi.mocked(useChatThreads).mockReturnValue({ status: 'ready', data: [] });
    vi.mocked(useComposerSkills).mockReturnValue({
      enabled: true,
      skills: [{ slug: 'xlsx' }],
    });
    const save = vi.fn();
    vi.mocked(useConversationSkills).mockReturnValue({ save });
    const start = vi.fn(() =>
      Promise.resolve({
        threadId: 't-new',
        boundVideoJobIds: [],
        outcome: new Promise<never>(() => {}),
      }),
    );
    vi.mocked(useChatSend).mockReturnValue({
      available: true,
      start,
      defer: () => Promise.reject(new Error('unavailable')),
      unbindVideoJobs: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    } as never);

    const { user } = render(<ChatSurface organizationId="org-1" />);
    await user.click(
      screen.getByRole('button', {
        name: 'Choose model, reasoning effort and skills',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: /Skills/ }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'xlsx' }));
    await user.keyboard('{Escape}{Escape}');
    // No conversation yet: nothing to save on until the first message.
    expect(save).not.toHaveBeenCalled();

    await user.type(
      screen.getByRole('textbox', { name: 'Message input' }),
      'Monthly revenue{Enter}',
    );
    await waitFor(() => {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ skills: ['xlsx'] }),
      );
    });
  });
});
