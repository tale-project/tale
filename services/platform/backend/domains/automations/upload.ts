import type { Sql, TransactionSql } from 'postgres';

import type { StoreAdapter } from '../../../lib/engine/core/slots.ts';
import { defineAbilityFor } from '../../../lib/permissions/ability.ts';
import {
  uploadAutomationImpl,
  type UploadArgs,
  type UploadResult,
} from '../../core/automations/upload_impl.ts';
import {
  parseBlobRef,
  s3KeyBelongsToOrg,
} from '../../core/lib/storage/blob_ref.ts';
import {
  s3DeleteObject,
  s3GetObjectBytes,
} from '../../core/lib/storage/object_store.ts';
import { resolveObjectStore } from '../../lib/object-store.ts';
import { appOrigin } from '../../lib/write-origin.ts';
import { consumeUploadIntent } from '../files/upload-intents.ts';
import { getProjectAuthContext } from '../projects/service.ts';
import { auditSkillWrite } from '../skills/audit.ts';
import { assertSkillTeamsAssignable } from '../skills/errors.ts';
import { maySkillPublishOrgWide } from '../skills/publish.ts';
import { withSkillWriterLocks } from '../skills/writer-lock.ts';
import { pgAutomationStore } from './dispatch-store.ts';
import { readableProjectIds, refuseHiddenSave } from './project-visibility.ts';
import {
  assertAgentModelsTakeTools,
  bindProject,
  saveVersion,
} from './store.ts';

/**
 * The pg wiring of the shared upload lane (`upload_impl.ts`): the staged
 * zip is an ORG BLOB from the byte lane `POST /files/upload?purpose=
 * automation_bundle`, owned by the caller's single-use upload intent
 * (`app.upload_intents`) — the 0.4 `_storage` + single-use-intent
 * handshake, kept: the org-prefixed key alone proves tenancy, not
 * ownership, because every document blob in the org carries the same
 * prefix and this lane DELETES its staged blob on every path. The store
 * effects hit the pg store, and the viewer context reads team memberships
 * straight from the tables.
 */
/**
 * The store an upload validates against: every validating door's, without
 * the organization checks (`orgFacts`). An upload checks the skills it
 * names itself — against the bundles it carries as well as the
 * organization's (`SKILL_NOT_FOUND`) — and validates before it installs
 * them, so the engine's check would warn about every carried skill. And a
 * configuration release stops on any warning it does not know as advisory,
 * so a new warning here would stop releases that deploy today.
 */
function uploadValidationStore(
  sql: Sql,
  auth: { organizationId: string; userId: string },
): StoreAdapter {
  const store: StoreAdapter = {
    ...pgAutomationStore(sql, {
      organizationId: auth.organizationId,
      origin: appOrigin(auth.userId, 'upload'),
      visibleOnly: true,
    }),
  };
  delete store.orgFacts;
  return store;
}

