/**
 * A transparent sign-in refused on THIS request because the person's seat is
 * disabled (`domains/sso/trusted-headers.ts`). The request goes on without a
 * session, so the public reads the sign-in page needs still answer; the
 * session door reads the refusal here and names the reason instead of a
 * missing session. Keyed by the request object, like the minted cookie
 * (`minted-cookie.ts`), so it never outlives the request.
 */
const refusedRequests = new WeakSet<Request>();

/** Remember that this request's sign-in met a disabled seat. */
export function rememberSeatRefusal(req: Request): void {
  refusedRequests.add(req);
}

/** The 403 the session door answers such a request with, or null. */
export function seatRefusalResponse(req: Request): Response | null {
  if (!refusedRequests.has(req)) return null;
  return Response.json(
    { error: SEAT_DISABLED_MESSAGE, code: 'SEAT_DISABLED' },
    { status: 403, headers: { 'cache-control': 'no-store' } },
  );
}

/** What a person whose seat is disabled is told, and who can help. */
export const SEAT_DISABLED_MESSAGE =
  'Your access to this organization is switched off. Ask an administrator of the organization to restore it, then sign in again.';
