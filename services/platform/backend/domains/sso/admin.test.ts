// @vitest-environment node

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readExisting } from '../../core/enterprise_sso/config/file_store.ts';
import type { SsoProviderAdapter } from '../../core/enterprise_sso/types.ts';
import { clearOrgConfigCaches } from '../../lib/org-config.ts';
import {
  getSsoConnectionView,
  SsoAdminError,
  testSsoConnection,
  upsertOidcConnection,
  upsertSamlConnection,
} from './admin.ts';
import { resolveSignInConfig } from './config.ts';

/** The adapter under "Test connection": records what it was asked to probe. */
const { validateConfig } = vi.hoisted(() => ({
  validateConfig: vi.fn().mockResolvedValue({ valid: true }),
}));

// The save's audit row needs a real database; the write itself is not what
// these cases pin.
vi.mock('../audit_logs/service.ts', () => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../core/enterprise_sso/registry.ts', () => ({
  getAdapter: (providerId: string): SsoProviderAdapter | null =>
    providerId === 'entra-id'
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only validateConfig is exercised
        ({ providerId, validateConfig } as unknown as SsoProviderAdapter)
      : null,
}));

/** Sql double answering the org-slug lookup; `begin` runs the audit write
 * against the same double, so a save can complete without a database. */
function slugSql(slug: string): Sql {
  const tag = (strings: TemplateStringsArray) =>
    Promise.resolve(
      strings.join('$?').includes('SELECT "slug" FROM "organization"')
        ? [{ slug }]
        : [],
    );
  Object.assign(tag, {
    begin: (fn: (tx: unknown) => Promise<unknown>) => fn(tag),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return tag as unknown as Sql;
}

/** A `connection.yml` no reader can parse — the operator-repair case. */
async function corruptConnectionFile(
  configRoot: string,
  slug: string,
): Promise<string> {
  const dir = path.join(configRoot, slug, 'governance', 'sso');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'connection.yml');
  await writeFile(file, 'protocol: [saml\n');
  return file;
}

const probe = {
  providerId: 'entra-id' as const,
  issuer: 'https://login.microsoftonline.com/tenant/v2.0',
  clientId: 'client-1',
  scopes: ['openid'],
};

/**
 * "Test connection" probes the credentials that will sign users in: the
 * secret the admin just typed, or the stored one when the field is blank
 * (reuse-on-omit, the save's own contract). The Entra adapter's
 * client-credentials probe — which maps a wrong or expired secret to a
 * readable reason — used to be unreachable because nothing ever handed the
 * test a secret, so a bad secret passed the test and failed at sign-in.
 */
describe('testSsoConnection — the client secret reaches the adapter', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
    validateConfig.mockClear();
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  async function storeSecrets(slug: string, secrets: object): Promise<void> {
    const dir = path.join(configRoot, slug, 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'connection.secrets.json'),
      JSON.stringify(secrets),
    );
  }

  it('probes with the secret the admin typed', async () => {
    await storeSecrets('acme', { clientId: 'client-1', clientSecret: 'old' });

    await testSsoConnection(slugSql('acme'), 'org-1', {
      ...probe,
      clientSecret: 'freshly-typed',
    });

    expect(validateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ clientSecret: 'freshly-typed' }),
    );
  });

  it('falls back to the stored secret when the field is left blank', async () => {
    await storeSecrets('acme', {
      clientId: 'client-1',
      clientSecret: 'stored',
    });

    await testSsoConnection(slugSql('acme'), 'org-1', {
      ...probe,
      clientSecret: '',
    });

    expect(validateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ clientSecret: 'stored' }),
    );
  });

  it('probes discovery alone when no secret is typed or stored', async () => {
    await testSsoConnection(slugSql('acme'), 'org-1', probe);

    expect(validateConfig).toHaveBeenCalledTimes(1);
    expect(validateConfig.mock.calls[0]?.[0]).not.toHaveProperty(
      'clientSecret',
    );
  });

  it('probes with the typed secret without consulting a corrupt connection file', async () => {
    await corruptConnectionFile(configRoot, 'acme');

    await testSsoConnection(slugSql('acme'), 'org-1', {
      ...probe,
      clientSecret: 'freshly-typed',
    });

    expect(validateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ clientSecret: 'freshly-typed' }),
    );
  });

  it('refuses readably when the stored secret is needed but the file is corrupt', async () => {
    await corruptConnectionFile(configRoot, 'acme');

    const attempt = testSsoConnection(slugSql('acme'), 'org-1', probe);

    await expect(attempt).rejects.toBeInstanceOf(SsoAdminError);
    await expect(attempt).rejects.toMatchObject({
      code: 'sso_config_unreadable',
      status: 409,
    });
    expect(validateConfig).not.toHaveBeenCalled();
  });

  it('refuses an unknown provider before reading anything', async () => {
    const result = await testSsoConnection(slugSql('acme'), 'org-1', {
      ...probe,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately outside the enum
      providerId: 'nope' as 'entra-id',
    });

    expect(result).toEqual({ valid: false, error: 'Unknown provider' });
    expect(validateConfig).not.toHaveBeenCalled();
  });
});

