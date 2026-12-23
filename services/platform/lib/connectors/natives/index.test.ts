import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setCodeRunner } from '../../engine/core/runner';
import { nodeVmRunner } from '../../engine/runners/node-vm';
import {
  executeConnectorAction,
  loadConnectorCatalog,
  nativeImplIds,
  type CredentialResolver,
} from '../dispatcher';
import {
  NATIVE_IMPL_IDS,
  registerNativeConnectors,
  type MailAttachmentResolver,
  type MailTransport,
  type SandboxScriptRunner,
  type WebdavStore,
  type WorkflowConversationStore,
  type WorkflowDocumentStore,
  type WorkflowFolderProjectsStore,
  type WorkflowKnowledgeSearch,
  type WorkflowNotifyStore,
  type WorkflowTaskStore,
} from './index';
import type { WorkflowAutomationPositions } from './platform-automation';

/**
 * The wiring test: with the natives registered, every one of the six shipped
 * native actions dispatches for real and comes back in the shape its connector
 * declares — so the dispatcher's "this backend is not available in this
 * deployment" refusal can no longer fire for any of them.
 *
 * The shape is compared against the connector's own deterministic mock rather
 * than a copy of it written here: the mock IS the declared output, so a live
 * body that drifts from it fails this test instead of surprising a caller.
 *
 * Nothing here reaches a network, a mail server, or a database — the document
 * store and the mail transport are doubles.
 */

const SYSTEM_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../configs/platform/system',
);

const ORG = 'org_wiring';

