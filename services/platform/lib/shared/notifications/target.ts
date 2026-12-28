import type { OrgNotificationLink } from '../../../backend/core/notifications/org_notification_link';
import { automationSlugToParam } from '../../automations/slug';
import { isRecord } from '../../utils/type-utils';
import { classifyMessageLink } from './message-link';

/** Same route/params/search descriptor as the bell, serialized for external readers. */
export function notificationTargetPath(target: NotificationTarget): string {
  const pathname = target.to.replace(
    /\$([A-Za-z]+)|\$$/g,
    (_match, name: string | undefined) => {
      const value: unknown = Reflect.get(target.params, name ?? '_splat');
      if (typeof value !== 'string')
        throw new Error('Missing notification route parameter');
      // The catch-all's `_splat` is a path of its own: its slashes stay.
      return name === undefined ? value : encodeURIComponent(value);
    },
  );
  const search = new URLSearchParams();
  if ('search' in target && target.search) {
    for (const [key, value] of Object.entries(target.search))
      if (typeof value === 'string') search.set(key, value);
  }
  return `${pathname}${search.size ? `?${search.toString()}` : ''}`;
}

/**
 * A typed TanStack-Router navigate descriptor for a notification's in-app deep
 * link. `to` is constrained to the routes we actually emit, so each member is
 * validated against the real router wherever the value is spread into `<Link>`
 * or passed to `navigate()`.
 */
export type NotificationTarget =
  | {
      to: '/dashboard/$id/projects/$projectId/tasks';
      params: { id: string; projectId: string };
      search: { task: string };
    }
  // Controlled-document review rows: a project file opens inside its
  // project's Files tab, an org/team document in the knowledge library —
  // `doc` opens the preview so the reviewer reads the frozen artifact
  // immediately.
  | {
      to: '/dashboard/$id/projects/$projectId/files';
      params: { id: string; projectId: string };
      search: { doc: string; folderId?: string };
    }
  | {
      to: '/dashboard/$id/documents';
      params: { id: string };
      search: { doc: string };
    }
  // A project's failing sync: the project's Files tab, where the sync is
  // marked — it has no row in the library listing below.
  | {
      to: '/dashboard/$id/projects/$projectId/files';
      params: { id: string; projectId: string };
    }
  // A cloud-sync failure row: the listing that shows the synced item —
  // its folder, or the root when the item sits at the top level.
  | {
      to: '/dashboard/$id/documents';
      params: { id: string };
      search?: { folderId?: string };
    }
  | {
      to: '/dashboard/$id/chat/$threadId';
      params: { id: string; threadId: string };
    }
  | {
      to: '/dashboard/$id/conversations/$status';
      params: { id: string; status: string };
      search: { conversation: string };
    }
  | {
      to: '/dashboard/$id/settings/governance/logs';
      params: { id: string };
      /** Deep-links to a specific broken audit row (#1845); reveals it in-page. */
      search?: { logId?: string };
    }
  | {
      to: '/dashboard/$id/settings/governance/data-subject-requests';
      params: { id: string };
    }
  // A DSAR alert names one request and the row carries its id, so open it.
  | {
      to: '/dashboard/$id/settings/governance/data-subject-requests/$requestId';
      params: { id: string; requestId: string };
    }
  // The budget editor — where an admin grants the credits a member asked for.
  | {
      to: '/dashboard/$id/settings/governance/policies-limits';
      params: { id: string };
    }
  // The member's API keys — where a key an admin made for them is ended.
  | {
      to: '/dashboard/$id/settings/api/rest';
      params: { id: string };
    }
  // The connected coding agents — where a person sees which of theirs was
  // disconnected and which still work.
  | {
      to: '/dashboard/$id/settings/api/agents';
      params: { id: string };
    }
  // The websites list, filtered to the status the alert is about.
  | {
      to: '/dashboard/$id/websites';
      params: { id: string };
      search?: { status?: string };
    }
  // A page of the organization an automation's message links to
  // (`automation_message`): the catch-all route, which the router resolves
  // to the page itself — concrete routes always win over it.
  | {
      to: '/dashboard/$id/$';
      params: { id: string; _splat: string };
      search: Record<string, string>;
    }
  // An automation run — where an agent's question on a run that works no
  // task is answered, whether or not the run belongs to a project. The row
  // carries the run id and its automation's name.
  | {
      to: '/dashboard/$id/automations/$automationSlug/runs/$runId';
      params: { id: string; automationSlug: string; runId: string };
    }
  // An automation's General tab — its Trigger section shows a schedule that
  // paused itself, the last failure, and the switch that turns it back on.
  | {
      to: '/dashboard/$id/automations/$automationSlug/general';
      params: { id: string; automationSlug: string };
    }
  | {
      to: '/dashboard/$id/settings/governance/security-monitoring';
      params: { id: string };
    }
  // --- Fallbacks (#2377): every notification navigates somewhere sensible so
  // no row is a silently dead, cursor-default line. ---
  // Project Tasks — a personal row that names a project but no specific task.
  | {
      to: '/dashboard/$id/projects/$projectId/tasks';
      params: { id: string; projectId: string };
    }
  // Governance overview — landing for a security org alert with no more
  // specific link (the security/audit/DSAR pages all live under Governance).
  | {
      to: '/dashboard/$id/settings/governance';
      params: { id: string };
    }
  // Org home — last-resort landing for a personal row with no project context
  // (e.g. a digest, or a legacy row written before `projectId` was stored),
  // and for a generic system org alert, which every member sees.
  | {
      to: '/dashboard/$id';
      params: { id: string };
    };

