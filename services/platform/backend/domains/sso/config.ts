import type { Sql } from 'postgres';

import {
  MAX_FILE_SIZE_BYTES,
  resolveSsoConnectionSecretsFilePath,
  resolveSsoDir,
  SSO_CONNECTION_KEY,
  parseSsoSecretsJson,
  validateSsoConnectionData,
  type SsoConnectionFile,
  type SsoConnectionSecrets,
} from '../../core/enterprise_sso/file_utils.ts';
import { readDomainConfigFile } from '../../core/lib/config_store/read_domain_file.ts';
import { readFileSafe } from '../../core/lib/file_io.ts';
import { resolveOrgSlug } from '../../lib/org-config.ts';

/**
 * SSO connection config reads — the 0.5 twin of
 * `enterprise_sso/internal_queries.ts` + `config/file_actions.getConnectionSecrets`.
 *
 * The org's single connection lives on disk (the source of truth):
 *   <orgSlug>/governance/sso/connection.yml           (non-secret config)
 *   <orgSlug>/governance/sso/connection.secrets.json  (plaintext secrets)
 * 0.4 mirrored the non-secret half into `configCache` because V8 readers
 * couldn't touch the filesystem; 0.5 reads the files directly (rule 5 —
 * the mirror existed only for the Convex runtime split), through the SAME
 * shared reader + zod validation, so the on-disk contract is unchanged.
 */

export interface LoadedSsoConnection {
  organizationId: string;
  orgSlug: string;
  config: SsoConnectionFile;
}

export class SsoConnectionReadError extends Error {
  constructor(orgSlug: string) {
    super(
      `The SSO connection configuration for ${orgSlug} could not be read; repair connection.yml before continuing.`,
    );
    this.name = 'SsoConnectionReadError';
  }
}

export async function readSsoConnection(
  sql: Sql,
  organizationId: string,
): Promise<LoadedSsoConnection | null> {
  const orgSlug = await resolveOrgSlug(sql, organizationId);
  if (!orgSlug) return null;
  const result = await readDomainConfigFile(
    resolveSsoDir(orgSlug),
    SSO_CONNECTION_KEY,
    MAX_FILE_SIZE_BYTES,
    validateSsoConnectionData,
  );
  if (!result.ok) {
    if (result.error === 'not_found') return null;
    console.error('[sso] connection configuration unreadable', {
      orgSlug,
      error: result.message,
    });
    throw new SsoConnectionReadError(orgSlug);
  }
  return { organizationId, orgSlug, config: result.data };
}

/** Cross-tenant discovery skips only unreadable connections, already logged
 * by the strict reader. Explicit tenant reads must use readSsoConnection;
 * database, deployment configuration and unexpected errors still propagate. */
export async function readSsoConnectionForDiscovery(
  sql: Sql,
  organizationId: string,
): Promise<LoadedSsoConnection | null> {
  try {
    return await readSsoConnection(sql, organizationId);
  } catch (error) {
    if (error instanceof SsoConnectionReadError) return null;
    throw error;
  }
}

/**
 * The ONLY enabled connection across orgs (single-org deployments). With two
 * or more enabled there is no right answer without org context — return
 * `'ambiguous'`; guessing sent users to another org's IdP.
 */
async function loadSingleEnabled(
  sql: Sql,
): Promise<LoadedSsoConnection | 'ambiguous' | null> {
  const orgs = await sql<{ id: string }[]>`
    SELECT "id" FROM "organization"
  `;
  let found: LoadedSsoConnection | null = null;
  for (const org of orgs) {
    const conn = await readSsoConnectionForDiscovery(sql, org.id);
    if (conn === null || !conn.config.enabled) continue;
    if (found) return 'ambiguous';
    found = conn;
  }
  return found;
}

/** Practical cap for the login-page picker — also bounds what an anonymous
 * visitor can enumerate in one request (the 0.4 constant). */
const MAX_SELECTABLE_CONNECTIONS = 20;

/** The 0.4 `enterprise_sso/queries:isConfigured` shape — the login page's
 * "does SSO exist here" probe (public, pre-auth by design). */
export async function getSsoDiscoveryStatus(sql: Sql): Promise<{
  enabled: boolean;
  providerType?: string;
  seamlessSsoEnabled?: boolean;
  multiple?: boolean;
}> {
  const orgs = await sql<{ id: string }[]>`
    SELECT "id" FROM "organization"
  `;
  let first: { providerType?: string } | null = null;
  let enabledCount = 0;
  for (const org of orgs) {
    const conn = await readSsoConnectionForDiscovery(sql, org.id);
    if (conn === null || !conn.config.enabled) continue;
    enabledCount += 1;
    first ??= {
      providerType: conn.config.oidc?.providerId ?? conn.config.protocol,
    };
    if (enabledCount > 1) break;
  }
  if (!first) return { enabled: false };
  return {
    enabled: true,
    ...(first.providerType !== undefined
      ? { providerType: first.providerType }
      : {}),
    // Seamless (silent) SSO is driven by a query param, not stored config.
    seamlessSsoEnabled: false,
    // Several enabled connections → the sign-in flow steps into the picker.
    multiple: enabledCount > 1,
  };
}