/** The six actions, with an input that satisfies each declared schema. */
const NATIVE_ACTIONS: Array<{
  impl: string;
  connector: string;
  action: string;
  input: Record<string, unknown>;
}> = [
  {
    impl: 'imap-smtp.list_messages',
    connector: 'imap-smtp',
    action: 'list_messages',
    input: { mailbox: 'INBOX', limit: 25 },
  },
  {
    impl: 'imap-smtp.get_message',
    connector: 'imap-smtp',
    action: 'get_message',
    input: { uid: '42', mailbox: 'INBOX' },
  },
  {
    impl: 'imap-smtp.send',
    connector: 'imap-smtp',
    action: 'send',
    input: { to: 'person@example.com', subject: 'Hello', text: 'Hi there.' },
  },
  {
    impl: 'webdav.list',
    connector: 'webdav',
    action: 'list',
    input: { path: '/reports' },
  },
  {
    impl: 'webdav.read',
    connector: 'webdav',
    action: 'read',
    input: { path: '/reports/q3.md' },
  },
  {
    impl: 'webdav.write',
    connector: 'webdav',
    action: 'write',
    input: { path: '/reports/summary.md', content: '# Summary' },
  },
  {
    impl: 'webdav.delete',
    connector: 'webdav',
    action: 'delete',
    input: { path: '/reports/old.md' },
  },
  {
    impl: 'sandbox.run_script',
    connector: 'sandbox',
    action: 'run_script',
    input: { skill: 'document-verify', entry: 'scripts/run_batch.py' },
  },
  {
    impl: 'task.upsert',
    connector: 'task',
    action: 'upsert',
    input: {
      projectId: 'proj_1',
      externalSystem: 'github',
      externalId: 'owner/repo#1',
      title: 'Issue',
    },
  },
  {
    impl: 'task.get',
    connector: 'task',
    action: 'get',
    input: { taskId: 'tsk_1' },
  },
  {
    impl: 'automation.read_position',
    connector: 'automation',
    action: 'read_position',
    input: { key: 'window' },
  },
  {
    impl: 'automation.save_position',
    connector: 'automation',
    action: 'save_position',
    input: { key: 'window', value: { until: 1791000000000 }, revision: '0' },
  },
  {
    impl: 'task.update_status',
    connector: 'task',
    action: 'update_status',
    input: { taskId: 'tsk_1', status: 'in_progress' },
  },
  {
    impl: 'task.comment',
    connector: 'task',
    action: 'comment',
    input: { taskId: 'tsk_1', body: 'Prepared the return.' },
  },
  {
    impl: 'task.list_comments',
    connector: 'task',
    action: 'list_comments',
    input: { taskId: 'tsk_1', authorTypes: ['user'], limit: 20 },
  },
  {
    impl: 'task.start_agent',
    connector: 'task',
    action: 'start_agent',
    input: {
      taskId: 'tsk_1',
      feedback: 'Scheduled occurrence 2026-09-30 09:00 Europe/Zurich.',
    },
  },
  {
    impl: 'task.get_import_cursor',
    connector: 'task',
    action: 'get_import_cursor',
    input: { projectId: 'proj_1', externalSystem: 'github', source: 'o/r' },
  },
  {
    impl: 'task.save_import_cursor',
    connector: 'task',
    action: 'save_import_cursor',
    input: {
      projectId: 'proj_1',
      externalSystem: 'github',
      source: 'o/r',
      revision: '1',
      next: '',
    },
  },
  {
    impl: 'document.list',
    connector: 'document',
    action: 'list',
    input: { folderId: 'fld_1' },
  },
  {
    impl: 'document.create',
    connector: 'document',
    action: 'create',
    input: {
      folderId: 'fld_1',
      name: 'return.xml',
      storageId: 'blob_1',
      contentType: 'application/xml',
    },
  },
  {
    impl: 'conversation.sync_mailbox',
    connector: 'conversation',
    action: 'sync_mailbox',
    input: { connectorSlug: 'imap-smtp', limit: 25 },
  },
  {
    impl: 'conversation.list_mailbox_messages',
    connector: 'conversation',
    action: 'list_mailbox_messages',
    input: { connectorSlug: 'imap-smtp', limit: 25 },
  },
  {
    impl: 'conversation.list_untriaged',
    connector: 'conversation',
    action: 'list_untriaged',
    input: { connectorSlug: 'gmail', limit: 25 },
  },
  {
    impl: 'conversation.record_triage',
    connector: 'conversation',
    action: 'record_triage',
    input: {
      verdicts: [
        { conversationId: 'conv_mock', action: 'reply', priority: 'high' },
      ],
    },
  },
  {
    impl: 'conversation.ingest_emails',
    connector: 'conversation',
    action: 'ingest_emails',
    input: {
      connectorSlug: 'gmail',
      emails: [
        {
          messageId: 'msg-1',
          from: [{ address: 'a@b.com' }],
          to: [{ address: 'you@example.com' }],
          subject: 'Hi',
          date: '2026-01-01T00:00:00Z',
        },
      ],
    },
  },
  {
    impl: 'conversation.ingest_sent_emails',
    connector: 'conversation',
    action: 'ingest_sent_emails',
    input: {
      connectorSlug: 'imap-smtp',
      emails: [
        {
          messageId: 'msg-2',
          from: [{ address: 'you@example.com' }],
          to: [{ address: 'a@b.com' }],
          subject: 'Re: Hi',
          date: '2026-01-01T00:00:00Z',
          direction: 'outbound',
        },
      ],
    },
  },
  {
    impl: 'conversation.query_sync_cursor',
    connector: 'conversation',
    action: 'query_sync_cursor',
    input: { connectorSlug: 'gmail', direction: 'inbound' },
  },
  {
    impl: 'notify.member',
    connector: 'notify',
    action: 'member',
    input: { to: ['ada@example.com'], title: 'Weekly report ready' },
  },
  {
    impl: 'folder-projects.preview',
    connector: 'folder-projects',
    action: 'preview',
    input: { member: 'user_ada', baseFolder: '/Clients' },
  },
  {
    impl: 'folder-projects.sync',
    connector: 'folder-projects',
    action: 'sync',
    input: { member: 'user_ada', baseFolder: '/Clients' },
  },
];

/** The store double: enough shape for the actions, no Convex. */
const store: WebdavStore = {
  list: () =>
    Promise.resolve({
      entries: [
        { name: 'archive', isDir: true, size: 0 },
        { name: 'notes.md', isDir: false, size: 128 },
      ],
      truncated: false,
    }),
  read: () =>
    Promise.resolve({
      bytes: new TextEncoder().encode('# Q3'),
      contentType: 'text/markdown',
    }),
  write: () => Promise.resolve(),
  remove: () => Promise.resolve(true),
};