/**
 * A SAML connection that requires encrypted assertions but holds no SP
 * private key would refuse every login (node-saml cannot decrypt) — the save
 * is refused instead, under a stable code the form pins to the key field.
 * The key is a secret reused-on-omit, so a stored one satisfies the toggle.
 */
describe('upsertSamlConnection — encryption needs the key that decrypts', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  const actor = { userId: 'user-1', email: 'admin@acme.test', role: 'admin' };
  const saml = {
    displayName: 'Acme SAML',
    idpEntityId: 'https://idp.acme.test/entity',
    idpSsoUrl: 'https://idp.acme.test/sso',
    idpCertificate:
      '-----BEGIN CERTIFICATE-----\nIDP\n-----END CERTIFICATE-----',
    autoProvisionRole: false,
    defaultRole: 'member' as const,
    roleMappingRules: [],
  };

  it('refuses to require encrypted assertions without any SP private key [SSO-R16]', async () => {
    const attempt = upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spCertificate:
        '-----BEGIN CERTIFICATE-----\nSP\n-----END CERTIFICATE-----',
      wantAssertionsEncrypted: true,
    });

    await expect(attempt).rejects.toBeInstanceOf(SsoAdminError);
    await expect(attempt).rejects.toMatchObject({
      code: 'sso_sp_key_required',
      status: 400,
    });
  });

  it('accepts the toggle with a key typed in the same save [SSO-R16]', async () => {
    await expect(
      upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
        ...saml,
        spCertificate:
          '-----BEGIN CERTIFICATE-----\nSP\n-----END CERTIFICATE-----',
        spPrivateKey: 'typed-key',
        wantAssertionsEncrypted: true,
      }),
    ).resolves.toBeUndefined();
  });

  it('refuses readably instead of clobbering a corrupt connection file [SSO-R17]', async () => {
    const file = await corruptConnectionFile(configRoot, 'acme');

    const attempt = upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spPrivateKey: 'typed-key',
    });

    await expect(attempt).rejects.toBeInstanceOf(SsoAdminError);
    await expect(attempt).rejects.toMatchObject({
      code: 'sso_config_unreadable',
      status: 409,
    });
    expect(await readFile(file, 'utf8')).toBe('protocol: [saml\n');
  });

  it('ignores the settings of the old team sync and drops them on save [SSO-R28]', async () => {
    const dir = path.join(configRoot, 'acme', 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'connection.yml');
    await writeFile(
      file,
      [
        'enabled: true',
        'protocol: saml',
        'saml:',
        '  idpEntityId: https://idp.acme.test/entity',
        '  idpSsoUrl: https://idp.acme.test/sso',
        '  idpCertificate: IDP',
        'provisioning:',
        '  defaultRole: editor',
        '  autoProvisionTeam: true',
        '  excludeGroups:',
        '    - all-staff',
        '',
      ].join('\n'),
    );

    const view = await getSsoConnectionView(slugSql('acme'), 'org-1');
    expect(view.provisioning).toEqual({
      autoProvisionRole: false,
      defaultRole: 'editor',
      roleMappingRules: [],
    });

    await upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spPrivateKey: 'typed-key',
    });
    const saved = await readFile(file, 'utf8');
    expect(saved).toContain('autoProvisionRole');
    expect(saved).not.toMatch(/autoProvisionTeam|excludeGroups/);
  });

  it('accepts the toggle when the key is already stored (reuse-on-omit)', async () => {
    const dir = path.join(configRoot, 'acme', 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'connection.secrets.json'),
      JSON.stringify({ spPrivateKey: 'stored-key' }),
    );

    await expect(
      upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
        ...saml,
        spCertificate:
          '-----BEGIN CERTIFICATE-----\nSP\n-----END CERTIFICATE-----',
        wantAssertionsEncrypted: true,
      }),
    ).resolves.toBeUndefined();
  });
});

