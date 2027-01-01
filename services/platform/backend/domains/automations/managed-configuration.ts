import {
  expectedConfigurationHashSchema,
  configurationHashSchema,
} from '@tale/shared/schemas/configuration';
import {
  managedPlatformResourceSchema,
  type ManagedPlatformResource,
} from '@tale/shared/schemas/managed-configuration';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';

import { dispatch } from '../../../lib/engine/api/dispatch';
import { assembleAutomationAuthoringHost } from '../../core/automations/authoring_host';
import type { WriteOrigin } from '../../lib/write-origin';
import { pgAutomationStore } from './dispatch-store';
import {
  managedConfigurationHash,
  managedDefinitionValue,
  managedScheduleValue,
} from './managed-configuration-value';
import {
  knownTombstone,
  nameTaken,
  refuseHiddenSave,
} from './project-visibility';
import {
  AutomationError,
  assertAutomationName,
  bindingProjectIds,
  deployedVersion,
  deploy,
  listTriggers,
  outsideManagedProject,
  saveVersion,
  versionRow,
  setTrigger,
  triggerWakesOnSlotFreed,
} from './store';

export const managedAutomationKindSchema = z.enum([
  'automation-definition',
  'automation-deployment',
  'automation-schedule',
]);
export const managedAutomationWriteSchema = z
  .strictObject({
    resource: managedPlatformResourceSchema,
    expectedHash: expectedConfigurationHashSchema,
    definitionSha256: configurationHashSchema.optional(),
  })
  .refine(
    (body) => managedAutomationKindSchema.safeParse(body.resource.kind).success,
  );

type Kind = z.infer<typeof managedAutomationKindSchema>;
type Scope = { organizationId: string; name: string; projectId: string };

/** Who reads or applies the configuration, to the visibility rule
 * (AUTO-R27): their role in the organization and the projects they can read. */
export interface ManagedReader {
  role: string;
  readable: ReadonlySet<string>;
}

/** Whether to tell the reader that the name was deleted. */
async function deletionKnown(
  sql: Sql | TransactionSql,
  organizationId: string,
  name: string,
  reader: ManagedReader,
): Promise<boolean> {
  const tombstone = await knownTombstone(sql, {
    organizationId,
    name,
    role: reader.role,
    readable: async () => reader.readable,
  });
  return tombstone !== null;
}

const deletedName = () =>
  new AutomationError(
    'AUTOMATION_DELETED',
    'Deleted automation requires explicit recovery before managed adoption.',
    409,
  );

const undeclaredDefinition = () =>
  new AutomationError(
    'AUTOMATION_VERSION_STALE',
    'Managed deployment requires the exact latest declared definition.',
    409,
  );

/** The configuration view only exposes definition fields, never credentials,
 * execution history or trigger tokens. Operational stamps are not desired state.
 * A deleted name is refused to who may know of the deletion and reads as one
 * nothing was saved under to anyone else. */
export async function readManagedAutomation(
  sql: Sql,
  scope: Scope,
  kind: Kind,
  reader: ManagedReader,
) {
  assertAutomationName(scope.name);
  if (await deletionKnown(sql, scope.organizationId, scope.name, reader))
    throw deletedName();
  const latest = await versionRow(
    sql,
    scope.organizationId,
    scope.name,
    undefined,
  );
  if (
    latest !== null &&
    !(await bindingProjectIds(sql, scope.organizationId, scope.name)).includes(
      scope.projectId,
    )
  )
    throw new AutomationError(
      'AUTOMATION_PROJECT_UNKNOWN',
      'Managed automation is not bound to its declared project.',
      409,
    );
  let config: unknown = null;
  if (kind === 'automation-definition')
    config = managedDefinitionValue(scope.projectId, scope.name, latest);
  if (kind === 'automation-deployment') {
    const selected = await deployedVersion(
      sql,
      scope.organizationId,
      scope.name,
    );
    if (selected !== undefined) {
      const row = await versionRow(
        sql,
        scope.organizationId,
        scope.name,
        selected,
      );
      if (row === null)
        throw new AutomationError(
          'AUTOMATION_VERSION_UNKNOWN',
          'Deployed automation version is missing.',
          409,
        );
      config = {
        name: scope.name,
        projectId: scope.projectId,
        definitionSha256: managedConfigurationHash(
          managedDefinitionValue(scope.projectId, scope.name, row),
        ),
      };
    }
  }
  if (kind === 'automation-schedule') {
    const rows = await listTriggers(sql, scope.organizationId, scope.name);
    const row = rows[0] ?? null;
    if (rows.length > 1 || (row && row.kind !== 'schedule'))
      throw new AutomationError(
        'AUTOMATION_TRIGGER_INVALID',
        'Managed configuration requires one schedule, never another trigger kind.',
        409,
      );
    if (row && latest === null)
      throw new AutomationError(
        'AUTOMATION_VERSION_UNKNOWN',
        'An orphaned trigger requires explicit recovery.',
        409,
      );
    config = managedScheduleValue(
      scope.projectId,
      scope.name,
      row === null
        ? null
        : {
            ...row,
            wakeOnSlotFreed: await triggerWakesOnSlotFreed(
              sql,
              scope.organizationId,
              scope.name,
            ),
          },
    );
  }
  return { config, hash: managedConfigurationHash(config) };
}

