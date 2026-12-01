export type DeletionAuthClient = {
  auth: { admin: {
    deleteUser(id: string, shouldSoftDelete: boolean): PromiseLike<{ error: unknown }>;
    getUserById(id: string): PromiseLike<{ data: { user: unknown }; error: unknown }>;
  } };
};
export type DeletionAuthReceipt = { status: 'revoked' | 'unavailable' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const empty = (value: unknown) => record(value) && Object.keys(value).length === 0;
// Current selected GoTrue soft-delete format. Unknown provider shapes fail for
// review rather than silently accepting a clear or partially deleted identity.
const opaque = (value: unknown, length: number) => value === undefined || value === ''
  || (typeof value === 'string' && value.length === length && /^[A-Za-z0-9_-]+$/.test(value));
const unavailable = (): DeletionAuthReceipt => ({ status: 'unavailable' });

// Inactive server adapter, never deletion authority. The trusted caller must
// validate/claim its lifecycle work first and supply a bounded privileged client.
// Preserve the Auth FK target; never fall back to hard deletion or return User.
export async function revokeDeletionAuthSubject(subjectId: string, client: DeletionAuthClient | null): Promise<DeletionAuthReceipt> {
  if (typeof window !== 'undefined' || typeof subjectId !== 'string' || !UUID.test(subjectId) || !client) return unavailable();
  try {
    const removed = await client.auth.admin.deleteUser(subjectId, true);
    if (!removed || removed.error !== null) return unavailable();
    // The documented DELETE response is empty. Success alone does not attest the
    // subject or an already-completed retry; re-read the exact protected target.
    const current = await client.auth.admin.getUserById(subjectId);
    if (!current || current.error !== null || !record(current.data?.user)) return unavailable();
    const user = current.data.user;
    if (user.id !== subjectId || typeof user.deleted_at !== 'string'
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(user.deleted_at)
      || !Number.isFinite(Date.parse(user.deleted_at))
      || !empty(user.user_metadata) || !empty(user.app_metadata)
      || !Array.isArray(user.identities) || user.identities.some((identity) =>
        !record(identity) || identity.user_id !== subjectId || typeof identity.id !== 'string'
        || identity.id.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(identity.id)
        || (identity.identity_data !== undefined && !empty(identity.identity_data))
        || (identity.email !== undefined && identity.email !== ''))
      || (user.factors !== undefined && (!Array.isArray(user.factors) || user.factors.length !== 0))
      || !opaque(user.email, 43) || !opaque(user.new_email, 43)
      || !opaque(user.phone, 15) || !opaque(user.new_phone, 15)) return unavailable();
    return { status: 'revoked' };
  } catch { return unavailable(); }
}