/**
 * The view's `hasSpKeypair` is what the form reads to know a blank key field
 * keeps a stored key — so it must report the STORED KEY (the secrets
 * sidecar), the same fact the encryption guard checks, not the public
 * certificate that happens to sit next to it in the config file.
 */
describe('getSsoConnectionView — hasSpKeypair reports the stored key', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  const actor = { userId: 'user-1', email: 'admin@acme.test', role: 'admin' };
  const saml = {
    displayName: 'Acme SAML',
    idpEntityId: 'https://idp.acme.test/entity',
    idpSsoUrl: 'https://idp.acme.test/sso',
    idpCertificate:
      '-----BEGIN CERTIFICATE-----\nIDP\n-----END CERTIFICATE-----',
    autoProvisionRole: false,
    defaultRole: 'member' as const,
    roleMappingRules: [],
  };
  const spCertificate =
    '-----BEGIN CERTIFICATE-----\nSP\n-----END CERTIFICATE-----';

  async function samlView(): Promise<Record<string, unknown> | null> {
    const view = await getSsoConnectionView(slugSql('acme'), 'org-1');
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the view's saml block
    return view.saml as Record<string, unknown> | null;
  }

  it('is false with a certificate but no key stored', async () => {
    await upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spCertificate,
    });

    expect(await samlView()).toMatchObject({
      hasSpKeypair: false,
      spCertificate,
    });
  });

  it('is true once a key is stored, and stays true when the certificate is cleared', async () => {
    await upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spCertificate,
      spPrivateKey: 'typed-key',
    });
    expect(await samlView()).toMatchObject({ hasSpKeypair: true });

    await upsertSamlConnection(slugSql('acme'), 'org-1', actor, saml);
    const view = await samlView();
    expect(view).toMatchObject({ hasSpKeypair: true });
    expect(view).not.toHaveProperty('spPrivateKey');
    expect(view?.spCertificate).toBeUndefined();
  });

  it('refuses readably when the secrets sidecar is corrupt', async () => {
    await upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      ...saml,
      spCertificate,
    });
    await writeFile(
      path.join(
        configRoot,
        'acme',
        'governance',
        'sso',
        'connection.secrets.json',
      ),
      '{not json',
    );

    const attempt = getSsoConnectionView(slugSql('acme'), 'org-1');

    await expect(attempt).rejects.toBeInstanceOf(SsoAdminError);
    await expect(attempt).rejects.toMatchObject({
      code: 'sso_config_unreadable',
      status: 409,
    });
  });
});

describe('getSsoConnectionView — unreadable connection config', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
    await corruptConnectionFile(configRoot, 'acme');
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  it('refuses with a repair message instead of returning unconfigured', async () => {
    await expect(
      getSsoConnectionView(slugSql('acme'), 'org-1'),
    ).rejects.toMatchObject({
      code: 'sso_config_unreadable',
      status: 409,
      message: expect.stringContaining('repair connection.yml'),
    });
  });
});

