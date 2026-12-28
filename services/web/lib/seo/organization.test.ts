import { describe, expect, it } from 'vitest';

import { buildTaleOrganizationJsonLd } from './organization';

describe('buildTaleOrganizationJsonLd', () => {
  const organization = JSON.parse(buildTaleOrganizationJsonLd()) as Record<
    string,
    unknown
  >;

  it('names the company phone number in E.164', () => {
    expect(organization.telephone).toBe('+41325101560');
  });

  it('keeps the publisher node the pages share', () => {
    expect(organization['@type']).toBe('Organization');
    expect(organization['@id']).toBe('https://tale.dev/#org');
    expect(organization.legalName).toBe('Ruler GmbH');
  });
});
