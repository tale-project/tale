import type { Sql, TransactionSql } from 'postgres';

import type { Automation } from '../../../lib/engine/core/types.ts';
import {
  parseRunStarter,
  runStarterUserId,
} from '../../../lib/shared/run-starter.ts';
import { findOrganizationMember, isAdminRole } from '../../auth/membership.ts';

/**
 * Whose connection an automation may use.
 *
 * A member's own connection — the NAS login they saved under Documents — is a
 * secret that was given to Tale for that member, not for whoever may author an
 * automation. A step that reads a server with a named member's connection
 * therefore runs only when that member, or an owner or admin, set the
 * automation up: saved the version that runs, and named the member in the
 * trigger that starts it. This module is the one place that says so: which
 * steps borrow a member's connection, who may name whom, and the sentence a
 * refusal carries. The doors that decide (the template's create, the
 * trigger's save, and the step itself at run time) each ask it.
 */

/** The steps that act with a named member's OWN connection. Every action of
 * a connector that takes a `member` and opens that member's saved login is
 * here, and a test holds the list to the connector's manifest. */
export const MEMBER_CONNECTION_STEPS: ReadonlySet<string> = new Set([
  'folder-projects.preview',
  'folder-projects.sync',
]);

/** The rule, in the words every refusal of it starts from. */
export const OWN_CONNECTION_SENTENCE =
  "A person's own NAS connection is used only by automations that person, or an admin, has set up.";

/** Whether a document has a step that acts with a named member's connection. */
export function usesMemberConnection(
  document: Pick<Automation, 'nodes'>,
): boolean {
  return (
    Array.isArray(document.nodes) &&
    document.nodes.some((node) => MEMBER_CONNECTION_STEPS.has(node.type))
  );
}

/** Whether a person with this role, who is `userId`, may name `member`: the
 * member themselves, or an owner or admin. */
export function mayNameMemberAs(
  person: { userId: string; role: string },
  member: string,
): boolean {
  return person.userId === member || isAdminRole(person.role);
}

/**
 * Whether the person behind `actor` may name `member` in this organization.
 * `actor` is how a definition write or a run names who did it: a bare user id,
 * `user:<id>` or `api-key:<id>`. A value that names nobody (`system:…`, a
 * trigger, nothing readable), a person who has left the organization and one
 * whose seat is disabled may name no one.
 */
export async function mayNameMember(
  db: Sql | TransactionSql,
  args: { organizationId: string; actor: string; member: string },
): Promise<boolean> {
  const userId = runStarterUserId(args.actor);
  if (userId === null) return false;
  const seat = await findOrganizationMember(db, args.organizationId, userId);
  if (seat === null || seat.role === 'disabled') return false;
  return mayNameMemberAs({ userId, role: seat.role }, args.member);
}

/** The member a trigger's fixed input names, or null when it names none. */
export function memberNamedBy(input: unknown): string | null {
  if (input === null || typeof input !== 'object') return null;
  const named: unknown = Reflect.get(input, 'member');
  if (typeof named !== 'string') return null;
  const member = named.trim();
  return member === '' ? null : member;
}

/** The documents an automation's trigger may start: its newest version and
 * its deployed one. */
async function liveDocuments(
  db: Sql | TransactionSql,
  organizationId: string,
  name: string,
): Promise<Array<Pick<Automation, 'nodes'>>> {
  const rows = await db<{ document: Pick<Automation, 'nodes'> }[]>`
    SELECT document FROM app.automations
    WHERE org_id = ${organizationId} AND name = ${name}
      AND (
        version = (
          SELECT max(version) FROM app.automations
          WHERE org_id = ${organizationId} AND name = ${name}
        )
        OR version = (
          SELECT version FROM app.automation_deployments
          WHERE org_id = ${organizationId} AND name = ${name}
        )
      )
  `;
  return rows.map((row) => row.document);
}

/**
 * The sentence that refuses a trigger save, or null when it is allowed: the
 * save names a member in the trigger's fixed input that the stored trigger did
 * not name, the automation has a step that acts with that member's own
 * connection, and the person saving is neither the member nor an owner or
 * admin. A save that leaves the member as it was, or names none, changes whose
 * connection runs nothing and is never asked. The write origin is not a
 * person for a platform write, which therefore cannot name anyone.
 */
export async function triggerMemberRefusal(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    name: string;
    actor: string;
    next: unknown;
    previous: unknown;
  },
): Promise<string | null> {
  const member = memberNamedBy(args.next);
  if (member === null || member === memberNamedBy(args.previous)) return null;
  const documents = await liveDocuments(db, args.organizationId, args.name);
  if (!documents.some(usesMemberConnection)) return null;
  const allowed = await mayNameMember(db, {
    organizationId: args.organizationId,
    actor: args.actor,
    member,
  });
  return allowed
    ? null
    : `${OWN_CONNECTION_SENTENCE} Only that member, or an owner or admin, can name them in this trigger.`;
}

