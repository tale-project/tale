// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import {
  ActiveEditorProvider,
  useActiveEditor,
  type EditorController,
} from '@tale/ui/editor';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { i18n } from '@/lib/i18n/i18n';
import { adjustColorForTheme, deriveAccentPalette } from '@/lib/utils/color';
import {
  SESSION_ENDED,
  SHIPPED_LOCALES,
  forgetSavedLocale,
  lapsedSessionRefusal,
  saveLocale,
} from '@/tests/utils/lapsed-session';
import { render, screen } from '@/tests/utils/render';

// Mock next-intl
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

// Mock toast (one shared spy, so a failure toast is assertable)
const mockToast = vi.hoisted(() => vi.fn());
vi.mock('@tale/ui/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

// Mock branding mutations; each write answers the branding version it left.
const mockMutateAsync = vi.fn().mockResolvedValue({ hash: 'saved' });
const mockDeleteImage = vi
  .fn()
  .mockResolvedValue({ hash: 'removed', previousHash: 'saved' });
const mockSaveImage = vi.fn().mockResolvedValue({
  filename: 'favicon-light.png',
  hash: 'derived',
  previousHash: 'h-logo',
});
vi.mock('../hooks/mutations', () => ({
  useSaveBranding: () => ({ mutateAsync: mockMutateAsync }),
  useSnapshotBrandingHistory: () => ({ mutateAsync: mockMutateAsync }),
  useDeleteImage: () => ({ mutateAsync: mockDeleteImage }),
  useSaveImage: () => ({ mutateAsync: mockSaveImage }),
}));

// The header's Reset action registers through the settings-header slot; the
// capture stands in for the header so a test can press it.
const registeredActions = {
  current: [] as { label: string; onClick: () => void; disabled?: boolean }[],
};
vi.mock(
  '@/app/features/settings/components/settings-secondary-action-context',
  () => ({
    useRegisterSettingsSecondaryAction: (
      actions: { label: string; onClick: () => void; disabled?: boolean }[],
    ) => {
      registeredActions.current = actions;
    },
  }),
);

// Mock favicon derivation (jsdom has no canvas; the predicate is tested
// directly in derive-favicon.test.ts).
const mockDerive = vi.fn().mockResolvedValue('BASE64PNG');
vi.mock('@/lib/utils/image/derive-favicon', () => ({
  deriveFaviconPngBase64: (file: File) => mockDerive(file),
  shouldDeriveFavicon: () => true,
}));

// Mock branding context
vi.mock('@/app/components/branding/branding-provider', () => ({
  useBrandingContext: () => ({ refetch: vi.fn() }),
}));

// Controllable theme — the accent picker converts dark-mode picks to their
// light-mode equivalent before storing.
const mockTheme = { resolvedTheme: 'light' as 'light' | 'dark' };
vi.mock('@tale/ui/theme', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tale/ui/theme')>();
  return {
    ...original,
    useTheme: () => ({ resolvedTheme: mockTheme.resolvedTheme }),
  };
});

// Mock Image component
vi.mock('@/app/components/image', () => ({
  Image: (props: Record<string, unknown>) => (
    <img src={props.src as string} alt={props.alt as string} />
  ),
}));

// Mock ImageUploadField — clicking reports the write's versions, as the
// field does, and fires `onUpload(filename, file)` so the form's upload
// wiring (incl. favicon derivation) can be exercised.
vi.mock('./image-upload-field', () => ({
  ImageUploadField: (props: {
    ariaLabel?: string;
    label?: string;
    imageType: string;
    onWritten?: (written: { hash: string; previousHash: null }) => void;
    onUpload: (filename: string, file: File) => void;
  }) => (
    <button
      type="button"
      data-testid={`upload-${props.imageType}`}
      onClick={() => {
        props.onWritten?.({ hash: `h-${props.imageType}`, previousHash: null });
        props.onUpload(
          `${props.imageType}.png`,
          new File(['x'], `${props.imageType}.png`, { type: 'image/png' }),
        );
      }}
    >
      {props.label ?? 'upload'}
    </button>
  ),
}));

import { checkAccessibility } from '@/tests/utils/a11y';

import { BrandingForm } from './branding-form';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockTheme.resolvedTheme = 'light';
});

/** The accent the form last handed its preview. */
function lastPreviewAccent(onPreviewChange: ReturnType<typeof vi.fn>) {
  const [data] = onPreviewChange.mock.lastCall ?? [];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mock's one argument is the preview payload
  return (data as { accentColor?: string } | undefined)?.accentColor;
}

