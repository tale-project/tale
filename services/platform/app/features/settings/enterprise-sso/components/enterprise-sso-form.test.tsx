import {
  ActiveEditorProvider,
  EditorActions,
  useActiveEditor,
} from '@tale/ui/editor';
import { Skeletonize } from '@tale/ui/skeleton-context';
import { act, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AbilityContext } from '@/app/context/ability-context';
import { defineAbilityFor } from '@/lib/permissions/ability';
import { AppError } from '@/lib/shared/errors/app-error';
import type { SsoConnectionView } from '@/lib/shared/schemas/enterprise_sso';
import { checkAccessibility } from '@/tests/utils/a11y';
import { render } from '@/tests/utils/render';

import { EnterpriseSsoForm } from './enterprise-sso-form';

const adminAbility = defineAbilityFor('admin');

// Capture the action mocks so individual tests can assert on them. Each hook
// returns the SAME stable mutation object so the test can read `.mutateAsync`.
// Declared via `vi.hoisted` so they exist when the hoisted `vi.mock` factory
// below runs.
const {
  upsertOidcMock,
  upsertSamlMock,
  testConnMock,
  revealClientIdMock,
  parseMetadataMock,
  toastMock,
} = vi.hoisted(() => ({
  upsertOidcMock: vi.fn().mockResolvedValue(null),
  upsertSamlMock: vi.fn().mockResolvedValue(null),
  testConnMock: vi.fn().mockResolvedValue({ valid: true }),
  revealClientIdMock: vi.fn().mockResolvedValue(null),
  parseMetadataMock: vi.fn().mockResolvedValue(null),
  toastMock: vi.fn(),
}));

vi.mock('@tale/ui/use-toast', () => ({
  useToast: () => ({ toast: toastMock }),
  toast: toastMock,
}));

vi.mock('../hooks/use-enterprise-sso', () => {
  const stub = (mutateAsync: ReturnType<typeof vi.fn>) => () => ({
    mutateAsync,
    mutate: vi.fn(),
    isPending: false,
  });
  return {
    useUpsertOidc: stub(upsertOidcMock),
    useUpsertSaml: stub(upsertSamlMock),
    useSetProvisioning: stub(vi.fn()),
    useTestSsoConnection: stub(testConnMock),
    useRevealOidcClientId: stub(revealClientIdMock),
    useParseSamlMetadata: stub(parseMetadataMock),
    useDisableSso: stub(vi.fn()),
    useRemoveSso: stub(vi.fn()),
    useRegenerateScimToken: stub(vi.fn()),
    useDisableScim: stub(vi.fn()),
  };
});

const connectedOidc: SsoConnectionView = {
  configured: true,
  enabled: true,
  protocol: 'oidc',
  displayName: 'Acme SSO',
  domain: 'acme.com',
  oidc: {
    providerId: 'entra-id',
    issuer: 'https://login.microsoftonline.com/tid/v2.0',
    scopes: ['openid', 'email', 'profile'],
    pkce: false,
  },
  saml: null,
  provisioning: {
    autoProvisionRole: true,
    defaultRole: 'member',
    roleMappingRules: [],
  },
  scim: {
    enabled: true,
    tokenPrefix: 'scim_1a2b3c4d…',
    tokenGeneratedAt: 1_700_000_000_000,
    lastUsedAt: null,
    baseUrl: 'https://app.example.com/scim/v2',
  },
  samlSpMetadataUrl: 'https://app.example.com/api/sso/saml/metadata',
  samlAcsUrl: 'https://app.example.com/api/sso/saml/acs',
  oidcCallbackUrl: 'https://app.example.com/api/sso/callback',
};
const connectedGenericOidc: SsoConnectionView = {
  ...connectedOidc,
  oidc: {
    ...connectedOidc.oidc!,
    providerId: 'generic-oidc',
    claimMappings: {
      email: 'profile.email',
      name: 'profile.full_name',
      groups: 'roles',
    },
  },
};

const samlConfig: SsoConnectionView = {
  ...connectedOidc,
  protocol: 'saml',
  oidc: null,
  saml: {
    idpEntityId: 'https://idp.example.com/entity',
    idpSsoUrl: 'https://idp.example.com/sso',
    idpCertificate:
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    hasSpKeypair: false,
  },
};

/** A SAML connection carrying an SP keypair + assertion/attribute options —
 *  the Advanced inputs round-trip them, and a stored key is kept on omit. */
const samlWithSpKeypair: SsoConnectionView = {
  ...samlConfig,
  saml: {
    idpEntityId: 'https://idp.example.com/entity',
    idpSsoUrl: 'https://idp.example.com/sso',
    idpCertificate:
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    spCertificate:
      '-----BEGIN CERTIFICATE-----\nSPCERT\n-----END CERTIFICATE-----',
    wantAssertionsSigned: true,
    wantAssertionsEncrypted: false,
    attributeMappings: { email: 'mail' },
    hasSpKeypair: true,
  },
};

