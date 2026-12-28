import { configurationHash } from '@tale/shared/utils/configuration-hash';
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

/**
 * The digest of a trigger's fixed input: the whole of it, whatever order its
 * keys are written in, as it is stored (a value JSON cannot hold is left out
 * the way the database leaves it out). What a person who names a member
 * vouches for is this input, not the member alone: the base folder, the teams
 * and the choice for a gone folder decide what the member's connection reads
 * and for whom, as much as who the member is.
 */
export function fixedInputDigest(input: unknown): string {
  const stored: unknown =
    input === undefined ? null : JSON.parse(JSON.stringify(input));
  return configurationHash(stored);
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
 * save names a member in the trigger's fixed input and changes that input from
 * what is stored (another member, another base folder, other teams, another
 * choice for a gone folder), the automation has a step that acts with that
 * member's own connection, and the person saving is neither the member nor an
 * owner or admin. A save that leaves the input as it was (a new schedule, the
 * trigger switched off or on) or names no member changes what a member's
 * connection reads for nobody and is never asked. The write origin is not a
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
  if (
    member === null ||
    fixedInputDigest(args.next) === fixedInputDigest(args.previous)
  ) {
    return null;
  }
  const documents = await liveDocuments(db, args.organizationId, args.name);
  if (!documents.some(usesMemberConnection)) return null;
  const allowed = await mayNameMember(db, {
    organizationId: args.organizationId,
    actor: args.actor,
    member,
  });
  return allowed
    ? null
    : `${OWN_CONNECTION_SENTENCE} Only that member, or an owner or admin, can change the fixed input of this trigger.`;
}

/** Who vouched for a trigger's member, and for which input. */
export interface MemberNaming {
  /** The person who named the member, as an actor writes itself (a user id,
   * `user:<id>`, `api-key:<id>`); null when nobody did. */
  by: string | null;
  /** The digest of the fixed input they vouched for ({@link fixedInputDigest});
   * null when nobody did. */
  input: string | null;
}

/**
 * Who answers for the member a trigger's fixed input names, and for which
 * input, once a save is written: the row keeps both (`member_named_by` and
 * `member_named_input`) for the run to ask.
 *
 * What a person who names a member vouches for is the whole fixed input,
 * since the base folder, the teams and the choice for a gone folder decide
 * what the member's connection reads and for whom. The person who saves an
 * input that is not the one vouched for (another member, another folder,
 * other teams, or nothing was vouched for yet) answers for it from then on,
 * whoever they are: the save asks nothing of an automation none of whose live
 * versions has a step that acts with a member's connection, so it cannot be
 * the only place that answers, and the run asks later whether the namer may
 * name the member (`connectionRefusalOf`). A developer who edits the base
 * folder of an admin's pass therefore takes the naming from the admin, and the
 * pass stops until the member or an admin saves the trigger again. The same
 * input saved again (a new schedule, the trigger switched on) leaves the
 * naming as it was while the one who made it may still name the member, so
 * that an admin who moves the schedule of the member's own pass does not
 * become the one the member's connection depends on. When the one recorded can
 * no longer name them (a person who may not, one who left), or what is
 * recorded is not what is stored (a write that did not keep it), the member or
 * an owner or admin who saves the trigger takes the naming over: that is how a
 * refused automation is made lendable again. Nobody else is recorded for an
 * input that did not change. A trigger that names no member has no namer.
 */
