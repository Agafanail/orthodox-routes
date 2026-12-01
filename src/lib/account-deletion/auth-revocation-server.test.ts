import { afterEach, describe, expect, it, vi } from 'vitest';
const create = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server-privileged', () => ({ createPrivilegedSupabaseClient: create }));
import { revokeDeletionAuth } from './auth-revocation-server';
const id = '885fd402-7703-42ce-a1ca-601c4c0dbeba';
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
describe('deletion Auth server boundary', () => {
  it('uses the existing privileged client with a bounded request timeout and fails closed on missing configuration', async () => {
    create.mockReturnValue(null);
    expect(await revokeDeletionAuth(id)).toEqual({ status: 'unavailable' });
    expect(create).toHaveBeenCalledExactlyOnceWith({ requestTimeoutMs: 5000 });
  });
  it('never obtains a privileged client in the browser', async () => {
    vi.stubGlobal('window', {});
    expect(await revokeDeletionAuth(id)).toEqual({ status: 'unavailable' });
    expect(create).not.toHaveBeenCalled();
  });
  it('does not disclose configuration exceptions', async () => {
    create.mockImplementation(() => { throw new Error('PRIVATE_SECRET'); });
    expect(await revokeDeletionAuth(id)).toEqual({ status: 'unavailable' });
  });
});
