/**
 * Why the signed-in person cannot create an organization, as
 * `GET /api/app/organizations/capabilities` answers it:
 *   - `session_bound`: the session is limited to the organization that signed
 *     it in, whatever the person's role and whatever the creator list says;
 *   - `no_creators`: the operator's creator list names nobody;
 *   - `not_listed`: the list names people, and this person is not one of them.
 * A reason never says who is on the list, nor how many are.
 */
export type OrganizationCreationRefusal =
  | 'session_bound'
  | 'no_creators'
  | 'not_listed';

/**
 * `reason` is optional for the reader: the proxy of a managed deployment that
 * declares no creators answers `{"canCreate":false}` itself, without one.
 */
export type OrganizationCapabilities =
  | { canCreate: true }
  | { canCreate: false; reason?: OrganizationCreationRefusal };
