/**
 * Whether a member's seat is Disabled. Only an Owner or Admin who selects a
 * role, or a SCIM reactivation, restores such a seat; a sign-in never does,
 * so every sign-in door that writes a seat asks this first [SSO-R29].
 */
export function isDisabledSeat(role: string | undefined): boolean {
  return role?.toLowerCase() === 'disabled';
}