/**
 * Who answers for the member a trigger's fixed input names once a save is
 * written, which the row keeps (`member_named_by`) for the run to ask.
 *
 * The person who saves a member the trigger did not name is that member's
 * namer, whoever they are: the save asks nothing of an automation none of
 * whose live versions has a step that acts with a member's connection, so it
 * cannot be the only place that answers, and the run asks later whether the
 * namer may name them (`mayRunUseConnectionOf`). The same member saved again
 * leaves the namer as recorded while that person may still name them, so that
 * a developer who edits the base folder answers for nothing and an admin who
 * moves the schedule of the member's own pass does not become the one the
 * member's connection depends on. When the one recorded can no longer name
 * them (nobody was recorded, a person who may not, one who left), the member
 * or an owner or admin who saves it takes the naming over: that is how a
 * refused automation is made lendable again. A trigger that names no member
 * has no namer.
 */
export async function triggerMemberNamer(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    actor: string;
    next: unknown;
    previous: unknown;
    /** The namer the row has now; null when it has none. */
    recorded: string | null;
  },
): Promise<string | null> {
  const member = memberNamedBy(args.next);
  if (member === null) return null;
  if (member !== memberNamedBy(args.previous)) return args.actor;
  if (
    args.recorded !== null &&
    (await mayNameMember(db, {
      organizationId: args.organizationId,
      actor: args.recorded,
      member,
    }))
  ) {
    return args.recorded;
  }
  const mayTakeOver = await mayNameMember(db, {
    organizationId: args.organizationId,
    actor: args.actor,
    member,
  });
  return mayTakeOver ? args.actor : args.recorded;
}

/** Who saved one version of an automation, as the version records it
 * (`created_by`: a user id, `api-key:<id>` or `system:<what>`); null when
 * there is no such version. */
async function versionAuthor(
  db: Sql | TransactionSql,
  args: { organizationId: string; name: string; version: number },
): Promise<string | null> {
  const rows = await db<{ createdBy: string }[]>`
    SELECT created_by AS "createdBy" FROM app.automations
    WHERE org_id = ${args.organizationId} AND name = ${args.name}
      AND version = ${args.version}
  `;
  return rows[0]?.createdBy ?? null;
}

/** Whether the trigger that started a run may lend `member`'s connection.
 * When its fixed input names that member, the person who last named them
 * answers: the member, or an owner or admin. A member the trigger does not
 * name came from the version's own document, which its author vouched for. A
 * trigger nobody was recorded for, or one that is gone, lends nothing. */
async function triggerMayLend(
  db: Sql | TransactionSql,
  args: { organizationId: string; triggerId: string; member: string },
): Promise<boolean> {
  const rows = await db<{ input: unknown; namedBy: string | null }[]>`
    SELECT run_input AS input, member_named_by AS "namedBy"
    FROM app.automation_triggers
    WHERE org_id = ${args.organizationId} AND id = ${args.triggerId}
  `;
  const trigger = rows[0];
  if (trigger === undefined) return false;
  if (memberNamedBy(trigger.input) !== args.member) return true;
  return (
    trigger.namedBy !== null &&
    (await mayNameMember(db, {
      organizationId: args.organizationId,
      actor: trigger.namedBy,
      member: args.member,
    }))
  );
}

/**
 * Whether a run may use `member`'s own connection: the run is a version that
 * the member, or an owner or admin, saved, and — when a person started it,
 * which chooses its input — that person is the member or an owner or admin.
 * A step that sits in a subautomation runs inside the run's own, whose nodes
 * its caller's input and the document it names decide, so each subautomation
 * the run walked to reach the step (`documents`, outermost first) must have
 * been saved by one of them as well: the version that runs vouches for what it
 * says, not for a document somebody else may save under the name it calls.
 * A run a trigger started has its member from the trigger's fixed input, so
 * the person who named the member there answers too, whatever the order in
 * which versions were saved and put live. One the project's dispatch started,
 * or that names no starter, is nobody's to lend with. A version or a namer
 * nobody can be named for (a platform write, a deleted account) lends
 * nothing: the answer is never "allowed" for want of a person.
 */
export async function mayRunUseConnectionOf(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    run: { name: string; version: number; startedBy: string };
    /** The subautomations between the run's own document and the step. */
    documents?: ReadonlyArray<{ name: string; version: number }>;
    member: string;
  },
): Promise<boolean> {
  const { organizationId, run, member } = args;
  const starter = parseRunStarter(run.startedBy);
  if (starter.kind === 'user' || starter.kind === 'api-key') {
    if (
      !(await mayNameMember(db, {
        organizationId,
        actor: run.startedBy,
        member,
      }))
    ) {
      return false;
    }
  } else if (starter.kind !== 'trigger') {
    return false;
  }
  for (const document of [
    { name: run.name, version: run.version },
    ...(args.documents ?? []),
  ]) {
    const author = await versionAuthor(db, {
      organizationId,
      name: document.name,
      version: document.version,
    });
    if (
      author === null ||
      !(await mayNameMember(db, { organizationId, actor: author, member }))
    ) {
      return false;
    }
  }
  return starter.kind === 'trigger'
    ? triggerMayLend(db, {
        organizationId,
        triggerId: starter.triggerId,
        member,
      })
    : true;
}
