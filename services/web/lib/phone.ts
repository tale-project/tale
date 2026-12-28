/**
 * The company phone number is written once, the way people read it
 * (`+41 32 510 15 60`, `address.phone` in `messages/global.yml`). A dialer and
 * structured data need the same number as `+` and digits only, so both forms
 * come from that one string and cannot drift apart.
 */

/**
 * `+41 32 510 15 60` → `+41325101560` (E.164). Refuses a number without its
 * country code: the site is read from everywhere, and a national number only
 * dials from inside its own country.
 */
export function toE164(display: string): string {
  const trimmed = display.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!trimmed.startsWith('+') || !/^[1-9]\d{6,14}$/.test(digits)) {
    throw new Error(`Not an international phone number: "${display}"`);
  }
  return `+${digits}`;
}

/** The `tel:` target (RFC 3966) of a number written for readers. */
export function telHref(display: string): string {
  return `tel:${toE164(display)}`;
}