export async function uploadAutomationPg(
  sql: Sql,
  auth: {
    organizationId: string;
    orgSlug: string;
    userId: string;
    /** The uploader's email, for the audit rows of carried skills. */
    email?: string;
    role: string;
  },
  args: UploadArgs,
): Promise<UploadResult> {
  const stagedKeyOf = (storageId: string): string | null => {
    try {
      const parsed = parseBlobRef(storageId);
      if (parsed.backend !== 's3') return null;
      return s3KeyBelongsToOrg(parsed.key, auth.orgSlug) ? parsed.key : null;
    } catch {
      return null;
    }
  };
  // What the upload saves and installs is the uploader's, through the upload
  // door (`write-origin.ts`).
  const origin = appOrigin(auth.userId, 'upload');
  // The one key `verifyStagedZip` admitted by consuming the caller's intent.
  // `readStagedZip` / `cleanupStagedZip` act on that key alone — never on a
  // bare client ref (the impl calls cleanup in `finally`, refusal included).
  let verifiedKey: string | null = null;
  /** The uploader's teams in this organization. */
  const uploaderTeamIds = async (
    reader: Sql | TransactionSql,
  ): Promise<string[]> =>
    (
      await reader<{ teamId: string }[]>`
        SELECT tm."teamId" FROM "teamMember" tm
        JOIN "team" t ON t."id" = tm."teamId"
        WHERE tm."userId" = ${auth.userId}
          AND t."organizationId" = ${auth.organizationId}
      `
    ).map((row) => row.teamId);

  /** A save under the name of an automation hidden from the uploader is
   * refused. What they can read is read through the pool, so ahead of the
   * transaction that asks. */
  const refuseHidden = async (name: string) => {
    const viewer = await getProjectAuthContext(sql, {
      organizationId: auth.organizationId,
      userId: auth.userId,
      role: auth.role,
    });
    return refuseHiddenSave({
      organizationId: auth.organizationId,
      name,
      readable: new Set(await readableProjectIds(sql, viewer)),
    });
  };

  return uploadAutomationImpl(
    {
      orgSlug: auth.orgSlug,
      userId: auth.userId,
      isOrgAdmin: defineAbilityFor(auth.role).can('write', 'orgSettings'),
      // The same org-scoped store every other validating door hands the
      // engine, so an upload learns about an unserved model (and an
      // unknown subautomation) the way a save does.
      validationStore: uploadValidationStore(sql, auth),
      assertAgentModels: async (document) => {
        const name = nameOfDocument(document);
        await assertAgentModelsTakeTools(sql, {
          organizationId: auth.organizationId,
          name,
          document,
          authorize: await refuseHidden(name),
        });
      },
      storeSave: async (saveArgs) => {
        const name = nameOfDocument(saveArgs.automation);
        return saveVersion(sql, {
          organizationId: auth.organizationId,
          name,
          document: saveArgs.automation,
          origin,
          authorize: await refuseHidden(name),
          message: saveArgs.message,
          ...(saveArgs.projectId !== undefined
            ? { projectId: saveArgs.projectId }
            : {}),
          ...(saveArgs.taskContract !== undefined
            ? { taskContract: saveArgs.taskContract }
            : {}),
          ...(saveArgs.settings !== undefined
            ? { settings: saveArgs.settings }
            : {}),
          ...(saveArgs.presentation !== undefined
            ? { presentation: saveArgs.presentation }
            : {}),
        });
      },
      bindProject: async (automationName, projectId) => {
        await bindProject(sql, {
          organizationId: auth.organizationId,
          name: automationName,
          projectId,
          origin,
        });
      },
      verifyStagedZip: async (storageId) => {
        const key = stagedKeyOf(storageId);
        if (key === null) return false;
        const owned = await consumeUploadIntent(sql, {
          organizationId: auth.organizationId,
          userId: auth.userId,
          purpose: 'automation_bundle',
          storageRef: storageId,
        });
        if (!owned) return false;
        verifiedKey = key;
        return true;
      },
      readStagedZip: async (storageId) => {
        const key = stagedKeyOf(storageId);
        if (key === null || key !== verifiedKey) return null;
        try {
          const store = await resolveObjectStore(auth.orgSlug);
          return await s3GetObjectBytes(store, key);
        } catch (error) {
          console.warn('[automations] staged zip read failed:', error);
          return null;
        }
      },
      cleanupStagedZip: async (storageId) => {
        const key = stagedKeyOf(storageId);
        if (key === null || key !== verifiedKey) return;
        try {
          const store = await resolveObjectStore(auth.orgSlug);
          await s3DeleteObject(store, key);
        } catch (error) {
          console.warn(
            '[automations] staged upload blob cleanup failed',
            error,
          );
        }
      },
      getViewerContext: async () => ({
        teamIds: await uploaderTeamIds(sql),
        isOrgAdmin: defineAbilityFor(auth.role).can('write', 'orgSettings'),
      }),
      mayPublishOrgWide: () =>
        maySkillPublishOrgWide(sql, {
          organizationId: auth.organizationId,
          userId: auth.userId,
          role: auth.role,
        }),
      withSkillWriterLocks: (slugs, work) =>
        withSkillWriterLocks(sql, auth.organizationId, slugs, (tx) =>
          work({
            // The held connection also reads the audience: reserving another
            // here deadlocks when competing writers fill the pool.
            assertTeamsAssignable: async (teamIds) =>
              assertSkillTeamsAssignable(tx, {
                organizationId: auth.organizationId,
                role: auth.role,
                teamIds: await uploaderTeamIds(tx),
              })(teamIds),
            // Each installed skill's audit row, in the transaction holding
            // its writer lock — the way the skill doors record theirs.
            recordSkillWrite: async (write) =>
              auditSkillWrite(tx, {
                organizationId: auth.organizationId,
                slug: write.slug,
                actor: {
                  id: auth.userId,
                  email: auth.email,
                  role: auth.role,
                },
                via: 'automation_package',
                previous: write.previous,
                current: write.current,
                filesChanged: write.filesChanged,
              }),
          }),
        ),
    },
    args,
  );
}

/** The document's own `name` — the store derives identity from it (mirrors
 * the 0.4 `store.save`, which reads the automation's name field). */
function nameOfDocument(document: Record<string, unknown>): string {
  const name = document.name;
  if (typeof name !== 'string' || name.length === 0) {
    return '';
  }
  return name;
}