/** A stored OAuth2 connection with explicit endpoints (no OIDC discovery). */
const oauth2Config: SsoConnectionView = {
  ...connectedOidc,
  protocol: 'oauth2',
  oidc: {
    providerId: 'oauth2',
    issuer: 'https://auth.acme.com',
    authorizationEndpoint: 'https://auth.acme.com/authorize',
    tokenEndpoint: 'https://auth.acme.com/token',
    userinfoEndpoint: 'https://auth.acme.com/userinfo',
    scopes: ['openid', 'email'],
    pkce: true,
  },
  saml: null,
};

/** An unconfigured-but-loaded connection view (the backend default). */
const unconfigured: SsoConnectionView = {
  configured: false,
  enabled: false,
  protocol: null,
  displayName: null,
  domain: null,
  oidc: null,
  saml: null,
  provisioning: {
    autoProvisionRole: false,
    defaultRole: 'member',
    roleMappingRules: [],
  },
  scim: {
    enabled: false,
    tokenPrefix: null,
    tokenGeneratedAt: null,
    lastUsedAt: null,
    baseUrl: null,
  },
  samlSpMetadataUrl: null,
  samlAcsUrl: null,
  oidcCallbackUrl: null,
};

/**
 * Renders the form alongside the header Save/Discard cluster (driven by the
 * active-editor registry the form registers into), under an admin ability so
 * the editable fieldset + Save button are present. Mirrors how the settings
 * layout wires the editor into the page header.
 */
function HeaderSlot() {
  const controller = useActiveEditor();
  if (!controller) return null;
  return <EditorActions controller={controller} entityKind="settings" />;
}

function renderForm(config: SsoConnectionView | undefined) {
  return render(
    <AbilityContext.Provider value={adminAbility}>
      <ActiveEditorProvider>
        <HeaderSlot />
        <EnterpriseSsoForm organizationId="org-1" config={config} />
      </ActiveEditorProvider>
    </AbilityContext.Provider>,
  );
}

function Bare({ children }: { children: ReactNode }) {
  return (
    <AbilityContext.Provider value={adminAbility}>
      <ActiveEditorProvider>{children}</ActiveEditorProvider>
    </AbilityContext.Provider>
  );
}

describe('EnterpriseSsoForm accessibility', () => {
  it('passes axe when unconfigured (defaults to OIDC)', async () => {
    const { container } = render(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={unconfigured} />
      </Bare>,
    );
    await checkAccessibility(container);
  });

  it('passes axe with a connected OIDC + SCIM connection', async () => {
    const { container } = render(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={connectedOidc} />
      </Bare>,
    );
    await checkAccessibility(container);
  });

  it('passes axe with a SAML connection', async () => {
    const { container } = render(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={samlConfig} />
      </Bare>,
    );
    await checkAccessibility(container);
  });
});

