import { buildOrganizationJsonLd } from '@tale/ui/seo/builders/json-ld';
import { TALE_GITHUB_URL, TALE_SITE_URL } from '@tale/ui/seo/globals';

import { toE164 } from '@/lib/phone';
import globalMessages from '@/messages/global.yml';

/**
 * Canonical Organization JSON-LD for Tale / Ruler GmbH. Re-declare on
 * entity-trust pages (home, about, security, open-source) with the same `@id`
 * so crawlers and LLMs merge one publisher node.
 *
 * The telephone is the number the footer and the contact page show
 * (`address.phone` in `messages/global.yml`), as E.164, so the page and its
 * structured data cannot name different numbers.
 */
export function buildTaleOrganizationJsonLd(): string {
  return buildOrganizationJsonLd({
    id: `${TALE_SITE_URL}/#org`,
    name: 'Tale',
    url: TALE_SITE_URL,
    legalName: 'Ruler GmbH',
    vatID: 'CHE-186.532.610',
    address: {
      streetAddress: 'Seestrasse 4',
      postalCode: '3700',
      addressLocality: 'Spiez',
      addressCountry: 'CH',
    },
    telephone: toE164(globalMessages.address.phone),
    logoUrl: `${TALE_SITE_URL}/favicon-light.png`,
    sameAs: [TALE_GITHUB_URL],
  });
}