/** The mail double: no sockets, no mail libraries loaded. */
const transport: MailTransport = {
  openImap: () =>
    Promise.resolve({
      listMessages: () =>
        Promise.resolve([
          {
            uid: '17',
            from: 'sender@example.com',
            subject: 'Quarterly numbers',
            sentAt: 1_700_000_000_000,
            receivedAt: 1_700_000_060_000,
          },
        ]),
      getMessage: (uid) =>
        Promise.resolve({
          uid,
          messageId: `<mock-${uid}@example.com>`,
          from: [{ address: 'sender@example.com' }],
          to: [{ address: 'you@example.com' }],
          cc: [],
          subject: 'Mock subject',
          date: '1970-01-01T00:00:00.000Z',
          text: 'Mock body',
          flags: [],
          headers: {
            'message-id': `<mock-${uid}@example.com>`,
            'in-reply-to': '<parent@example.com>',
            references: '<parent@example.com>',
          },
        }),
      close: () => Promise.resolve(),
    }),
  openSmtp: () =>
    Promise.resolve({
      send: () => Promise.resolve({ messageId: '<sent-1@example.com>' }),
      close: () => Promise.resolve(),
    }),
};

/** The attachment double: bytes by blob ref, no object store. */
const mailAttachments: MailAttachmentResolver = ({ storageRef }) =>
  Promise.resolve({
    bytes: new TextEncoder().encode(`bytes of ${storageRef}`),
    contentType: 'application/octet-stream',
  });

/** The script-runner double: the declared shape, no sandbox. Mirrors the
 * connector mock's result keys so the live-vs-mock shape comparison holds. */
const scriptRunner: SandboxScriptRunner = ({ skill, entry }) =>
  Promise.resolve({
    ok: true,
    status: 'completed',
    result: {
      status: 'ok',
      verdict: { passed: true, issues: [] },
      period: { label: 'LIVE-PERIOD' },
      report: { n_transactions: 2 },
      history: { warnings: [] },
    },
    files: [
      {
        name: 'return.xml',
        storageId: 'blob_live_return',
        size: 512,
        contentType: 'application/xml',
      },
    ],
    exitCode: 0,
    stdoutPreview: `ran ${skill}/${entry}`,
    stderrPreview: '',
    durationMs: 5,
  });

/** Task and document store doubles — the declared shapes, no Convex. */
const taskStore: WorkflowTaskStore = {
  create: ({ projectId, title }) =>
    Promise.resolve({
      ok: true,
      task: {
        taskId: 'task_created',
        number: 7,
        title,
        url: `/dashboard/org_1/projects/${projectId}/tasks?task=task_created`,
      },
    }),
  upsertIssues: ({ issues }) =>
    Promise.resolve(
      issues.map((issue) => ({
        taskId: 'task_1',
        created: true,
        title: issue.title,
      })),
    ),
  listExternalIssues: () => Promise.resolve({ issues: [], hasMore: false }),
  upsert: ({ title }) =>
    Promise.resolve({ taskId: 'task_1', created: true, title }),
  get: ({ taskId }) =>
    Promise.resolve({
      taskId,
      title: 'Document batch — 2026Q1',
      status: 'todo',
      projectId: 'proj_double',
      externalSystem: 'acme',
      externalId: 'fld_quarter',
      externalUrl: 'fld_setup',
    }),
  list: ({ projectId }) =>
    Promise.resolve({
      ok: true,
      tasks: [
        {
          taskId: 'task_listed',
          number: 3,
          title: 'Draft the launch announcement',
          status: 'todo',
          priority: null,
          assignee: null,
          dueDate: null,
          createdAt: '2026-10-10T08:00:00.000Z',
          url: `/dashboard/org/projects/${projectId}/tasks?task=task_listed`,
        },
      ],
      hasMore: false,
    }),
  updateStatus: () => Promise.resolve({ ok: true }),
  comment: () => Promise.resolve({ messageId: 'msg_1' }),
  listComments: () =>
    Promise.resolve({
      comments: [
        {
          authorType: 'user' as const,
          authorId: 'usr_double',
          body: 'Please re-check page 3.',
          bodyText: 'Please re-check page 3.',
          createdAt: 1_750_000_000_000,
        },
      ],
      truncated: false,
    }),
  startAgent: ({ taskId }) =>
    Promise.resolve({
      started: true,
      runId: 'run_double',
      taskId,
      agentId: 'agent_double',
    }),
  getImportCursor: () =>
    Promise.resolve({
      cursor: '',
      revision: '1',
      batch: 1,
      resumed: false,
      restarted: false,
      passStartedAt: null,
      lastDrainedAt: null,
    }),
  saveImportCursor: ({ next }) =>
    Promise.resolve({
      saved: true,
      drained: next === '',
      batch: 1,
      conflict: false,
      revision: '2',
    }),
  syncIssues: () =>
    Promise.resolve({
      sources: [],
      failed: 0,
      rateLimited: 0,
      created: 0,
      refreshed: 0,
      unchanged: 0,
      skipped: 0,
      closedUpstream: 0,
    }),
};