describe('EnterpriseSsoForm validation + save', () => {
  it('blocks save and shows an inline error when a required field is empty', async () => {
    const { user } = renderForm(unconfigured);

    // Clear the required display name → the schema marks the form invalid.
    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);

    const saveButton = await screen.findByRole('button', { name: /^save$/i });

    // `isValid` gates the Save button regardless of validation timing, so it
    // disables as soon as the field is empty.
    await waitFor(() => {
      expect(saveButton).toBeDisabled();
    });

    // Blur the field so the inline error surfaces (shared `mode: 'onTouched'`
    // default, #1943 — the error does not render on the first keystroke).
    await user.tab();
    await waitFor(() => {
      const errors = screen.getAllByText(/this field is required/i);
      expect(errors.length).toBeGreaterThan(0);
    });

    expect(upsertOidcMock).not.toHaveBeenCalled();
  });

  it('preserves stored Generic OIDC claim mappings on an unrelated edit', async () => {
    upsertOidcMock.mockClear();
    // The read view omits the client id; the form reveals it on mount and the
    // schema requires it, so seed the reveal or Save never enables.
    revealClientIdMock.mockResolvedValueOnce('client-123');
    const { user } = renderForm(connectedGenericOidc);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertOidcMock).toHaveBeenCalledTimes(1));
    expect(upsertOidcMock.mock.calls[0][0].claimMappings).toEqual({
      email: 'profile.email',
      name: 'profile.full_name',
      groups: 'roles',
    });
  });

  it('saves a valid OIDC connection via upsertOidc', async () => {
    upsertOidcMock.mockClear();
    const { user } = renderForm(unconfigured);

    // Fill the OIDC-required fields for a NEW (unconfigured) connection.
    await user.clear(screen.getByRole('textbox', { name: /display name/i }));
    await user.type(
      screen.getByRole('textbox', { name: /display name/i }),
      'Acme SSO',
    );
    await user.type(
      screen.getByRole('textbox', { name: /issuer url/i }),
      'https://login.example.com',
    );
    await user.type(
      screen.getByRole('textbox', { name: /^client id$/i }),
      'client-123',
    );
    await user.type(
      screen.getByLabelText(/^client secret$/i, { selector: 'input' }),
      'super-secret',
    );

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());

    await user.click(saveButton);

    await waitFor(() => {
      expect(upsertOidcMock).toHaveBeenCalledTimes(1);
    });
    const args = upsertOidcMock.mock.calls[0][0];
    expect(args).toMatchObject({
      organizationId: 'org-1',
      providerId: 'entra-id',
      issuer: 'https://login.example.com',
      clientId: 'client-123',
      clientSecret: 'super-secret',
    });
    expect(upsertSamlMock).not.toHaveBeenCalled();
  });

  it('reports a successful save through the cluster only — no page toast', async () => {
    // Save feedback belongs to the `EditorActions` cluster: it flashes "Saved"
    // on its own, so a page toast here would report one save twice.
    upsertSamlMock.mockClear();
    toastMock.mockClear();
    const { user } = renderForm(samlConfig);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertSamlMock).toHaveBeenCalledTimes(1));
    expect(toastMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/^saved$/i)).toBeInTheDocument();
  });

  it('pins a rejected client secret under its own input instead of toasting', async () => {
    // A field-mappable server error routes through `mapServerError`, so it
    // renders under the client-secret input and raises no toast at all.
    upsertOidcMock.mockClear();
    toastMock.mockClear();
    upsertOidcMock.mockRejectedValueOnce(
      new AppError({ code: 'sso_client_secret_required' }),
    );
    // The read view omits the client id; the form reveals it on mount and the
    // schema requires it, so seed the reveal or Save never enables.
    revealClientIdMock.mockResolvedValueOnce('client-123');
    const { user } = renderForm(connectedOidc);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    expect(
      await screen.findByText(/a client secret is required/i),
    ).toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('surfaces any other save failure as the cluster’s one destructive toast', async () => {
    upsertOidcMock.mockClear();
    toastMock.mockClear();
    upsertOidcMock.mockRejectedValueOnce(new Error('boom'));
    revealClientIdMock.mockResolvedValueOnce('client-123');
    const { user } = renderForm(connectedOidc);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(toastMock).toHaveBeenCalledWith({
      title: 'Save',
      description: "Couldn't save",
      variant: 'destructive',
    });
  });

  it('saves role rules in the order the admin arranged them', async () => {
    // The first matching rule wins at sign-in, so the list order IS the
    // precedence: moving a rule has to reach the saved payload.
    upsertOidcMock.mockClear();
    revealClientIdMock.mockResolvedValueOnce('client-123');
    const { user } = renderForm({
      ...connectedOidc,
      provisioning: {
        ...connectedOidc.provisioning,
        roleMappingRules: [
          { source: 'appRole', pattern: 'Employee', targetRole: 'member' },
          { source: 'appRole', pattern: 'Administrator', targetRole: 'admin' },
        ],
      },
    });

    expect(
      screen.getByText(/checked from top to bottom and the first match/i),
    ).toBeInTheDocument();
    // The fieldset stays disabled until the stored connection has loaded,
    // and that load re-renders the rows — so query the buttons afresh.
    const moveDown = () => screen.getAllByRole('button', { name: 'Move down' });
    await waitFor(() => expect(moveDown()[0]).toBeEnabled());
    expect(
      screen.getAllByRole('button', { name: 'Move up' })[0],
    ).toBeDisabled();

    await user.click(moveDown()[0]);
    expect(
      screen
        .getAllByRole('textbox', { name: /matches value/i })
        .map((input) => (input as HTMLInputElement).value),
    ).toEqual(['Administrator', 'Employee']);

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertOidcMock).toHaveBeenCalledTimes(1));
    expect(upsertOidcMock.mock.calls[0][0].roleMappingRules).toEqual([
      { source: 'appRole', pattern: 'Administrator', targetRole: 'admin' },
      { source: 'appRole', pattern: 'Employee', targetRole: 'member' },
    ]);
  });

  it('round-trips a stored OAuth2 connection’s endpoints into the edit form', async () => {
    // Regression: the read view now carries the explicit OAuth2 endpoints, so
    // the form must seed them — otherwise editing an existing connection blanks
    // its required endpoints and a re-save would wipe them.
    renderForm(oauth2Config);

    expect(
      await screen.findByRole('textbox', { name: /authorization endpoint/i }),
    ).toHaveValue('https://auth.acme.com/authorize');
    expect(
      screen.getByRole('textbox', { name: /token endpoint/i }),
    ).toHaveValue('https://auth.acme.com/token');
    expect(
      screen.getByRole('textbox', { name: /userinfo endpoint/i }),
    ).toHaveValue('https://auth.acme.com/userinfo');
  });

  it('round-trips stored SAML SP options through the Advanced inputs on re-save', async () => {
    // The SP certificate, the assertion switches and the attribute names are
    // seeded into the Advanced inputs and saved back as stored; the private
    // key is a secret the view never carries, so it is omitted (= keep).
    upsertSamlMock.mockClear();
    const { user } = renderForm(samlWithSpKeypair);

    expect(
      screen.getByRole('textbox', { name: /sp certificate/i }),
    ).toHaveValue(
      '-----BEGIN CERTIFICATE-----\nSPCERT\n-----END CERTIFICATE-----',
    );
    expect(
      screen.getByRole('switch', { name: /require signed assertions/i }),
    ).toBeChecked();
    expect(
      screen.getByRole('switch', { name: /require encrypted assertions/i }),
    ).not.toBeChecked();
    expect(
      screen.getByRole('textbox', { name: /email attribute/i }),
    ).toHaveValue('mail');

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertSamlMock).toHaveBeenCalledTimes(1));
    expect(upsertSamlMock.mock.calls[0][0]).toMatchObject({
      spCertificate:
        '-----BEGIN CERTIFICATE-----\nSPCERT\n-----END CERTIFICATE-----',
      wantAssertionsSigned: true,
      wantAssertionsEncrypted: false,
      attributeMappings: { email: 'mail' },
    });
    // Omitted on the wire (`undefined` never serialises) → the backend keeps it.
    expect(upsertSamlMock.mock.calls[0][0].spPrivateKey).toBeUndefined();
  });

  it('saves a typed SP keypair, the encryption switch and attribute names (SAML Advanced)', async () => {
    upsertSamlMock.mockClear();
    const { user } = renderForm(samlConfig);

    // Advanced is a closed disclosure; its inputs are in the DOM already.
    const spCert = screen.getByRole('textbox', { name: /sp certificate/i });
    expect(spCert.closest('details')).not.toHaveAttribute('open');
    await user.type(spCert, 'CERT');
    await user.type(
      screen.getByRole('textbox', { name: /sp private key/i }),
      'KEY',
    );
    await user.click(
      screen.getByRole('switch', { name: /require encrypted assertions/i }),
    );
    await user.type(
      screen.getByRole('textbox', { name: /groups attribute/i }),
      'memberOf',
    );

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertSamlMock).toHaveBeenCalledTimes(1));
    expect(upsertSamlMock.mock.calls[0][0]).toMatchObject({
      spCertificate: 'CERT',
      spPrivateKey: 'KEY',
      wantAssertionsSigned: true,
      wantAssertionsEncrypted: true,
      attributeMappings: { groups: 'memberOf' },
    });
  });

  it('blocks requiring encrypted assertions without an SP private key', async () => {
    // No key stored (hasSpKeypair false) and none typed: the toggle alone
    // would persist a connection that refuses every login, so the save is
    // refused under the key field and never reaches the backend.
    upsertSamlMock.mockClear();
    const { user } = renderForm(samlConfig);

    await user.click(
      screen.getByRole('switch', { name: /require encrypted assertions/i }),
    );
    // `isValid` gates Save, so it stays disabled while the key is missing …
    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeDisabled());

    // … and the inline error surfaces under the key field once it is touched
    // (shared `mode: 'onTouched'`).
    await user.click(screen.getByRole('textbox', { name: /sp private key/i }));
    await user.tab();
    expect(
      await screen.findByText(/an sp private key is required/i),
    ).toBeInTheDocument();
    expect(upsertSamlMock).not.toHaveBeenCalled();
  });

  it('pins a rejected SP key under its own input instead of toasting', async () => {
    // A stored key satisfies the client-side check; the backend still
    // decides (sso_sp_key_required) and its answer lands under the field.
    upsertSamlMock.mockClear();
    toastMock.mockClear();
    upsertSamlMock.mockRejectedValueOnce(
      new AppError({ code: 'sso_sp_key_required' }),
    );
    const { user } = renderForm(samlWithSpKeypair);

    await user.click(
      screen.getByRole('switch', { name: /require encrypted assertions/i }),
    );
    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    expect(
      await screen.findByText(/an sp private key is required/i),
    ).toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('does not log uncontrolled→controlled warnings when config resolves after load', async () => {
    // Regression (#2095): the Select/Switch fields must be controlled from the
    // first render. When `config` is undefined the seeded `data` is undefined,
    // so `field.value` is undefined — without a defined fallback the controls
    // mount uncontrolled, then warn once `config` hydrates them.
    // Radix's `useControllableState` reports the transition via `console.warn`
    // (React's native uncontrolled→controlled warning targets DOM inputs; these
    // are button-based Radix controls), so spy on `warn`.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { rerender } = renderForm(undefined);

      // Resolve the config — the form seeds its real values.
      rerender(
        <AbilityContext.Provider value={adminAbility}>
          <ActiveEditorProvider>
            <HeaderSlot />
            <EnterpriseSsoForm organizationId="org-1" config={connectedOidc} />
          </ActiveEditorProvider>
        </AbilityContext.Provider>,
      );

      await screen.findByDisplayValue('Acme SSO');

      const warned = warnSpy.mock.calls.some((call) =>
        call.some(
          (arg) =>
            typeof arg === 'string' && /uncontrolled.*controlled/i.test(arg),
        ),
      );
      expect(warned).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('blocks the test action and does not call testConnection when invalid', async () => {
    testConnMock.mockClear();
    const { user } = renderForm(unconfigured);

    // Issuer + client id are empty → Test must short-circuit.
    const testButton = screen.getByRole('button', { name: /test connection/i });
    await user.click(testButton);

    await waitFor(() => {
      expect(testConnMock).not.toHaveBeenCalled();
    });
    const errors = await screen.findAllByText(/this field is required/i);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('requires a client secret when switching a SAML connection to OIDC (#2057)', async () => {
    upsertOidcMock.mockClear();
    const { user } = renderForm(samlConfig);

    // Switch the protocol SAML → Microsoft Entra ID.
    await user.click(screen.getByRole('combobox', { name: /protocol/i }));
    await user.click(
      await screen.findByRole('option', { name: /microsoft entra id/i }),
    );

    // A SAML-only connection has no stored OIDC secret to reuse, so a blank
    // secret must keep Save blocked even though issuer + client id are filled.
    await user.type(
      screen.getByRole('textbox', { name: /issuer url/i }),
      'https://login.example.com',
    );
    await user.type(
      screen.getByRole('textbox', { name: /^client id$/i }),
      'client-123',
    );

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeDisabled());
    expect(upsertOidcMock).not.toHaveBeenCalled();
  });

  it('mounts controls defined so no uncontrolled→controlled warning fires as config loads (#2095)', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={undefined} />
      </Bare>,
    );
    rerender(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={connectedOidc} />
      </Bare>,
    );
    const warned = errorSpy.mock.calls.some((call) =>
      /uncontrolled to controlled|controlled to uncontrolled|changing an uncontrolled|changing a controlled/i.test(
        String(call[0]),
      ),
    );
    errorSpy.mockRestore();
    expect(warned).toBe(false);
  });

  it('drives the provisioning payload from the shared toggle rows (#2383)', async () => {
    upsertOidcMock.mockClear();
    revealClientIdMock.mockResolvedValueOnce('client-xyz');
    const { user } = renderForm(connectedOidc);

    // Wait for the stored client id to be revealed so the OIDC form is valid.
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /^client id$/i })).toHaveValue(
        'client-xyz',
      ),
    );

    // The toggles are `SettingsToggleRow`s now — the switch's accessible name
    // is the row label. Flip role mapping off (the fixture stores it on).
    const autoRole = screen.getByRole('switch', {
      name: /auto-assign roles from the idp/i,
    });
    expect(autoRole).toBeChecked();
    await user.click(autoRole);
    // Teams follow the group links; the sync by name has no switch any more.
    expect(
      screen.queryByRole('switch', { name: /sync idp groups to teams/i }),
    ).not.toBeInTheDocument();

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    // Same payload shape as before the primitives rebuild.
    await waitFor(() => expect(upsertOidcMock).toHaveBeenCalledTimes(1));
    expect(upsertOidcMock.mock.calls[0][0]).toMatchObject({
      organizationId: 'org-1',
      autoProvisionRole: false,
      defaultRole: 'member',
    });
    expect(upsertOidcMock.mock.calls[0][0]).not.toHaveProperty(
      'autoProvisionTeam',
    );
    expect(upsertOidcMock.mock.calls[0][0]).not.toHaveProperty('excludeGroups');
  });

  it('renders the setup guide as a collapsible, closed by default (#2383)', () => {
    renderForm(connectedOidc);
    // The form carries several <details> now (Advanced, setup guide) — anchor
    // on the guide's own summary text.
    const details = screen.getByText(/setup guide/i).closest('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
  });

  it('adds a role-mapping rule and saves it (#2085[12])', async () => {
    upsertOidcMock.mockClear();
    revealClientIdMock.mockResolvedValueOnce('client-xyz');
    const { user } = renderForm(connectedOidc);

    // Wait for the stored client id to be revealed so the OIDC form is valid.
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /^client id$/i })).toHaveValue(
        'client-xyz',
      ),
    );

    // The editor is visible (the connection auto-provisions roles). Add a rule
    // mapping an IdP group, by its object ID, to the default member role.
    await user.click(screen.getByRole('button', { name: /add rule/i }));
    const groupId = screen.getByLabelText(/^group id/i);
    await user.type(groupId, 'Engineering');
    // Blur the field so the inline error surfaces.
    await user.tab();
    expect(
      await screen.findByText(/enter the group's object id/i),
    ).toBeInTheDocument();
    await user.clear(groupId);
    await user.type(groupId, '11111111-2222-4333-8444-555555555555');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertOidcMock).toHaveBeenCalledTimes(1));
    expect(upsertOidcMock.mock.calls[0][0].roleMappingRules).toEqual([
      {
        source: 'group',
        pattern: '11111111-2222-4333-8444-555555555555',
        targetRole: 'member',
        matchBy: 'id',
      },
    ]);
  });

  it('marks a group rule by name for review and switches it to the ID [SSO-R24]', async () => {
    upsertSamlMock.mockClear();
    const { user } = renderForm({
      ...samlConfig,
      provisioning: {
        ...samlConfig.provisioning,
        roleMappingRules: [
          { source: 'group', pattern: 'Ops', targetRole: 'admin' },
        ],
      },
    });

    expect(
      screen.getByText(/review this rule: it matches by group name/i),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^group name/i)).toBeDisabled();

    const switchButton = () =>
      screen.getByRole('button', { name: /match by group id/i });
    await waitFor(() => expect(switchButton()).toBeEnabled());
    await user.click(switchButton());

    expect(
      screen.queryByText(/review this rule: it matches by group name/i),
    ).not.toBeInTheDocument();
    const groupId = screen.getByLabelText(/^group id/i);
    expect(groupId).toBeEnabled();
    await user.clear(groupId);
    await user.type(groupId, 'id-ops');

    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => expect(upsertSamlMock).toHaveBeenCalledTimes(1));
    expect(upsertSamlMock.mock.calls[0][0].roleMappingRules).toEqual([
      {
        source: 'group',
        pattern: 'id-ops',
        targetRole: 'admin',
        matchBy: 'id',
      },
    ]);
  });
});

