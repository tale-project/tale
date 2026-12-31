/**
 * `lib` — the wire contract for the backend calls the app makes into this
 * family: one entry per function name, carrying its argument and response
 * shapes. Materialized from the shapes the app consumed at the Convex
 * retirement, so the hook wrappers stay fully typed with no generated
 * `_generated/api` behind them; the adapter rows in `../lib.ts` are what
 * actually serve them.
 */

import type { ProviderDefinition } from '@tale/shared/schemas/providers';

import type { UsagePrices } from '@/lib/shared/usage-metrics';

/** Why a provider's model listing failed, when the server knows: a server
 * that answered without a model list (a body that is not JSON, or HTTP
 * 404), wanted a key the listing did not send or refused the one it sent
 * (HTTP 401 or 403), failed on its side (HTTP 5xx), or gave no answer at
 * all. */
export type ProviderCatalogFailureCode =
  | 'PROVIDER_CATALOG_NOT_JSON'
  | 'PROVIDER_CATALOG_NOT_FOUND'
  | 'PROVIDER_CATALOG_KEY_REQUIRED'
  | 'PROVIDER_CATALOG_KEY_REFUSED'
  | 'PROVIDER_CATALOG_UPSTREAM_ERROR'
  | 'PROVIDER_CATALOG_UNREACHABLE';

/** One normalized model entry of a provider catalog. */
export interface ProviderCatalogModel {
  embedding?: { recommended?: boolean; dimensions: number };
  tts?: {
    defaultVoice?: string;
    voicesByLocale?: Record<string, string>;
    defaultInstructions?: string;
    instructionsByLocale?: Record<string, string>;
    centsPerMillionCharacters?: number;
    audioFormat: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';
  };
  reasoning?: {
    off?: 'low' | 'none' | 'minimal';
    toolsRequireOff?: boolean;
    knob: 'effort' | 'budget-tokens';
  };
  outputsMedia?: boolean;
  maxOutputTokens?: number;
  pricing?: {
    inputCentsPerMillion: number;
    outputCentsPerMillion: number;
  };
  id: string;
  provider: string;
  tags: string[];
  supportsTools: boolean;
  /** The listing says whether the model takes tools. */
  toolSupportStated?: boolean;
  supportsVision: boolean;
  contextWindow: number;
}

/**
 * An organization's custom provider definition as the settings surface reads
 * and writes it: the native config plus the hash the next write must name
 * (`null` for a definition that does not exist yet).
 */
export interface ProviderDefinitionSnapshot {
  config: ProviderDefinition | null;
  hash: string | null;
}

export interface LibContract {
  'lib/providers/catalog_actions:listProviderCatalogs': {
    kind: 'action';
    args: { organizationId: string };
    returns: Array<{
      catalogError?: string;
      /** Present when the server knows why the listing failed. */
      catalogErrorCode?: ProviderCatalogFailureCode;
      /** Present when `models` stands in for a live listing that could not
       * be fetched: the last list fetched, or the one Tale ships. The
       * provider still serves, so this is never a `catalogError`. */
      catalogDegraded?: {
        servedFrom: 'cached' | 'shipped-defaults';
        error: string;
        errorCode?: ProviderCatalogFailureCode;
      };
      catalogSource: 'none' | 'static' | 'openrouter-api' | 'models-endpoint';
      authMethods: Array<
        | 'api-key'
        | 'env'
        | 'subscription-key'
        | 'subscription-broker'
        | 'device-login'
      >;
      /** Declared vendor account identity field for static subscriptions. */
      subscriptionAccountIdVar?: string;
      models: ProviderCatalogModel[];
      endpointMode?: 'fixed' | 'per-credential';
      baseUrl?: string;
      apiFormat: 'openai' | 'anthropic';
      iconUrl?: string;
      name: string;
      displayName: string;
      /** Shipped with the platform image, or defined by this organization. */
      origin?: 'shipped' | 'organization';
      /** An organization-defined provider's native version: the hash of
       * the file these facts were read from, which an edit saves against. */
      definitionHash?: string;
    }>;
  };
  'lib/providers/definition_actions:getProviderDefinition': {
    kind: 'action';
    args: { organizationId: string; name: string };
    returns: ProviderDefinitionSnapshot;
  };
  'lib/providers/definition_actions:saveProviderDefinition': {
    kind: 'action';
    args: {
      organizationId: string;
      name: string;
      config: ProviderDefinition;
      /** The hash the definition was loaded with; `null` creates it. */
      expectedHash: string | null;
    };
    returns: ProviderDefinitionSnapshot;
  };
  'lib/providers/definition_actions:deleteProviderDefinition': {
    kind: 'action';
    args: { organizationId: string; name: string; expectedHash?: string };
    returns: null;
  };
  'lib/providers/definition_actions:checkProviderDefinitionCatalog': {
    kind: 'action';
    args: { organizationId: string; name: string };
    returns: ProviderCatalogModel[];
  };
  /** One provider's live model listing with the key the caller names: the
   * provider by `name`, or a `definition` not saved yet; the key as the
   * `secret` a dialog holds, or a saved credential's `credentialId`; neither
   * lists without a key. Never cached, so the answer is this caller's. */
  'lib/providers/definition_actions:listProviderCatalogWithKey': {
    kind: 'action';
    args: {
      organizationId: string;
      name?: string;
      definition?: ProviderDefinition;
      secret?: string;
      credentialId?: string;
    };
    returns: ProviderCatalogModel[];
  };
  'lib/providers/catalog_actions:refreshProviderCatalogs': {
    kind: 'action';
    args: { organizationId: string };
    returns: Array<
      | { name: string; modelCount: number; error?: undefined }
      | {
          name: string;
          modelCount: number;
          error: string;
          errorCode?: ProviderCatalogFailureCode;
        }
    >;
  };
  'lib/providers/price_actions:refreshModelPrices': {
    kind: 'mutation';
    args: { organizationId: string };
    returns: UsagePrices;
  };
  'lib/providers/harness_status:listHarnessStatus': {
    kind: 'action';
    args: { organizationId: string };
    returns: Array<{
      subscriptions: Array<{ providerSlug: string; usable: boolean }>;
      slug: string;
      label: string;
      managed:
        | { modelCount: number; available: true; defaultModelId: string }
        | {
            reason: 'no-direct-credential' | 'no-compatible-model';
            available: false;
          };
    }>;
  };
  'lib/providers/vision_actions:getResolvedVisionModel': {
    kind: 'action';
    args: { organizationId: string };
    returns: null | {
      providerSlug: string;
      modelId: string;
      source: 'pinned' | 'preferred' | 'cheapest';
    };
  };
  'lib/providers/transcription_actions:getTranscriptionModelState': {
    kind: 'action';
    args: { organizationId: string };
    returns: {
      models: Array<{
        providerSlug: string;
        providerDisplayName: string;
        modelId: string;
      }>;
      pick: {
        providerSlug: string;
        modelId: string;
        source: 'automatic' | 'pinned';
      } | null;
      error?: { code: string };
    };
  };
  /** Whether agents may generate images, every image model a pin may name
   * (the admission a turn applies), and what a turn would use right now. */
  'lib/providers/image_generation_actions:getImageGenerationState': {
    kind: 'action';
    args: { organizationId: string };
    returns: {
      enabled: boolean;
      models: Array<{
        providerSlug: string;
        providerDisplayName: string;
        modelId: string;
      }>;
      pick: {
        providerSlug: string;
        modelId: string;
        source: 'pinned' | 'preferred';
      } | null;
      error?: { code: string };
    };
  };
}
