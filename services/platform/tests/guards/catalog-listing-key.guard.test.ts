// @vitest-environment node

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { internal } from '../../backend/core/lib/handler_names';
import { chatShimHandlers } from '../../backend/domains/chat/shim.ts';
import { knowledgeShimHandlers } from '../../backend/domains/knowledge/service.ts';
import { credentialShimHandlers } from '../../backend/domains/provider_credentials/service.ts';
import { agentTurnShimHandlers } from '../../backend/domains/tasks/agent-turn-shim.ts';
import { shimFunctionName } from '../../backend/lib/ctx-shim.ts';
import { orgAdapterShimHandlers } from '../../backend/lib/org-config.ts';

/**
 * A provider that lists its models from its own `/models` endpoint is listed
 * with the key the organization saved for it, wherever the platform reads that
 * list for an organization [PROV-R7]. A hosted gateway refuses an anonymous
 * listing (HTTP 401), and the picker lists with the key, so a reader that
 * listed anonymously worked only while this process's catalog cache happened
 * to be warm: the first agent run after a restart, or on a replica nobody had
 * opened the composer on, was told the provider's catalog was unreachable.
 *
 * The raw readers, `getProviderCatalog` and `getServableCatalog`, take the key
 * as `options.bearerToken`. An organization's own read goes through
 * `getOrgProviderCatalog` / `getOrgServableCatalog`
 * (`core/lib/providers/servable_catalog.ts`), which resolve it from the
 * organization's default credential — the one resolver the picker uses too
 * (`resolveListingBearer`). This walks every non-test `.ts` under
 * `services/platform/backend` and fails on a call to a raw reader that passes
 * no `bearerToken`, unless the call carries an `anonymous-listing: <why>`
 * comment on it or on one of the three lines above it (a subscription
 * credential is no key for a listing; an organization with no saved key has
 * none to send), or its file is named below with the reason.
 */

const BACKEND = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../backend',
);

/** The raw readers; the org-aware helpers are named `getOrg…` and are not
 * matched, because `\b` fails between `Org` and `Provider`. */
const RAW_READER = /\b(?:getProviderCatalog|getServableCatalog)\s*\(/g;

/** What a call says to opt out, with the reason after it. */
const OPT_OUT = /anonymous-listing:\s*\S/;

/**
 * Files that may call a raw reader without a key, each with why. Keep this
 * list short: a file that reads an organization's catalog belongs on the
 * `getOrg…` helpers.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  'core/lib/providers/servable_catalog.ts':
    'the layer itself: the helpers resolve the key and call the raw readers',
  'core/lib/providers/chat_catalog.ts':
    'the walk takes its key from the caller (`bearerFor`), and the composer and the Auto pick both pass it',
};

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      found.push(...sourceFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.integration.ts') &&
      !entry.name.startsWith('integration-')
    ) {
      found.push(full);
    }
  }
  return found;
}

/** Comments out of the way, so a sentence that names a reader is no call. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (_, lead: string) => lead);
}

/** The text of a call from its name to the matching closing parenthesis. */
function callText(source: string, openAt: number): string {
  let depth = 0;
  for (let index = openAt; index < source.length; index += 1) {
    const char = source[index];
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openAt, index + 1);
    }
  }
  return source.slice(openAt);
}

function anonymousReads(file: string): string[] {
  const raw = readFileSync(file, 'utf8');
  const rawLines = raw.split('\n');
  const source = withoutComments(raw);
  const found: string[] = [];
  for (const match of source.matchAll(RAW_READER)) {
    const before = source.slice(Math.max(0, match.index - 24), match.index);
    // The definition of a reader is not a call to one.
    if (/function\s+$/.test(before) || /export\s+(?:async\s+)?$/.test(before)) {
      continue;
    }
    const open = match.index + match[0].length - 1;
    if (callText(source, open).includes('bearerToken')) continue;
    const line = source.slice(0, match.index).split('\n').length;
    const near = rawLines.slice(Math.max(0, line - 4), line).join('\n');
    if (OPT_OUT.test(near)) continue;
    found.push(`${path.relative(BACKEND, file)}:${line}`);
  }
  return found;
}

describe('an organization lists a provider with its saved key [PROV-R7]', () => {
  it('reads no live catalog anonymously outside the exempt files', () => {
    const offenders = sourceFiles(BACKEND).flatMap((file) =>
      path.relative(BACKEND, file) in EXEMPT ? [] : anonymousReads(file),
    );
    expect(
      offenders,
      'read an organization’s catalog through getOrgProviderCatalog / getOrgServableCatalog, or pass the key as `bearerToken`',
    ).toEqual([]);
  });

  it('keeps no exemption for a file that no longer reads a catalog', () => {
    // A fresh, non-global pattern: a global one keeps `lastIndex` between
    // calls, so one file's match would skew the verdict on the next.
    const reads = new RegExp(RAW_READER.source);
    const unused = Object.keys(EXEMPT).filter(
      (relative) =>
        !reads.test(
          withoutComments(readFileSync(path.join(BACKEND, relative), 'utf8')),
        ),
    );
    expect(unused).toEqual([]);
  });
});

/**
 * The key is read through the context the host runs on, and the resolver
 * lists anonymously (with a warning) when that read fails, so a host whose
 * shim cannot answer it would quietly keep the old behaviour: once before, a
 * resolver's catch turned an un-shimmed read into "text-only" for every agent
 * turn (`agent-turn-shim.ts`). Every shim a catalog-reading host runs on must
 * answer the read the resolver makes.
 */
describe('every host that reads an organization’s catalog can read its key [PROV-R7]', () => {
  // The factories only close over `sql`; building the tables runs no query.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- never called
  const sql = {} as unknown as Sql;
  const read = shimFunctionName(
    internal.provider_credentials.queries.getDefaultCredentialInternal,
  );

  it.each([
    ['the chat turn, its Auto pick and the title job', chatShimHandlers],
    ['a task or automation agent turn', agentTurnShimHandlers],
    [
      'the knowledge host (voice, embedding recommendations)',
      knowledgeShimHandlers,
    ],
    ['the credential seam itself', credentialShimHandlers],
  ])('answers the default-credential read for %s', (_host, handlers) => {
    expect(Object.keys(handlers(sql))).toContain(read);
  });

  it('can fail: a shim without the credential seam does not carry the read', () => {
    expect(Object.keys(orgAdapterShimHandlers(sql))).not.toContain(read);
  });
});