describe('EnterpriseSsoForm deployment warnings + redirect URL (A2.1)', () => {
  it('shows the redirect URL up-front for an OIDC connection', () => {
    renderForm(connectedOidc);
    // The dedicated "Redirect URL to register in Entra" field renders the
    // callback URL admins must paste into the IdP (not buried in the guide).
    expect(
      screen.getByText(/redirect url to register in entra/i),
    ).toBeInTheDocument();
    const redirectUrls = screen.getAllByText(
      'https://app.example.com/api/sso/callback',
    );
    expect(redirectUrls.length).toBeGreaterThan(0);
  });

  it('masks the redirect URL in place while the connection loads', () => {
    render(
      <Bare>
        <Skeletonize loading>
          <EnterpriseSsoForm organizationId="org-1" config={undefined} />
        </Skeletonize>
      </Bare>,
    );
    expect(
      screen.getByText(/redirect url to register in entra/i),
    ).toBeInTheDocument();
    // A pill-shaped mask, not "no URL" that then changes to one.
    expect(screen.queryByText('—')).toBeNull();
  });

  it('warns when the callback URL is empty (SITE_URL unset)', () => {
    // The unconfigured fixture has oidcCallbackUrl: null → SITE_URL is unset,
    // so the callback URL will be empty (the top cause of a failed sign-in).
    renderForm(unconfigured);
    expect(
      screen.getByText(/deployment not fully configured for sso/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/site_url is not set/i)).toBeInTheDocument();
  });

  it('warns when BETTER_AUTH_SECRET is unset (server-reported)', () => {
    renderForm({
      ...connectedOidc,
      deployment: {
        siteUrlSet: true,
        basePathSet: true,
        authSecretSet: false,
      },
    });
    expect(
      screen.getByText(/deployment not fully configured for sso/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/better_auth_secret is not set/i),
    ).toBeInTheDocument();
  });

  it('shows no deployment warning when the env is healthy', () => {
    renderForm({
      ...connectedOidc,
      deployment: {
        siteUrlSet: true,
        basePathSet: true,
        authSecretSet: true,
      },
    });
    expect(
      screen.queryByText(/deployment not fully configured for sso/i),
    ).not.toBeInTheDocument();
  });
});

