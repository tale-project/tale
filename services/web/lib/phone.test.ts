import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { telHref, toE164 } from './phone';

const GLOBAL_MESSAGES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../messages/global.yml',
);

describe('toE164', () => {
  it('keeps the plus and the digits and drops the spacing', () => {
    expect(toE164('+41 32 510 15 60')).toBe('+41325101560');
    expect(toE164(' +41-32-510-15-60 ')).toBe('+41325101560');
  });

  it('refuses a number without its country code', () => {
    expect(() => toE164('032 510 15 60')).toThrow(/international/);
    expect(() => toE164('0041 32 510 15 60')).toThrow(/international/);
  });

  it('refuses a number that cannot be E.164', () => {
    expect(() => toE164('+')).toThrow(/international/);
    expect(() => toE164('+41 32')).toThrow(/international/);
    expect(() => toE164('+0 32 510 15 60')).toThrow(/international/);
    expect(() => toE164('+41 32 510 15 60 12 34 56 78')).toThrow(
      /international/,
    );
  });
});

describe('telHref', () => {
  it('builds a tel: target a dialer accepts', () => {
    expect(telHref('+41 32 510 15 60')).toBe('tel:+41325101560');
  });
});

describe('the company phone number in messages/global.yml', () => {
  const { address } = parse(readFileSync(GLOBAL_MESSAGES, 'utf8')) as {
    address: { phone: string };
  };

  it('is written with its country code, in the Swiss grouping', () => {
    expect(address.phone).toBe('+41 32 510 15 60');
  });

  it('dials as +41325101560', () => {
    expect(telHref(address.phone)).toBe('tel:+41325101560');
  });
});