describe('BrandingForm', () => {
  const defaultProps = {
    organizationId: 'org_test',
    onPreviewChange: vi.fn(),
  };

  it('renders the editable branding fields (no app-name / text-logo)', () => {
    render(<BrandingForm {...defaultProps} />);

    expect(screen.getByText('Logo')).toBeInTheDocument();
    expect(screen.getByText('Favicon')).toBeInTheDocument();
    expect(screen.getByText('Accent color')).toBeInTheDocument();

    // App name and text logo are no longer editable — the chrome follows the
    // organization's name. The brand color was dropped for the single accent
    // color (#1960).
    expect(screen.queryByText('branding.appName')).not.toBeInTheDocument();
    expect(screen.queryByText('branding.textLogo')).not.toBeInTheDocument();
    expect(screen.queryByText('branding.brandColor')).not.toBeInTheDocument();
  });

  it('feeds the organization name into the preview', () => {
    const onPreviewChange = vi.fn();
    render(
      <BrandingForm
        {...defaultProps}
        onPreviewChange={onPreviewChange}
        branding={{ appName: 'Acme Corp' }}
      />,
    );

    expect(onPreviewChange).toHaveBeenCalledWith(
      expect.objectContaining({ appName: 'Acme Corp' }),
    );
  });

  it('derives a favicon from the logo when none is set', async () => {
    render(<BrandingForm {...defaultProps} />);

    fireEvent.click(screen.getByTestId('upload-logo'));

    await waitFor(() => expect(mockDerive).toHaveBeenCalled());
    expect(mockSaveImage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org_test',
        type: 'favicon-light',
        base64: 'BASE64PNG',
        mimeType: 'image/png',
      }),
    );
  });

  it('renders favicon upload fields with light and dark labels', () => {
    render(<BrandingForm {...defaultProps} />);

    expect(screen.getByText('Light')).toBeInTheDocument();
    expect(screen.getByText('Dark')).toBeInTheDocument();
  });

  it('renders logo description text', () => {
    render(<BrandingForm {...defaultProps} />);

    expect(
      screen.getByText(
        'Upload your organization logo (SVG preferred; raster images at least 64×64 pixels)',
      ),
    ).toBeInTheDocument();
  });

  it('renders favicon description text', () => {
    render(<BrandingForm {...defaultProps} />);

    expect(
      screen.getByText(
        'Generated from your logo if left empty. 64 x 64 pixels.',
      ),
    ).toBeInTheDocument();
  });

  // Regression: the accent-color control is not a `register`ed RHF field — it
  // drives the form purely through `setValue(..., { shouldDirty: true })`. The
  // Save/Discard cluster lives in the parent settings nav and reads the form
  // via the active-editor registry, so this asserts the WHOLE path (custom
  // control → editor → active-editor context) flips dirty on a color edit.
  function DirtyProbe() {
    const controller = useActiveEditor();
    return (
      <span data-testid="dirty">{controller?.isDirty ? 'yes' : 'no'}</span>
    );
  }

  // An upload is written and referenced on the server as it lands (the
  // documented "takes effect immediately"); staging it as a form edit used to
  // make the header Save the only thing that persisted the reference, so a
  // reload before that Save showed the default again (SET-F29).
  it('does not dirty the active editor when an image is uploaded', async () => {
    render(
      <ActiveEditorProvider>
        <BrandingForm {...defaultProps} />
        <DirtyProbe />
      </ActiveEditorProvider>,
    );

    fireEvent.click(screen.getByTestId('upload-logo'));
    await waitFor(() => expect(mockSaveImage).toHaveBeenCalled());

    expect(screen.getByTestId('dirty')).toHaveTextContent('no');
  });

  it('marks the active editor dirty when the accent color changes', () => {
    render(
      <ActiveEditorProvider>
        <BrandingForm {...defaultProps} branding={{ accentColor: '#FF0000' }} />
        <DirtyProbe />
      </ActiveEditorProvider>,
    );

    expect(screen.getByTestId('dirty')).toHaveTextContent('no');

    const hexInput = screen.getByLabelText('Accent color hex value');
    fireEvent.change(hexInput, { target: { value: '00FF00' } });

    expect(screen.getByTestId('dirty')).toHaveTextContent('yes');
  });

  it('hands the preview a complete hex only — the last one while a shorter value is typed', () => {
    const onPreviewChange = vi.fn();
    render(
      <ActiveEditorProvider>
        <BrandingForm
          {...defaultProps}
          onPreviewChange={onPreviewChange}
          branding={{ accentColor: '#FF0000' }}
        />
      </ActiveEditorProvider>,
    );
    expect(lastPreviewAccent(onPreviewChange)).toBe('#FF0000');

    const hexInput = screen.getByLabelText('Accent color hex value');
    // One keystroke at a time: the preview keeps the stored color until the
    // typed value is a color again (a partial hex is not one).
    fireEvent.change(hexInput, { target: { value: 'E' } });
    expect(lastPreviewAccent(onPreviewChange)).toBe('#FF0000');
    fireEvent.change(hexInput, { target: { value: 'E11D' } });
    expect(lastPreviewAccent(onPreviewChange)).toBe('#FF0000');
    fireEvent.change(hexInput, { target: { value: 'E11D48' } });
    expect(lastPreviewAccent(onPreviewChange)).toBe('#E11D48');
    // Clearing the field clears the preview's accent.
    fireEvent.change(hexInput, { target: { value: '' } });
    expect(lastPreviewAccent(onPreviewChange)).toBeUndefined();
  });

  it('returns the active editor to clean when the color reverts to baseline', () => {
    render(
      <ActiveEditorProvider>
        <BrandingForm {...defaultProps} branding={{ accentColor: '#FF0000' }} />
        <DirtyProbe />
      </ActiveEditorProvider>,
    );

    const hexInput = screen.getByLabelText('Accent color hex value');
    fireEvent.change(hexInput, { target: { value: '00FF00' } });
    expect(screen.getByTestId('dirty')).toHaveTextContent('yes');

    fireEvent.change(hexInput, { target: { value: 'FF0000' } });
    expect(screen.getByTestId('dirty')).toHaveTextContent('no');
  });

  // E-11: Reset used to delete the images at once but only STAGE the accent
  // clear — the page raised the unsaved-changes prompt and a reload showed
  // the old colour until a further Save. The confirm now commits everything.
  describe('Reset', () => {
    // The failure toast used to put the raw error message in the title.
    it('reports a failed reset save under the localized title, with the refusal beneath', async () => {
      // The structured shape the app's BackendError carries.
      mockMutateAsync.mockRejectedValueOnce({
        data: {
          code: 'BRANDING_INVALID',
          message: 'accentColor: must be a hex colour',
        },
      });
      render(
        <ActiveEditorProvider>
          <BrandingForm
            {...defaultProps}
            branding={{ accentColor: '#E11D48', logoUrl: '/logo.png' }}
          />
        </ActiveEditorProvider>,
      );
      const reset = registeredActions.current.find((a) => a.label === 'Reset');
      act(() => reset?.onClick());
      fireEvent.click(await screen.findByRole('button', { name: 'Reset' }));

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Couldn't update branding",
            description: 'accentColor: must be a hex colour',
            variant: 'destructive',
          }),
        ),
      );
      expect(mockToast).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: 'accentColor: must be a hex colour' }),
      );
    });

    it('deletes the images, saves the cleared config and leaves nothing unsaved', async () => {
      render(
        <ActiveEditorProvider>
          <BrandingForm
            {...defaultProps}
            branding={{ accentColor: '#E11D48', logoUrl: '/logo.png' }}
          />
          <DirtyProbe />
        </ActiveEditorProvider>,
      );

      const reset = registeredActions.current.find((a) => a.label === 'Reset');
      expect(reset?.disabled).toBe(false);
      act(() => reset?.onClick());
      fireEvent.click(await screen.findByRole('button', { name: 'Reset' }));

      await waitFor(() =>
        expect(mockMutateAsync).toHaveBeenCalledWith({
          organizationId: 'org_test',
          config: {
            accentColor: undefined,
            logoFilename: undefined,
            faviconLightFilename: undefined,
            faviconDarkFilename: undefined,
          },
        }),
      );
      expect(mockDeleteImage).toHaveBeenCalledTimes(3);
      await waitFor(() =>
        expect(screen.getByLabelText('Accent color hex value')).toHaveValue(''),
      );
      expect(screen.getByTestId('dirty')).toHaveTextContent('no');
    });
  });

  describe('mode-aware accent storage (only the light color is stored)', () => {
    it('stores a dark-mode pick converted to its light-mode equivalent', async () => {
      mockTheme.resolvedTheme = 'dark';
      const capture = { current: null as EditorController | null };
      function ActiveCapture() {
        capture.current = useActiveEditor();
        return null;
      }
      render(
        <ActiveEditorProvider>
          <BrandingForm {...defaultProps} />
          <ActiveCapture />
        </ActiveEditorProvider>,
      );

      const hexInput = screen.getByLabelText('Accent color hex value');
      // A near-white pick reads fine on the dark page but must not be stored
      // as-is — light mode would render it invisible on white.
      fireEvent.change(hexInput, { target: { value: 'F5F5F5' } });
      await waitFor(() => expect(capture.current?.isDirty ?? false).toBe(true));
      await capture.current?.save();

      const expected = adjustColorForTheme('#F5F5F5', 'light');
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ accentColor: expected }),
        }),
      );
      expect(expected).not.toBe('#F5F5F5');
      mockTheme.resolvedTheme = 'light';
    });

    it("hands the preview the stored color in dark mode, not the field's dark rendering", () => {
      // The live app derives the dark palette from the stored pick. Deriving
      // it from the field's dark-rendered value re-rounds the text shade.
      mockTheme.resolvedTheme = 'dark';
      const onPreviewChange = vi.fn();
      render(
        <ActiveEditorProvider>
          <BrandingForm
            {...defaultProps}
            onPreviewChange={onPreviewChange}
            branding={{ accentColor: '#443366' }}
          />
        </ActiveEditorProvider>,
      );

      expect(lastPreviewAccent(onPreviewChange)).toBe('#443366');
      const shown = adjustColorForTheme('#443366', 'dark');
      expect(screen.getByLabelText('Accent color hex value')).toHaveValue(
        shown.slice(1).toUpperCase(),
      );
      expect(deriveAccentPalette('#443366', 'dark').text).toBe('#9682c0');
      expect(deriveAccentPalette(shown, 'dark').text).toBe('#9582c0');
    });

    it('hands the preview a changed dark-mode pick as it will be stored', () => {
      mockTheme.resolvedTheme = 'dark';
      const onPreviewChange = vi.fn();
      render(
        <ActiveEditorProvider>
          <BrandingForm {...defaultProps} onPreviewChange={onPreviewChange} />
        </ActiveEditorProvider>,
      );

      fireEvent.change(screen.getByLabelText('Accent color hex value'), {
        target: { value: 'F5F5F5' },
      });

      // Saved, the near-white is stored as its light-mode equivalent, and the
      // dark theme is derived from that: the preview shows the same.
      const stored = adjustColorForTheme('#F5F5F5', 'light');
      expect(stored).not.toBe('#F5F5F5');
      expect(lastPreviewAccent(onPreviewChange)).toBe(stored);
    });

    it('round-trips an untouched stored color verbatim in dark mode', async () => {
      mockTheme.resolvedTheme = 'dark';
      const capture = { current: null as EditorController | null };
      function ActiveCapture() {
        capture.current = useActiveEditor();
        return null;
      }
      render(
        <ActiveEditorProvider>
          <BrandingForm
            {...defaultProps}
            branding={{ accentColor: '#1B3A6B', logoFilename: 'a.png' }}
          />
          <ActiveCapture />
        </ActiveEditorProvider>,
      );

      // Save with the accent untouched (an image upload no longer dirties
      // the form — it persists on its own) — the lossy display conversion
      // must not drift the stored color.
      await waitFor(() => expect(capture.current).not.toBeNull());
      await capture.current?.save();

      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ accentColor: '#1B3A6B' }),
        }),
      );
      mockTheme.resolvedTheme = 'light';
    });
  });

  describe('accessibility', () => {
    it('passes axe audit', async () => {
      const { container } = render(<BrandingForm {...defaultProps} />);
      await checkAccessibility(container);
    });
  });
});