describe('EnterpriseSsoForm multi-org email-domain warning', () => {
  it('does not render a domain field or domain warning', () => {
    renderForm({
      ...connectedOidc,
      domain: null,
      otherOrgsEnabled: true,
    });
    expect(screen.queryByLabelText(/email domain/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no email domain set/i)).not.toBeInTheDocument();
  });
});

describe('EnterpriseSsoForm IdP metadata import (#2652)', () => {
  beforeEach(() => {
    parseMetadataMock.mockReset();
    toastMock.mockClear();
  });

  it('imports metadata from a URL and fills the three SAML fields, still editable', async () => {
    parseMetadataMock.mockResolvedValueOnce({
      idpEntityId: 'https://sts.example.net/entity',
      idpSsoUrl: 'https://sts.example.net/saml2',
      idpCertificate:
        '-----BEGIN CERTIFICATE-----\nIMPORTED\n-----END CERTIFICATE-----',
    });
    const { user } = renderForm(samlConfig);

    await user.click(screen.getByLabelText(/^metadata url$/i));
    await user.paste('https://idp.example.com/federationmetadata.xml');
    await user.click(screen.getByRole('button', { name: /^import$/i }));

    await waitFor(() =>
      expect(parseMetadataMock).toHaveBeenCalledWith({
        organizationId: 'org-1',
        url: 'https://idp.example.com/federationmetadata.xml',
      }),
    );
    const entityId = screen.getByRole('textbox', { name: /idp entity id/i });
    await waitFor(() =>
      expect(entityId).toHaveValue('https://sts.example.net/entity'),
    );
    expect(
      screen.getByRole('textbox', { name: /idp sign-on url/i }),
    ).toHaveValue('https://sts.example.net/saml2');
    expect(
      screen.getByRole('textbox', { name: /idp signing certificate/i }),
    ).toHaveValue(
      '-----BEGIN CERTIFICATE-----\nIMPORTED\n-----END CERTIFICATE-----',
    );
    // Importing is the draft; the fields stay editable as the review step.
    expect(entityId).not.toHaveAttribute('readonly');
    await user.type(entityId, '2');
    expect(entityId).toHaveValue('https://sts.example.net/entity2');
  });

  it('parses an uploaded XML file through the server action', async () => {
    parseMetadataMock.mockResolvedValueOnce({
      idpEntityId: 'https://sts.example.net/entity',
      idpSsoUrl: 'https://sts.example.net/saml2',
      idpCertificate:
        '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----',
    });
    const { user, container } = renderForm(samlConfig);

    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const file = new File(['<EntityDescriptor/>'], 'metadata.xml', {
      type: 'text/xml',
    });
    if (fileInput) await user.upload(fileInput, file);

    await waitFor(() =>
      expect(parseMetadataMock).toHaveBeenCalledWith({
        organizationId: 'org-1',
        xml: '<EntityDescriptor/>',
      }),
    );
  });

  it('rejects an oversized upload client-side without calling the action', async () => {
    const { user, container } = renderForm(samlConfig);

    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    // 1 MiB + 1 byte — just over the server's MAX_SAML_METADATA_BYTES mirror.
    const oversized = new File([new Uint8Array(1_048_577)], 'metadata.xml', {
      type: 'text/xml',
    });
    if (fileInput) await user.upload(fileInput, oversized);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith({
        title: expect.stringMatching(/too large/i),
        variant: 'destructive',
      }),
    );
    expect(parseMetadataMock).not.toHaveBeenCalled();
  });

  it('maps a stable server error code to its localized message', async () => {
    parseMetadataMock.mockRejectedValueOnce(
      new AppError({ code: 'sso_metadata_not_idp' }),
    );
    const { user } = renderForm(samlConfig);

    await user.click(screen.getByLabelText(/^metadata url$/i));
    await user.paste('https://idp.example.com/meta.xml');
    await user.click(screen.getByRole('button', { name: /^import$/i }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith({
        title: expect.stringMatching(/describes no identity provider/i),
        variant: 'destructive',
      }),
    );
    // The stored values stay untouched on failure.
    expect(screen.getByRole('textbox', { name: /idp entity id/i })).toHaveValue(
      'https://idp.example.com/entity',
    );
  });
});