/** The 0.4 `enterprise_sso/queries:listSelectable` twin: every enabled
 * connection, for the multi-org picker (display names are public). */
export async function listSelectableSsoConnections(
  sql: Sql,
): Promise<
  { organizationId: string; displayName: string; protocol: string }[]
> {
  const orgs = await sql<{ id: string }[]>`
    SELECT "id" FROM "organization"
  `;
  const selectable: {
    organizationId: string;
    displayName: string;
    protocol: string;
  }[] = [];
  for (const org of orgs) {
    const conn = await readSsoConnectionForDiscovery(sql, org.id);
    if (conn === null || !conn.config.enabled || !conn.config.protocol) {
      continue;
    }
    selectable.push({
      organizationId: conn.organizationId,
      displayName: conn.config.displayName,
      protocol: conn.config.protocol,
    });
    if (selectable.length >= MAX_SELECTABLE_CONNECTIONS) break;
  }
  return selectable;
}

async function loadConnection(
  sql: Sql,
  organizationId: string | undefined,
): Promise<LoadedSsoConnection | 'ambiguous' | null> {
  return organizationId !== undefined
    ? readSsoConnection(sql, organizationId)
    : loadSingleEnabled(sql);
}

/** Whether a sign-in has to learn the person's groups for team sync. */
async function hasGroupLinks(
  sql: Sql,
  organizationId: string,
): Promise<boolean> {
  const rows = await sql<{ linked: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM app.sso_group_team_links WHERE org_id = ${organizationId}
    ) AS linked
  `;
  return rows[0]?.linked ?? false;
}

/** The 0.4 `resolveSignInConfig` projection (OIDC/OAuth2, NON-secret). */
export async function resolveSignInConfig(
  sql: Sql,
  organizationId: string | undefined,
): Promise<Record<string, unknown> | 'ambiguous' | null> {
  const conn = await loadConnection(sql, organizationId);
  if (conn === 'ambiguous') return 'ambiguous';
  if (!conn || !conn.config.enabled || !conn.config.oidc) return null;
  const c = conn.config.oidc;
  const p = conn.config.provisioning;
  return {
    organizationId: conn.organizationId,
    providerId: c.providerId,
    issuer: c.issuer,
    authorizationEndpoint: c.authorizationEndpoint,
    tokenEndpoint: c.tokenEndpoint,
    userinfoEndpoint: c.userinfoEndpoint,
    scopes: c.scopes,
    pkce: c.pkce ?? false,
    claimMappings: c.claimMappings,
    trustEmail: c.trustEmail,
    domainHint: c.domainHint,
    enableOneDriveAccess: c.enableOneDriveAccess,
    autoProvisionRole: p.autoProvisionRole,
    roleMappingRules: p.roleMappingRules,
    defaultRole: p.defaultRole,
    hasGroupLinks: await hasGroupLinks(sql, conn.organizationId),
  };
}

export interface ResolvedProvisioning {
  organizationId: string;
  autoProvisionRole: boolean;
  defaultRole: SsoConnectionFile['provisioning']['defaultRole'];
  roleMappingRules: SsoConnectionFile['provisioning']['roleMappingRules'];
}

/** Provisioning policy regardless of protocol; safe defaults when absent. */
export async function resolveProvisioning(
  sql: Sql,
  organizationId: string,
): Promise<ResolvedProvisioning> {
  const conn = await readSsoConnection(sql, organizationId);
  const p = conn?.config.provisioning;
  return {
    organizationId,
    autoProvisionRole: p?.autoProvisionRole ?? false,
    defaultRole: p?.defaultRole ?? 'member',
    roleMappingRules: p?.roleMappingRules ?? [],
  };
}

/** The 0.4 `resolveSamlConfig` projection (NON-secret). */
export async function resolveSamlConfig(
  sql: Sql,
  organizationId: string | undefined,
): Promise<Record<string, unknown> | 'ambiguous' | null> {
  const conn = await loadConnection(sql, organizationId);
  if (conn === 'ambiguous') return 'ambiguous';
  if (!conn || !conn.config.enabled || !conn.config.saml) return null;
  const s = conn.config.saml;
  return {
    organizationId: conn.organizationId,
    idpEntityId: s.idpEntityId,
    idpSsoUrl: s.idpSsoUrl,
    idpCertificate: s.idpCertificate,
    spCertificate: s.spCertificate,
    wantAssertionsSigned: s.wantAssertionsSigned,
    wantAssertionsEncrypted: s.wantAssertionsEncrypted,
    attributeMappings: s.attributeMappings,
  };
}

/** Secrets sidecar (client secret / SP key) — read-only, never served. */
export async function readSsoSecrets(
  sql: Sql,
  organizationId: string,
): Promise<SsoConnectionSecrets> {
  const orgSlug = await resolveOrgSlug(sql, organizationId);
  if (!orgSlug) return {};
  const raw = await readFileSafe(resolveSsoConnectionSecretsFilePath(orgSlug));
  return raw ? parseSsoSecretsJson(raw) : {};
}