/**
 * The org-alert `link` shape. Declared once in `backend/core` and re-exported
 * here so the producer, the wire contract and this router cannot drift.
 */
export type { OrgNotificationLink };

/**
 * Deep-link target for a PERSONAL notification (`userNotifications`). Task-bound
 * types route to the task inside its project; chat mentions route to their
 * thread; an agent's question on a run that works no task opens the run, where
 * it is answered; a row that names a project but no task or run opens the
 * project (including legacy discussion-mention rows — their route is gone);
 * anything else falls back to the org home. Always returns a target — a
 * personal row is never a dead, unclickable line (#2377).
 */
export function personalNotificationTarget(args: {
  organizationId: string;
  taskId: string | undefined;
  params: unknown;
}): NotificationTarget {
  const id = args.organizationId;
  const params = isRecord(args.params) ? args.params : undefined;
  const projectId =
    typeof params?.projectId === 'string' ? params.projectId : undefined;
  const threadId =
    typeof params?.threadId === 'string' ? params.threadId : undefined;
  const conversationId =
    typeof params?.conversationId === 'string'
      ? params.conversationId
      : undefined;

  // An automation's message (`automation_message`) opens the page of the
  // organization its step linked to. A link to the web opens beside the
  // row, from the bell's own action. Mirrors `buildPersonalNotificationUrl`.
  const link = classifyMessageLink(params?.link, id);
  if (link?.kind === 'app' && link.splat !== '') {
    return {
      to: '/dashboard/$id/$',
      params: { id, _splat: link.splat },
      search: link.search,
    };
  }

  // A conversation notification (inbound message / assignment) opens the thread
  // in the Inbox. The stamped `conversationStatus` doubles as the `$status` URL
  // segment — the DB status enum matches the route's valid statuses — defaulting
  // to `open`. Mirrors `buildPersonalNotificationUrl` in the email path.
  if (conversationId) {
    const status =
      typeof params?.conversationStatus === 'string' &&
      params.conversationStatus
        ? params.conversationStatus
        : 'open';
    return {
      to: '/dashboard/$id/conversations/$status',
      params: { id, status },
      search: { conversation: conversationId },
    };
  }

  if (params?.chat === true && threadId) {
    return {
      to: '/dashboard/$id/chat/$threadId',
      params: { id, threadId },
    };
  }

  // Document-review rows (document_review_requested/resolved) carry the
  // document id; project files land in their Files tab, library documents in
  // the org-wide list — both with the preview opened.
  const documentId =
    typeof params?.documentId === 'string' ? params.documentId : undefined;
  if (documentId && projectId) {
    const folderId =
      typeof params?.folderId === 'string' ? params.folderId : undefined;
    return {
      to: '/dashboard/$id/projects/$projectId/files',
      params: { id, projectId },
      search: { doc: documentId, ...(folderId ? { folderId } : {}) },
    };
  }
  if (documentId) {
    return {
      to: '/dashboard/$id/documents',
      params: { id },
      search: { doc: documentId },
    };
  }

  // A cloud-sync failure row (`cloud_sync_failed`) names its config and the
  // hub folder whose listing shows the synced item; the root listing when
  // the item has no parent. A project's sync has no row in the library: its
  // Files tab marks it, and is where the row opens. Mirrors
  // `buildPersonalNotificationUrl`.
  if (typeof params?.syncConfigId === 'string') {
    if (projectId !== undefined) {
      return {
        to: '/dashboard/$id/projects/$projectId/files',
        params: { id, projectId },
      };
    }
    const hubFolderId =
      typeof params.hubFolderId === 'string' ? params.hubFolderId : undefined;
    return hubFolderId === undefined
      ? { to: '/dashboard/$id/documents', params: { id } }
      : {
          to: '/dashboard/$id/documents',
          params: { id },
          search: { folderId: hubFolderId },
        };
  }

  // A credit request (`usage_credits_requested`) opens the budget rules,
  // where an admin raises the limit. Mirrors `buildPersonalNotificationUrl`.
  if (params?.budgets === true) {
    return {
      to: '/dashboard/$id/settings/governance/policies-limits',
      params: { id },
    };
  }

  // An API key an Owner or Admin made for the member (`api_key_created`)
  // opens their API keys, where it is listed and revoked. Mirrors
  // `buildPersonalNotificationUrl`.
  if (params?.apiKeys === true) {
    return { to: '/dashboard/$id/settings/api/rest', params: { id } };
  }

  // A coding agent disconnected by something other than the member
  // (`agent_connection_ended`) opens the connected agents, where they see
  // which of theirs was disconnected and which still work. Mirrors
  // `buildPersonalNotificationUrl`.
  if (params?.agentConnections === true) {
    return { to: '/dashboard/$id/settings/api/agents', params: { id } };
  }

  // A paused schedule (`automation_failed`) opens its automation's General
  // tab, where the trigger is turned back on. Mirrors
  // `buildPersonalNotificationUrl`.
  if (params?.trigger === true && typeof params.name === 'string') {
    return {
      to: '/dashboard/$id/automations/$automationSlug/general',
      params: { id, automationSlug: automationSlugToParam(params.name) },
    };
  }

  if (args.taskId && projectId) {
    return {
      to: '/dashboard/$id/projects/$projectId/tasks',
      params: { id, projectId },
      search: { task: args.taskId },
    };
  }

  // An agent's question on a run that works no task is answered on the run,
  // whether or not the run belongs to a project: the project's board has no
  // answer card. Needs BOTH keys — no other personal row carries the pair, so
  // this cannot swallow another type's row. Mirrors
  // `buildPersonalNotificationUrl`.
  const runId = typeof params?.runId === 'string' ? params.runId : undefined;
  const automationName =
    typeof params?.name === 'string' ? params.name : undefined;
  if (runId && automationName) {
    return {
      to: '/dashboard/$id/automations/$automationSlug/runs/$runId',
      params: {
        id,
        automationSlug: automationSlugToParam(automationName),
        runId,
      },
    };
  }

  if (projectId) {
    return {
      to: '/dashboard/$id/projects/$projectId/tasks',
      params: { id, projectId },
    };
  }

  return { to: '/dashboard/$id', params: { id } };
}