describe('EnterpriseSsoForm per-protocol display name (#2652)', () => {
  it('follows the protocol switch while the name is still a default', async () => {
    const { user } = renderForm(unconfigured);

    // Unconfigured seeds the Entra default.
    const displayName = screen.getByRole('textbox', { name: /display name/i });
    expect(displayName).toHaveValue('Microsoft Entra ID');

    await user.click(screen.getByRole('combobox', { name: /protocol/i }));
    await user.click(await screen.findByRole('option', { name: /saml 2\.0/i }));
    expect(displayName).toHaveValue('SAML SSO');
  });

  it('never overwrites a customized name on protocol switch', async () => {
    const { user } = renderForm(unconfigured);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Acme corporate login');

    await user.click(screen.getByRole('combobox', { name: /protocol/i }));
    await user.click(await screen.findByRole('option', { name: /saml 2\.0/i }));
    expect(displayName).toHaveValue('Acme corporate login');
  });

  it('keeps a stored custom name over the protocol default', () => {
    renderForm(samlConfig); // displayName: 'Acme SSO'
    expect(screen.getByRole('textbox', { name: /display name/i })).toHaveValue(
      'Acme SSO',
    );
  });
});

describe('EnterpriseSsoForm Save follows a value the form fills (#5260)', () => {
  it('clears the stale error and enables Save when a protocol switch fills an emptied name', async () => {
    revealClientIdMock.mockResolvedValueOnce('client-123');
    const { user } = renderForm(connectedOidc);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /^client id$/i })).toHaveValue(
        'client-123',
      ),
    );

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await user.clear(displayName);
    await user.tab();
    await waitFor(() => expect(saveButton).toBeDisabled());
    expect(screen.getByText(/this field is required/i)).toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: /protocol/i }));
    await user.click(
      await screen.findByRole('option', { name: /generic oidc/i }),
    );

    expect(displayName).toHaveValue('OIDC SSO');
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(
      screen.queryByText(/this field is required/i),
    ).not.toBeInTheDocument();
  });

  it('enables Save when the client id reveal returns after an edit', async () => {
    const reveal = Promise.withResolvers<string>();
    revealClientIdMock.mockReturnValueOnce(reveal.promise);
    const { user } = renderForm(connectedOidc);

    // The edit lands first: RHF judges it with the client id still empty.
    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.clear(displayName);
    await user.type(displayName, 'Renamed SSO');
    const saveButton = await screen.findByRole('button', { name: /^save$/i });
    await waitFor(() => expect(saveButton).toBeDisabled());

    await act(async () => reveal.resolve('client-123'));

    expect(screen.getByRole('textbox', { name: /^client id$/i })).toHaveValue(
      'client-123',
    );
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(
      screen.queryByText(/this field is required/i),
    ).not.toBeInTheDocument();
  });

  it('clears the error the empty client id showed when the reveal lands after an edit', async () => {
    const reveal = Promise.withResolvers<string>();
    revealClientIdMock.mockReturnValueOnce(reveal.promise);
    const { user } = renderForm(connectedOidc);

    const displayName = screen.getByRole('textbox', { name: /display name/i });
    await user.type(displayName, ' (EU)');
    const clientId = screen.getByRole('textbox', { name: /^client id$/i });
    await user.click(clientId);
    await user.tab();
    expect(
      await screen.findByText(/this field is required/i),
    ).toBeInTheDocument();

    await act(async () => reveal.resolve('client-123'));

    expect(clientId).toHaveValue('client-123');
    await waitFor(() =>
      expect(
        screen.queryByText(/this field is required/i),
      ).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByRole('button', { name: /^save$/i }),
    ).toBeEnabled();
  });
});