const documentStore: WorkflowDocumentStore = {
  listFolder: () =>
    Promise.resolve({
      files: [{ name: 'invoice-001.pdf', storageId: 'blob_a' }],
      truncated: false,
    }),
  create: ({ name }) =>
    Promise.resolve({ documentId: `doc_${name.length}`, action: 'created' }),
};

const knowledgeStore: WorkflowKnowledgeSearch = {
  search: ({ query }) =>
    Promise.resolve({
      ok: true,
      hits: [
        {
          text: `Refunds on annual plans: ${query}`,
          title: 'Refund policy',
          source: 'documents',
          documentId: 'doc_refunds',
          score: 0.031,
          similarity: 0.78,
        },
      ],
    }),
};

const notifyStore: WorkflowNotifyStore = {
  notify: ({ to }) =>
    Promise.resolve({
      ok: true,
      delivered: to.map((recipient, at) => ({
        to: recipient,
        userId: `usr_${at}`,
      })),
      skipped: [],
    }),
};

/** The folder-projects store: two folders under /Clients, Beta's project
 * already there and Acme's not, so a pass has something to make and
 * something to leave. */
const folderProjectsStore: WorkflowFolderProjectsStore = {
  forRun: () =>
    Promise.resolve({
      ok: true,
      run: {
        listFolders: () =>
          Promise.resolve({
            ok: true,
            parentPath: '/Clients',
            baseUrl: 'https://nas.example.com',
            scope: '8d8127cc143d8dca',
            idSupport: 'provided',
            truncated: false,
            folders: [
              {
                name: 'Beta GmbH',
                path: '/Clients/Beta GmbH',
                remoteId: 'oc-fileid:1002',
                externalItemId:
                  'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1002',
              },
              {
                name: 'Acme AG',
                path: '/Clients/Acme AG',
                remoteId: 'oc-fileid:1001',
                externalItemId:
                  'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1001',
              },
            ],
          }),
        mayMemberSync: () => Promise.resolve({ ok: true }),
        checkBaseFolder: () => Promise.resolve({ ok: true }),
        checkFolder: () => Promise.resolve({ ok: true }),
        findProjects: () =>
          Promise.resolve(
            new Map([
              [
                'webdav-folder:8d8127cc143d8dca#oc-fileid%3A1002',
                { id: 'proj_beta', name: 'Beta GmbH', archived: false },
              ],
            ]),
          ),
        createProject: () =>
          Promise.resolve({ ok: true, projectId: 'proj_new' }),
        renameProject: () => Promise.resolve({ ok: true }),
        ensureSync: () => Promise.resolve({ ok: true, status: 'created' }),
        boundProjects: () => Promise.resolve([]),
        archiveProject: () => Promise.resolve({ ok: true }),
      },
    }),
};

/** The position store: nothing saved yet, and every save lands, as the
 * mocks answer. */
const automationPositions: WorkflowAutomationPositions = {
  read: () => Promise.resolve({ value: null, revision: '0' }),
  save: ({ revision }) =>
    Promise.resolve({
      saved: true,
      conflict: false,
      revision: String(Number(revision) + 1),
    }),
};