/**
 * Deep-link target for an ORG notification. A stored `link` routes to its
 * specific page; a linkless row (legacy or generic automation/system alert) falls
 * back by `category` to a page its whole audience may open — security alerts,
 * which only admins see, land on Governance; everything else, which the whole
 * organization sees, on the organization's home (Automations is only for
 * Owners, Admins and Developers). Always returns a target, so an org row is
 * never a dead, unclickable line (#2377).
 */
function categoryLanding(
  id: string,
  category: 'security' | 'system',
): NotificationTarget {
  return category === 'security'
    ? { to: '/dashboard/$id/settings/governance', params: { id } }
    : { to: '/dashboard/$id', params: { id } };
}

export function orgNotificationTarget(
  organizationId: string,
  link: OrgNotificationLink | undefined,
  category: 'security' | 'system',
): NotificationTarget {
  const id = organizationId;
  if (!link) return categoryLanding(id, category);
  switch (link.kind) {
    case 'budgets':
      return {
        to: '/dashboard/$id/settings/governance/policies-limits',
        params: { id },
      };
    case 'websites':
      return {
        to: '/dashboard/$id/websites',
        params: { id },
        search: { status: 'error' },
      };
    case 'audit-logs':
      return link.logId
        ? {
            to: '/dashboard/$id/settings/governance/logs',
            params: { id },
            search: { logId: link.logId },
          }
        : { to: '/dashboard/$id/settings/governance/logs', params: { id } };
    case 'dsar':
      return link.requestId
        ? {
            to: '/dashboard/$id/settings/governance/data-subject-requests/$requestId',
            params: { id, requestId: link.requestId },
          }
        : {
            to: '/dashboard/$id/settings/governance/data-subject-requests',
            params: { id },
          };
    case 'security-monitoring':
      return {
        to: '/dashboard/$id/settings/governance/security-monitoring',
        params: { id },
      };
    default: {
      // Exhaustiveness guard — a new `kind` must extend this switch. At
      // RUNTIME this arm is reached only by a stored row from a retired
      // producer, so it lands on the category page. Returning `_exhaustive`
      // handed the link OBJECT back as a target, and a `<Link>` spread with
      // no `to` navigates nowhere.
      const _exhaustive: never = link;
      void _exhaustive;
      return categoryLanding(id, category);
    }
  }
}