describe('EnterpriseSsoForm PKCE under Advanced (#2653)', () => {
  it('renders the PKCE toggle inside a closed Advanced disclosure, default unchanged', () => {
    renderForm(unconfigured);

    const pkce = screen.getByRole('switch', { name: /use pkce/i });
    const details = pkce.closest('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent(/advanced/i);
    // Default stays on — moving the control must not change behaviour.
    expect(pkce).toHaveAttribute('aria-checked', 'true');
  });
});

/**
 * Multi-domain deployments (ADDITIONAL_SITE_URLS) return a browser to the
 * domain it signed in on, so the IdP needs EVERY domain's callback / ACS URL
 * registered — not just the canonical one. The form has to show them, or an
 * admin silently registers one domain and the others fail at sign-in.
 */
describe('EnterpriseSsoForm — additional site domains', () => {
  const oidcMultiDomain: SsoConnectionView = {
    ...connectedOidc,
    additionalCallbackUrls: [
      'https://tale.partner.example/api/sso/callback',
      'https://app.other.example/api/sso/callback',
    ],
  };

  it('lists every domain’s OIDC callback URL, labelled by host', async () => {
    renderForm(oidcMultiDomain);
    // The canonical one is still there (twice: the sign-in section and the
    // setup guide both show it)…
    expect(
      (await screen.findAllByText('https://app.example.com/api/sso/callback'))
        .length,
    ).toBeGreaterThan(0);
    // …and each additional domain gets its own row, named by its host so the
    // admin can tell which registration each belongs to.
    expect(
      screen.getAllByText('https://tale.partner.example/api/sso/callback')
        .length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText('https://app.other.example/api/sso/callback').length,
    ).toBeGreaterThan(0);
    // The row label names the host it belongs to.
    expect(
      screen.getAllByText(/\(tale\.partner\.example\)/).length,
    ).toBeGreaterThan(0);
  });

  it('lists every domain’s SAML ACS URL', async () => {
    renderForm({
      ...samlConfig,
      additionalSamlAcsUrls: ['https://tale.partner.example/api/sso/saml/acs'],
    });
    expect(
      await screen.findByText('https://app.example.com/api/sso/saml/acs'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('https://tale.partner.example/api/sso/saml/acs'),
    ).toBeInTheDocument();
  });

  it('shows nothing extra on a single-domain deployment', async () => {
    renderForm(connectedOidc);
    expect(
      (await screen.findAllByText('https://app.example.com/api/sso/callback'))
        .length,
    ).toBeGreaterThan(0);
    // No stray row, and no empty-value placeholder from an absent list.
    expect(screen.queryByText(/partner\.example/)).not.toBeInTheDocument();
  });

  it('passes axe with several domains listed', async () => {
    const { container } = render(
      <Bare>
        <EnterpriseSsoForm organizationId="org-1" config={oidcMultiDomain} />
      </Bare>,
    );
    await checkAccessibility(container);
  });
});