/** Existing native authoring dispatch supplies validation, tests and the store
 * gate. Separate resources are crash-recoverable phases, not a second engine. */
export async function writeManagedAutomation(
  sql: Sql,
  organizationId: string,
  /** Who applies the configuration — the managed door
   * (`appOrigin(userId, 'managed')`). */
  origin: WriteOrigin,
  reader: ManagedReader,
  body: z.infer<typeof managedAutomationWriteSchema>,
) {
  const resource: ManagedPlatformResource = body.resource;
  if (
    resource.kind !== 'automation-definition' &&
    resource.kind !== 'automation-deployment' &&
    resource.kind !== 'automation-schedule'
  )
    throw new AutomationError(
      'AUTOMATION_TRIGGER_INVALID',
      'Invalid managed automation resource.',
    );
  const { name, projectId } = resource.config;
  assertAutomationName(name);
  const scope = { organizationId, origin };
  /** The writer refuses a deleted name to everyone; only who may know of the
   * deletion is told of it, anyone else gets `otherwise`. */
  const refuseDeleted =
    (otherwise: () => AutomationError) => async (tx: TransactionSql) =>
      (await deletionKnown(tx, organizationId, name, reader))
        ? deletedName()
        : otherwise();
  if (resource.kind === 'automation-schedule') {
    if (!body.definitionSha256)
      throw new AutomationError(
        'AUTOMATION_VERSION_STALE',
        'Managed schedule requires its reviewed definition digest.',
        409,
      );
    const schedule = resource.config;
    await setTrigger(sql, {
      ...scope,
      name,
      trigger: {
        kind: 'schedule',
        ...('cron' in schedule
          ? { cron: schedule.cron }
          : { repeat: schedule.repeat, startDate: schedule.startDate }),
        timezone: schedule.timezone,
        enabled: schedule.enabled,
        ...(schedule.catchUp !== undefined
          ? { catchUp: schedule.catchUp }
          : {}),
        ...(schedule.input !== undefined ? { input: schedule.input } : {}),
        // The declaration is the whole desired state: an absent opt-in
        // turns it off (a native save that omits it keeps it).
        wakeOnSlotFreed: schedule.wakeOnSlotFreed === true,
      },
      managed: {
        projectId,
        expectedHash: body.expectedHash,
        definitionSha256: body.definitionSha256,
        // A name nothing was saved under is outside every project.
        refuseDeleted: refuseDeleted(outsideManagedProject),
      },
    });
    return { ok: true };
  }
  assembleAutomationAuthoringHost();
  const store = pgAutomationStore(sql, { ...scope, visibleOnly: true });
  let storeError: unknown;
  if (resource.kind === 'automation-definition') {
    if (resource.config.document.name !== name)
      throw new AutomationError(
        'AUTOMATION_NAME_INVALID',
        'The managed document must name its declared automation.',
      );
    const result = await dispatch(
      'save_automation',
      { automation: resource.config.document },
      {
        store: {
          ...store,
          save: (document, message, options) =>
            saveVersion(sql, {
              ...scope,
              ...resource.config,
              document,
              ...(message === undefined ? {} : { message }),
              ...(options?.testsPassed === undefined
                ? {}
                : { testsPassed: options.testsPassed }),
              ...(options?.testReport === undefined
                ? {}
                : { testReport: options.testReport }),
              authorize: refuseHiddenSave({
                organizationId,
                name,
                readable: reader.readable,
              }),
              managed: {
                projectId,
                expectedHash: body.expectedHash,
                refuseDeleted: refuseDeleted(() => nameTaken(name)),
              },
            }).catch((error: unknown) => {
              storeError = error;
              throw error;
            }),
        },
      },
    );
    if (storeError !== undefined) throw storeError;
    return result;
  }
  if (resource.kind !== 'automation-deployment')
    throw new AutomationError(
      'AUTOMATION_TRIGGER_INVALID',
      'Invalid managed automation resource.',
    );
  // Read as the actor may: one hidden from them has no definition to deploy.
  const latest =
    (await store.get(name)) === null
      ? null
      : await versionRow(sql, organizationId, name, undefined);
  if (
    latest === null ||
    managedConfigurationHash(
      managedDefinitionValue(projectId, name, latest),
    ) !== resource.config.definitionSha256
  )
    throw undeclaredDefinition();
  const result = await dispatch(
    'deploy_automation',
    { name, version: latest.version },
    {
      store: {
        ...store,
        deploy: (selectedName, version, options) =>
          deploy(sql, {
            ...scope,
            name: selectedName,
            version,
            ...(options?.testsPassed === undefined
              ? {}
              : { testsPassed: options.testsPassed }),
            ...(options?.testReport === undefined
              ? {}
              : { testReport: options.testReport }),
            managed: {
              projectId,
              expectedHash: body.expectedHash,
              definitionSha256: resource.config.definitionSha256,
              refuseDeleted: refuseDeleted(undeclaredDefinition),
            },
          }).catch((error: unknown) => {
            storeError = error;
            throw error;
          }),
      },
    },
  );
  if (storeError !== undefined) throw storeError;
  return result;
}
