import { afterEach, describe, expect, it, vi } from 'vitest';
import { revokeDeletionAuthSubject } from './auth-revocation';

const id = '885fd402-7703-42ce-a1ca-601c4c0dbeba';
const tombstone = () => ({ id, deleted_at: '2026-12-01T10:00:00.123Z', user_metadata: {}, app_metadata: {},
  email: 'A'.repeat(43), phone: 'B'.repeat(15), identities: [{ id: 'C'.repeat(43), user_id: id, identity_data: {} }], factors: [] });
const fixture = () => {
  const remove = vi.fn().mockResolvedValue({ data: { user: {} }, error: null });
  const read = vi.fn().mockResolvedValue({ data: { user: tombstone() }, error: null });
  return { remove, read, client: { auth: { admin: { deleteUser: remove, getUserById: read } } } };
};
afterEach(() => vi.unstubAllGlobals());

describe('inactive deletion Auth revocation adapter', () => {
  it('uses soft deletion only and attests the same protected tombstone without returning identity data', async () => {
    const f = fixture();
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'revoked' });
    expect(f.remove).toHaveBeenCalledExactlyOnceWith(id, true);
    expect(f.read).toHaveBeenCalledExactlyOnceWith(id);
  });
  it('repeats uncertain delivery safely with the same soft-delete/readback protocol', async () => {
    const f = fixture(); f.read.mockRejectedValueOnce(new Error('private provider response'));
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'revoked' });
    expect(f.remove.mock.calls).toEqual([[id, true], [id, true]]);
  });
  it('accepts the documented omission of empty identity data after provider erasure', async () => {
    const f = fixture(); f.read.mockResolvedValue({ data: { user: { ...tombstone(), identities: [{ id: 'C'.repeat(43), user_id: id }] } }, error: null });
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'revoked' });
  });
  it.each(['', '../admin/users', 'not-an-id', `${id}\n`])('refuses invalid targets before any provider call', async (value) => {
    const f = fixture();
    expect(await revokeDeletionAuthSubject(value, f.client)).toEqual({ status: 'unavailable' });
    expect(f.remove).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
  });
  it('refuses missing configuration and browser execution', async () => {
    const f = fixture(); expect(await revokeDeletionAuthSubject(id, null)).toEqual({ status: 'unavailable' });
    vi.stubGlobal('window', {});
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
    expect(f.remove).not.toHaveBeenCalled();
  });
  it.each([undefined, null, {}, { error: {} }, { error: false }])('refuses malformed or failed DELETE acknowledgement', async (value) => {
    const f = fixture(); f.remove.mockResolvedValue(value);
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each([
    null, {}, { ...tombstone(), id: '98b46545-08f5-4f66-9450-cc4b16a88275' },
    { ...tombstone(), deleted_at: undefined }, { ...tombstone(), deleted_at: 'invalid' },
    { ...tombstone(), deleted_at: '1' }, { ...tombstone(), user_metadata: { name: 'Private name' } },
    { ...tombstone(), app_metadata: { marker: 'Private marker' } },
    { ...tombstone(), identities: undefined }, { ...tombstone(), identities: [null] },
    { ...tombstone(), identities: [{ id: 'C'.repeat(43), user_id: id, identity_data: { email: 'private@example.test' } }] },
    { ...tombstone(), identities: [{ id: 'C'.repeat(43), user_id: '98b46545-08f5-4f66-9450-cc4b16a88275', identity_data: {} }] },
    { ...tombstone(), identities: [{ id, user_id: id }] },
    { ...tombstone(), identities: [{ id: 'C'.repeat(43), user_id: id, email: 'private@example.test' }] },
    { ...tombstone(), factors: [{ id: 'private-factor' }] },
    { ...tombstone(), email: 'private@example.test' }, { ...tombstone(), phone: '+391234567890' },
    { ...tombstone(), new_email: 'private@example.test' }, { ...tombstone(), new_phone: '+391234567890' },
    { ...tombstone(), email: 'opaque\n' }, { ...tombstone(), phone: 'opaque\u0000' },
  ])('refuses wrong, live, incomplete or still-identifying readback', async (user) => {
    const f = fixture(); f.read.mockResolvedValue({ data: { user }, error: null });
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
  });
  it.each(['remove', 'read'] as const)('returns only a fixed receipt after provider exceptions', async (step) => {
    const f = fixture(); f[step].mockRejectedValue(new Error('private@example.test +391234567890 PRIVATE_CAPABILITY'));
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
  });
  it('refuses a failed read even when the response happens to contain a tombstone', async () => {
    const f = fixture(); f.read.mockResolvedValue({ data: { user: tombstone() }, error: { message: 'private' } });
    expect(await revokeDeletionAuthSubject(id, f.client)).toEqual({ status: 'unavailable' });
  });
});