const conversationStore: WorkflowConversationStore = {
  ingestEmails: () =>
    Promise.resolve({
      created: true,
      processedCount: 1,
      skippedCount: 0,
      conversationIds: ['conv_mock'],
    }),
  ingestSentEmails: () =>
    Promise.resolve({
      created: false,
      processedCount: 1,
      skippedCount: 0,
      conversationIds: ['conv_mock'],
    }),
  draftReply: () => Promise.resolve({ approvalId: 'apr_1', created: true }),
  listUntriagedConversations: () =>
    Promise.resolve({
      conversations: [
        {
          conversationId: 'conv_mock',
          subject: 'Mock subject',
          contact: { name: 'Mock Sender', email: 'sender@example.com' },
          lastInboundAt: '1970-01-01T00:00:01.000Z',
          lastInboundText: 'Mock inbound message.',
          unreadCount: 1,
          assigned: false,
          url: '/dashboard/org/conversations/open?conversation=conv_mock',
        },
      ],
    }),
  recordTriage: ({ verdicts }) =>
    Promise.resolve({ recorded: verdicts.length, prioritized: 0, unknown: [] }),
  querySyncCursor: () => Promise.resolve({ since: null, messageId: null }),
  syncMailbox: () =>
    Promise.resolve({
      listed: 1,
      inbound: {
        created: true,
        processedCount: 1,
        skippedCount: 0,
        conversationIds: ['conv_mock'],
      },
      mailboxes: [
        {
          mailbox: 'default',
          ok: true,
          listed: 1,
          fetched: 1,
          ingested: 1,
          duplicates: 0,
          skipped: 0,
          vanished: 0,
          capped: false,
        },
      ],
    }),
  listMailboxMessages: () =>
    Promise.resolve({
      messages: [
        {
          id: 'mock-1',
          uid: 'mock-1',
          subject: 'Mock message 1',
          from: 'sender1@example.com',
          sentAt: 1000,
          credentialName: 'default',
        },
      ],
    }),
};

const credentials: CredentialResolver = {
  resolve: () =>
    Promise.resolve({
      credentialId: 'cred_1',
      authMethod: 'basic',
      secrets: { username: 'mailbox@example.com', password: 'hunter2' },
    }),
};

/**
 * A value's structure, ignoring the values themselves: `{a: 1}` and `{a: 2}`
 * have the same shape, `{a: 1}` and `{a: '1'}` do not. Arrays are described by
 * their first element, which is what an output signature says too.
 */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.length === 0 ? ['empty'] : [shapeOf(value[0])];
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, shapeOf(entry)]),
    );
  }
  return typeof value;
}

let dispose: () => void;

beforeAll(() => {
  // The mock bodies are JavaScript; the sandbox seam has to be installed for
  // the shape comparison below to run them.
  setCodeRunner(nodeVmRunner());
  loadConnectorCatalog(SYSTEM_ROOT);
});

beforeEach(() => {
  dispose = registerNativeConnectors({
    webdav: store,
    sandboxScripts: scriptRunner,
    tasks: taskStore,
    documents: documentStore,
    conversations: conversationStore,
    knowledge: knowledgeStore,
    folderProjects: folderProjectsStore,
    notify: notifyStore,
    automationPositions,
    mailAttachments,
    mailTransport: transport,
    mailConfig: () => ({
      imap: {
        host: 'mail.example.com',
        port: 993,
        secure: true,
        user: 'mailbox@example.com',
        password: 'hunter2',
      },
      smtp: {
        host: 'mail.example.com',
        port: 587,
        secure: false,
        user: 'mailbox@example.com',
        password: 'hunter2',
      },
      from: 'mailbox@example.com',
      connectTimeoutMs: 1000,
      socketTimeoutMs: 2000,
    }),
  });
});

afterEach(() => {
  dispose();
});

describe('registration', () => {
  it('registers every native backend the shipped catalog declares', () => {
    expect(nativeImplIds()).toEqual(
      expect.arrayContaining([...NATIVE_IMPL_IDS]),
    );
  });

  it('leaves nothing behind when the registration is disposed', () => {
    dispose();
    expect(nativeImplIds()).toEqual([]);
    // Re-register so afterEach's dispose stays a no-op rather than a surprise.
    dispose = registerNativeConnectors({
      webdav: store,
      sandboxScripts: scriptRunner,
      tasks: taskStore,
      documents: documentStore,
      conversations: conversationStore,
      knowledge: knowledgeStore,
      folderProjects: folderProjectsStore,
      notify: notifyStore,
      automationPositions,
      mailAttachments,
      mailTransport: transport,
    });
  });
});

