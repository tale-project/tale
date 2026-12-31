/** Real HTTP + Postgres proof; mounted by backend/integration-check.ts. */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Sql } from 'postgres';

import {
  errorText,
  type RecordCheck,
  signUpOrgOwner,
  signUpUser,
  withCleanup,
} from '../../integration-lane-helpers.ts';
import { patchUser } from '../scim/service.ts';
import { findOrCreateSsoUser, handleSsoLogin } from './service.ts';
import {
  trustedHeadersAuthenticate,
  TrustedHeadersRefusedError,
} from './trusted-headers.ts';

/** How long a sign-in gets to reach the lock the lane holds. */
const LOCK_WAIT_MS = 5_000;

/** The provider the lane's single sign-on accounts belong to. */
const PROVIDER_ID = 'itest-disabled-seat';

interface Seat {
  userId: string;
  memberId: string;
  email: string;
}

/**
 * Disabled seats at both sign-in doors (SSO-R29) on real tables: a seat
 * disabled while the sign-in runs, where only the row lock decides, and a
 * seat an admin or SCIM restored, which signs in again. It runs in an
 * organization of its own and deletes its rows.
 */
export async function checkDisabledSeatSignIn(
  sql: Sql,
  base: string,
  record: RecordCheck,
): Promise<void> {
  const owner = await signUpOrgOwner(base, 'disabled-seat');
  const { orgId } = owner;

  const mkSeat = async (label: string, role: string): Promise<Seat> => {
    const user = await signUpUser(base, `disabled-seat-${label}`);
    if (user.userId === '') {
      throw new Error(`disabled-seat ${label}: the sign-up was refused`);
    }
    const memberId = randomUUID();
    await sql`
      INSERT INTO "member" ("id", "userId", "organizationId", "role",
                            "createdAt")
      VALUES (${memberId}, ${user.userId}, ${orgId}, ${role}, ${new Date()})
    `;
    return { userId: user.userId, memberId, email: user.email };
  };
  const roleOf = async (seat: Seat): Promise<string> => {
    const rows = await sql<{ role: string }[]>`
      SELECT "role" FROM "member" WHERE "id" = ${seat.memberId}
    `;
    return rows[0]?.role ?? '(no seat)';
  };
  /** The rows a refused sign-in must leave exactly as they were. */
  const rowsOf = async (seat: Seat): Promise<string> => {
    const [users, accounts, sessions] = await Promise.all([
      sql`SELECT * FROM "user" WHERE "id" = ${seat.userId}`,
      sql`SELECT * FROM "account" WHERE "userId" = ${seat.userId}
          ORDER BY "id"`,
      sql`SELECT * FROM "session" WHERE "userId" = ${seat.userId}
          ORDER BY "id"`,
    ]);
    return JSON.stringify([users, accounts, sessions]);
  };

  /** Each door, answering `signed in` or the reason it refused. */
  const singleSignOn = async (seat: Seat): Promise<string> => {
    const result = await findOrCreateSsoUser(sql, {
      email: seat.email,
      emailVerified: true,
      name: 'Asserted Name',
      externalId: `subject-${seat.userId}`,
      providerId: PROVIDER_ID,
      accessToken: 'itest-access-token',
      organizationId: orgId,
      role: 'editor',
      syncRole: true,
    });
    return result.userId === null ? (result.refusal ?? 'refused') : 'signed in';
  };
  const proxy = async (seat: Seat): Promise<string> => {
    try {
      await trustedHeadersAuthenticate(sql, {
        organizationId: orgId,
        keyId: 'itest-disabled-seat-key',
        email: seat.email,
        name: 'Asserted Name',
        role: 'editor',
        teams: null,
      });
      return 'signed in';
    } catch (error) {
      if (error instanceof TrustedHeadersRefusedError) return error.reason;
      throw error;
    }
  };

  /**
   * Disables the seat in a transaction that commits only once the sign-in
   * waits for it, so the sign-in began while the seat was still active.
   */
  const disableDuring = async (
    seat: Seat,
    signIn: (seat: Seat) => Promise<string>,
  ): Promise<{ waited: boolean; answer: string }> => {
    let waited = false;
    let answer: Promise<string> = Promise.resolve('(not started)');
    await sql.begin(async (tx) => {
      const pids = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const holder = pids[0]?.pid ?? 0;
      await tx`
        UPDATE "member" SET "role" = 'disabled' WHERE "id" = ${seat.memberId}
      `;
      answer = signIn(seat).catch((error: unknown) => errorText(error));
      const deadline = Date.now() + LOCK_WAIT_MS;
      while (!waited && Date.now() < deadline) {
        const blocked = await sql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE ${holder}::int = ANY (pg_blocking_pids(pid))
        `;
        waited = (blocked[0]?.count ?? 0) > 0;
        if (!waited) await sleep(20);
      }
    });
    return { waited, answer: await answer };
  };

  await withCleanup(
    [
      [
        'deletes the SCIM rows of the lane',
        () =>
          sql`DELETE FROM app.sso_provisioning_links WHERE org_id = ${orgId}`,
      ],
      [
        'deletes the provider accounts of the lane',
        () => sql`DELETE FROM "account" WHERE "providerId" = ${PROVIDER_ID}`,
      ],
      [
        'deletes the added members of the lane',
        () => sql`
          DELETE FROM "member"
          WHERE "organizationId" = ${orgId} AND "userId" <> ${owner.userId}
        `,
      ],
    ],
    async () => {
      for (const [door, label, signIn] of [
        ['single sign-on', 'race-sso', singleSignOn],
        ['trusted proxy', 'race-proxy', proxy],
      ] as const) {
        const seat = await mkSeat(label, 'member');
        const before = await rowsOf(seat);
        const { waited, answer } = await disableDuring(seat, signIn);
        const role = await roleOf(seat);
        const unchanged = (await rowsOf(seat)) === before;
        record(
          `[SSO-R29] ${door}: a seat disabled during the sign-in stays disabled`,
          waited &&
            answer === 'seat_disabled' &&
            role === 'disabled' &&
            unchanged,
          `waited=${waited} answer=${answer} role=${role} unchanged=${unchanged} (want true seat_disabled disabled true)`,
        );
      }

      const byAdmin = await mkSeat('by-admin', 'disabled');
      const refused = await proxy(byAdmin);
      const restored = await fetch(
        `${base}/api/app/members/${byAdmin.memberId}/role?orgId=${orgId}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: owner.cookie,
            origin: base,
          },
          body: JSON.stringify({ role: 'member' }),
        },
      );
      const adminProxy = await proxy(byAdmin);
      const adminSso = await singleSignOn(byAdmin);
      record(
        '[SSO-R29] a member an admin restored signs in again through both doors',
        refused === 'seat_disabled' &&
          restored.status === 200 &&
          adminProxy === 'signed in' &&
          adminSso === 'signed in',
        `disabled=${refused} restore=${restored.status} proxy=${adminProxy} sso=${adminSso}`,
      );

      const byScim = await mkSeat('by-scim', 'editor');
      const patch = (active: boolean) =>
        patchUser(sql, {
          organizationId: orgId,
          userId: byScim.userId,
          defaultRole: 'member',
          active,
        });
      const login = () =>
        handleSsoLogin(sql, {
          email: byScim.email,
          emailVerified: true,
          name: 'Asserted Name',
          externalId: `subject-${byScim.userId}`,
          providerId: PROVIDER_ID,
          accessToken: 'itest-access-token',
          organizationId: orgId,
        });
      await patch(false);
      const disabledLogin = await login();
      const disabledRole = await roleOf(byScim);
      await patch(true);
      const restoredRole = await roleOf(byScim);
      const restoredLogin = await login();
      const scimProxy = await proxy(byScim);
      record(
        '[SSO-R29] a member SCIM reactivated has the previous role and signs in again through both doors',
        disabledLogin.error === 'sso.errors.seatDisabled' &&
          disabledLogin.sessionToken === undefined &&
          disabledRole === 'disabled' &&
          restoredRole === 'editor' &&
          restoredLogin.success &&
          restoredLogin.sessionToken !== undefined &&
          scimProxy === 'signed in',
        `disabled=${disabledLogin.error ?? 'signed in'}/${disabledRole} restored=${restoredRole} sso=${restoredLogin.error ?? 'signed in'} proxy=${scimProxy}`,
      );
    },
  );
}