// The session door's 401 names the REST API in English; the admin whose
// session ended reads why in their own language, under the localized title.
describe.each(SHIPPED_LOCALES)(
  'BrandingForm after a lapsed session (%s)',
  (locale) => {
    const tCommon = (key: string) => i18n.getFixedT(locale, 'common')(key);
    const tToast = (key: string) => i18n.getFixedT(locale, 'toast')(key);

    beforeEach(() => {
      saveLocale(locale);
    });
    afterEach(forgetSavedLocale);

    it('says the session has ended when the reset cannot be saved', async () => {
      mockMutateAsync.mockImplementationOnce(lapsedSessionRefusal);
      render(
        <ActiveEditorProvider>
          <BrandingForm
            organizationId="org_test"
            onPreviewChange={vi.fn()}
            branding={{ accentColor: '#E11D48', logoUrl: '/logo.png' }}
          />
        </ActiveEditorProvider>,
      );
      const resetLabel = tCommon('actions.reset');
      await waitFor(() =>
        expect(
          registeredActions.current.some((a) => a.label === resetLabel),
        ).toBe(true),
      );
      const reset = registeredActions.current.find(
        (a) => a.label === resetLabel,
      );
      act(() => reset?.onClick());
      fireEvent.click(await screen.findByRole('button', { name: resetLabel }));

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith({
          title: tToast('error.brandingUpdateFailed.title'),
          description: SESSION_ENDED[locale],
          variant: 'destructive',
        }),
      );
      expect(JSON.stringify(mockToast.mock.calls)).not.toContain('API key');
    });
  },
);