/**
 * `trustEmail` lets an operator vouch for the address in the mapped email
 * claim, so a sign-in marks the user's email verified. It only means
 * something for a generic OIDC connection that maps the email claim; the
 * settings form does not show it, so a save that omits it keeps it.
 */
describe('upsertOidcConnection — the operator vouches for the mapped email [SSO-R20]', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  const actor = { userId: 'user-1', email: 'admin@acme.test', role: 'admin' };
  const oidc = {
    displayName: 'Acme OIDC',
    providerId: 'generic-oidc' as const,
    issuer: 'https://idp.acme.test',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    scopes: ['openid', 'email'],
    autoProvisionRole: false,
    defaultRole: 'member' as const,
    roleMappingRules: [],
  };

  async function stored() {
    return (await readExisting('acme')).config?.oidc;
  }

  it('stores the flag with a mapped email claim', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    expect((await stored())?.trustEmail).toBe(true);
  });

  it('reaches the sign-in config and the settings view as stored', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    await expect(
      resolveSignInConfig(slugSql('acme'), 'org-1'),
    ).resolves.toMatchObject({
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });
    await expect(
      getSsoConnectionView(slugSql('acme'), 'org-1'),
    ).resolves.toMatchObject({ oidc: { trustEmail: true } });

    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      clientSecret: undefined,
      claimMappings: { email: 'upn' },
      trustEmail: false,
    });

    await expect(
      resolveSignInConfig(slugSql('acme'), 'org-1'),
    ).resolves.toMatchObject({ trustEmail: false });
    await expect(
      getSsoConnectionView(slugSql('acme'), 'org-1'),
    ).resolves.toMatchObject({ oidc: { trustEmail: false } });
  });

  it('refuses the flag without a mapped email claim and writes nothing', async () => {
    const attempt = upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { name: 'name' },
      trustEmail: true,
    });

    await expect(attempt).rejects.toMatchObject({
      code: 'sso_trust_email_needs_email_claim',
      status: 400,
    });
    expect(await stored()).toBeUndefined();
  });

  it('refuses the flag for another provider', async () => {
    for (const providerId of ['entra-id', 'oauth2'] as const) {
      await expect(
        upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
          ...oidc,
          providerId,
          claimMappings: { email: 'upn' },
          trustEmail: true,
        }),
      ).rejects.toMatchObject({ code: 'sso_trust_email_unsupported' });
    }
    expect(await stored()).toBeUndefined();
  });

  it('keeps the stored flag when a save omits it', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      displayName: 'Renamed',
      clientSecret: undefined,
      claimMappings: { email: 'upn' },
    });

    expect((await stored())?.trustEmail).toBe(true);
  });

  it('drops the stored flag when a save removes the email mapping', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      clientSecret: undefined,
    });

    expect((await stored())?.trustEmail).toBeUndefined();
  });

  it('clears the flag when a save sets it to false', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
      trustEmail: true,
    });

    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      clientSecret: undefined,
      claimMappings: { email: 'upn' },
      trustEmail: false,
    });

    expect((await stored())?.trustEmail).toBe(false);
  });

  it('leaves a connection that never had the flag without one', async () => {
    await upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...oidc,
      claimMappings: { email: 'upn' },
    });

    expect((await stored())?.trustEmail).toBeUndefined();
  });
});

/**
 * A group rule names its group by ID. A stored rule by name survives an
 * unrelated save until an admin reviews it; nothing else by name is saved.
 */