export async function triggerMemberNamer(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    actor: string;
    next: unknown;
    previous: unknown;
    /** The naming the row has now. */
    recorded: MemberNaming;
  },
): Promise<MemberNaming> {
  const member = memberNamedBy(args.next);
  if (member === null) return { by: null, input: null };
  const input = fixedInputDigest(args.next);
  const { recorded } = args;
  if (
    recorded.by !== null &&
    recorded.input === input &&
    (await mayNameMember(db, {
      organizationId: args.organizationId,
      actor: recorded.by,
      member,
    }))
  ) {
    return { by: recorded.by, input };
  }
  // The input is not the one a person who may still name the member vouched
  // for. Whoever changes what is stored answers for it.
  if (fixedInputDigest(args.previous) !== input) {
    return { by: args.actor, input };
  }
  // The same input as stored, with nobody to answer for it: the member or an
  // owner or admin who saves it takes it over; anyone else leaves it as it is.
  const mayTakeOver = await mayNameMember(db, {
    organizationId: args.organizationId,
    actor: args.actor,
    member,
  });
  return mayTakeOver ? { by: args.actor, input } : recorded;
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
 * When the run's own input names that member, it came from the trigger's fixed
 * input, so the trigger must name them still, with the very input the person
 * who named them vouched for, and that person must still be the member or an
 * owner or admin: a trigger saved since by someone else, or by a write that
 * kept no namer, lends nothing, and neither does one a run was started from
 * and that now names another member. A member the run's input does not name
 * came from the version's own document, which its author vouched for. A
 * trigger nobody was recorded for, or one that is gone, lends nothing. */
async function triggerMayLend(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    triggerId: string;
    member: string;
    runInput: unknown;
  },
): Promise<boolean> {
  if (memberNamedBy(args.runInput) !== args.member) return true;
  const rows = await db<
    { input: unknown; namedBy: string | null; namedInput: string | null }[]
  >`
    SELECT run_input AS input, member_named_by AS "namedBy",
           member_named_input AS "namedInput"
    FROM app.automation_triggers
    WHERE org_id = ${args.organizationId} AND id = ${args.triggerId}
  `;
  const trigger = rows[0];
  if (
    trigger === undefined ||
    memberNamedBy(trigger.input) !== args.member ||
    trigger.namedBy === null ||
    trigger.namedInput !== fixedInputDigest(trigger.input)
  ) {
    return false;
  }
  return await mayNameMember(db, {
    organizationId: args.organizationId,
    actor: trigger.namedBy,
    member: args.member,
  });
}

/** Which of the two causes refused a run the use of a member's own connection,
 * since each has its own remedy. */
export type ConnectionRefusal =
  /** The run was started by a person who is neither the member nor an owner
   * or admin, or by nobody who can lend (the project's dispatch, no starter):
   * whoever starts a run chooses its input, so saving a new version does not
   * help; the member or an admin has to start it, or a schedule. */
  | 'started'
  /** What the run reads was saved by someone else: the version that runs, a
   * subautomation it walks through, or the input its trigger holds. The
   * member or an admin saves the automation, and its trigger, again. */
  | 'saved';

/**
 * Why a run may not use `member`'s own connection, or null when it may: the
 * run is a version that the member, or an owner or admin, saved, and — when a
 * person started it, which chooses its input — that person is the member or an
 * owner or admin. A step that sits in a subautomation runs inside the run's
 * own, whose nodes its caller's input and the document it names decide, so
 * each subautomation the run walked to reach the step (`documents`, outermost
 * first) must have been saved by one of them as well: the version that runs
 * vouches for what it says, not for a document somebody else may save under
 * the name it calls. A run a trigger started has its member from the
 * trigger's fixed input, so the person who named the member there answers
 * too, for the whole input the trigger holds, whatever the order in which
 * versions were saved and put live. One the project's dispatch started, or
 * that names no starter, is nobody's to lend with. A version or a namer nobody
 * can be named for (a platform write, a deleted account) lends nothing: the
 * answer is never "allowed" for want of a person.
 *
 * The starter is asked first, before any version is read, so a refusal for it
 * costs no query and says `started`; every other refusal says `saved`.
 */
export async function connectionRefusalOf(
  db: Sql | TransactionSql,
  args: {
    organizationId: string;
    run: {
      name: string;
      version: number;
      startedBy: string;
      /** What the run was started with, which a trigger's fixed input is
       * part of. */
      input?: unknown;
    };
    /** The subautomations between the run's own document and the step. */
    documents?: ReadonlyArray<{ name: string; version: number }>;
    member: string;
  },
): Promise<ConnectionRefusal | null> {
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
      return 'started';
    }
  } else if (starter.kind !== 'trigger') {
    return 'started';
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
      return 'saved';
    }
  }
  if (starter.kind !== 'trigger') return null;
  const lends = await triggerMayLend(db, {
    organizationId,
    triggerId: starter.triggerId,
    member,
    runInput: run.input,
  });
  return lends ? null : 'saved';
}
