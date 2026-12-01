import { createPrivilegedSupabaseClient } from '@/lib/supabase/server-privileged';
import { revokeDeletionAuthSubject, type DeletionAuthReceipt } from './auth-revocation';

// Not called by any route, scheduler or public deletion operation yet.
export async function revokeDeletionAuth(subjectId: string): Promise<DeletionAuthReceipt> {
  if (typeof window !== 'undefined') return { status: 'unavailable' };
  try {
    return await revokeDeletionAuthSubject(subjectId, createPrivilegedSupabaseClient({ requestTimeoutMs: 5000 }));
  } catch { return { status: 'unavailable' }; }
}