describe('dispatching the shipped native actions', () => {
  it.each(NATIVE_ACTIONS)(
    'runs $impl live and returns the declared shape',
    async ({ connector, action, input }) => {
      const live = await executeConnectorAction({
        connector,
        action,
        input,
        // The workflow caller gates approvals in the executor, so a write
        // action reaches its backend here without a second prompt.
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      });
      const mocked = await executeConnectorAction({
        connector,
        action,
        input,
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
        ctx: { organizationId: ORG },
      });

      expect(live).toMatchObject({ status: 'ok', backend: 'native' });
      expect(mocked).toMatchObject({ status: 'ok', backend: 'mock' });
      if (live.status !== 'ok' || mocked.status !== 'ok') return;
      expect(shapeOf(live.output)).toEqual(shapeOf(mocked.output));
    },
  );

  it('refuses loudly again once the natives are gone', async () => {
    dispose();
    await expect(
      executeConnectorAction({
        connector: 'webdav',
        action: 'read',
        input: { path: '/reports/q3.md' },
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      }),
    ).rejects.toMatchObject({ code: 'NATIVE_IMPL_UNAVAILABLE' });

    dispose = registerNativeConnectors({
      webdav: store,
      sandboxScripts: scriptRunner,
      tasks: taskStore,
      documents: documentStore,
      conversations: conversationStore,
      knowledge: knowledgeStore,
      folderProjects: folderProjectsStore,
      notify: notifyStore,
      automationPositions,
      mailAttachments,
      mailTransport: transport,
    });
  });

  describe('task.update_status offers only the statuses it can honour', () => {
    const move = (status: string) =>
      executeConnectorAction({
        connector: 'task',
        action: 'update_status',
        input: { taskId: 'tsk_1', status },
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      });

    it('refuses `done` on the CONTRACT, before any store is touched', async () => {
      // Completion belongs to the human review gate, so the catalog schema
      // does not list it: the refusal names the values that DO work, and it
      // lands at authoring/dispatch time instead of mid-run.
      await expect(move('done')).rejects.toMatchObject({
        code: 'INPUT_INVALID',
      });
      await expect(move('done')).rejects.toThrow(/in_review/);
    });

    it('lets an automation cancel — abandoning a card is not completing it', async () => {
      expect(await move('cancelled')).toMatchObject({
        status: 'ok',
        backend: 'native',
      });
    });

    it('renders a store refusal CODE as a sentence an operator can act on', async () => {
      const restore = registerNativeConnectors({
        webdav: store,
        sandboxScripts: scriptRunner,
        documents: documentStore,
        conversations: conversationStore,
        knowledge: knowledgeStore,
        folderProjects: folderProjectsStore,
        notify: notifyStore,
        automationPositions,
        mailAttachments,
        mailTransport: transport,
        tasks: {
          ...taskStore,
          updateStatus: () =>
            Promise.resolve({ ok: false, reason: 'TASK_HAS_OPEN_SUBTASKS' }),
        },
      });
      try {
        await expect(move('cancelled')).rejects.toThrow(/open subtasks/);
      } finally {
        restore();
      }
    });
  });

  describe('conversation.ingest_emails re-checks the emails shape at the rim', () => {
    const ingest = (emails: unknown) =>
      executeConnectorAction({
        connector: 'conversation',
        action: 'ingest_emails',
        input: { connectorSlug: 'gmail', emails },
        caller: { kind: 'workflow', runId: 'run_1', nodeId: 'node_1' },
        ctx: { organizationId: ORG, mode: 'live', credentials },
      });

    it('refuses a payload that is neither one email nor a list of them', async () => {
      // The ingest normaliser swallows a non-array as "nothing to do"
      // (processedCount 0), so the coded refusal has to land here.
      await expect(ingest('not-a-list')).rejects.toMatchObject({
        code: 'INPUT_INVALID',
      });
      await expect(ingest(42)).rejects.toMatchObject({ code: 'INPUT_INVALID' });
      await expect(ingest([{ subject: 1 }])).rejects.toMatchObject({
        code: 'INPUT_INVALID',
      });
    });

    it('accepts one email as well as a list — the declared shape', async () => {
      const one = { messageId: 'msg-9', subject: 'Solo' };
      expect(await ingest(one)).toMatchObject({ status: 'ok' });
      expect(await ingest([one])).toMatchObject({ status: 'ok' });
    });
  });
});