describe('saving group role rules [SSO-R24]', () => {
  let configRoot: string;
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    savedConfigDir = process.env.TALE_CONFIG_DIR;
    configRoot = await mkdtemp(path.join(tmpdir(), 'tale-sso-admin-'));
    process.env.TALE_CONFIG_DIR = configRoot;
    clearOrgConfigCaches();
  });

  afterEach(async () => {
    if (savedConfigDir === undefined) delete process.env.TALE_CONFIG_DIR;
    else process.env.TALE_CONFIG_DIR = savedConfigDir;
    await rm(configRoot, { recursive: true, force: true });
    clearOrgConfigCaches();
  });

  const actor = { userId: 'user-1', email: 'admin@acme.test', role: 'admin' };
  const OBJECT_ID = '11111111-2222-4333-8444-555555555555';
  type Rules = Parameters<typeof upsertOidcConnection>[3]['roleMappingRules'];
  const byName: Rules[number] = {
    source: 'group',
    pattern: 'Ops',
    targetRole: 'admin',
  };

  const provisioning = (roleMappingRules: Rules) => ({
    autoProvisionRole: true,
    defaultRole: 'member' as const,
    roleMappingRules,
  });
  const saveEntra = (roleMappingRules: Rules, displayName = 'Acme') =>
    upsertOidcConnection(slugSql('acme'), 'org-1', actor, {
      ...probe,
      displayName,
      clientSecret: 'secret',
      ...provisioning(roleMappingRules),
    });
  const saveSaml = (roleMappingRules: Rules) =>
    upsertSamlConnection(slugSql('acme'), 'org-1', actor, {
      displayName: 'Acme SAML',
      idpEntityId: 'https://idp.acme.test/entity',
      idpSsoUrl: 'https://idp.acme.test/sso',
      idpCertificate:
        '-----BEGIN CERTIFICATE-----\nIDP\n-----END CERTIFICATE-----',
      ...provisioning(roleMappingRules),
    });

  /** Stores an Entra connection as a release before this rule wrote it. */
  async function storeByName(): Promise<void> {
    const dir = path.join(configRoot, 'acme', 'governance', 'sso');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'connection.yml'),
      JSON.stringify({
        enabled: true,
        protocol: 'oidc',
        displayName: 'Acme',
        oidc: {
          providerId: 'entra-id',
          issuer: probe.issuer,
          scopes: probe.scopes,
        },
        provisioning: provisioning([byName]),
      }),
    );
  }

  it('refuses a new rule by name on every protocol', async () => {
    const refusal = { code: 'sso_group_rule_needs_id', status: 400 };
    await expect(saveEntra([byName])).rejects.toMatchObject(refusal);
    await expect(saveSaml([byName])).rejects.toMatchObject(refusal);
    expect((await readExisting('acme')).config).toBeNull();
  });

  it('keeps a stored rule by name through an unrelated save', async () => {
    await storeByName();

    await saveEntra([byName], 'Renamed');

    const { config } = await readExisting('acme');
    expect(config?.displayName).toBe('Renamed');
    expect(config?.provisioning.roleMappingRules).toEqual([byName]);
  });

  it('refuses a stored rule by name with another name or role', async () => {
    await storeByName();

    for (const changed of [
      { ...byName, pattern: 'Ops 2' },
      { ...byName, targetRole: 'developer' as const },
    ]) {
      await expect(saveEntra([changed])).rejects.toMatchObject({
        code: 'sso_group_rule_needs_id',
      });
    }
  });

  it('switches a stored rule to the object ID and does not take the name back', async () => {
    await storeByName();
    const byId = { ...byName, pattern: OBJECT_ID, matchBy: 'id' as const };

    await saveEntra([byId]);

    const { config } = await readExisting('acme');
    expect(config?.provisioning.roleMappingRules).toEqual([byId]);
    await expect(saveEntra([byName])).rejects.toMatchObject({
      code: 'sso_group_rule_needs_id',
    });
  });

  it('wants an object ID for Entra and takes any claim value for SAML', async () => {
    const byId = { ...byName, matchBy: 'id' as const };
    await expect(saveEntra([byId])).rejects.toMatchObject({
      code: 'sso_group_rule_needs_object_id',
      status: 400,
    });
    await expect(saveSaml([byId])).resolves.toBeUndefined();
    await expect(saveSaml([{ ...byId, pattern: ' ' }])).rejects.toMatchObject({
      code: 'sso_group_rule_needs_id',
    });
  });

  it('leaves rules of other sources alone', async () => {
    await expect(
      saveEntra([
        { source: 'appRole', pattern: 'Admin*', targetRole: 'admin' },
      ]),
    ).resolves.toBeUndefined();
  });
});
