import { describe, expect, it, vi } from 'vitest';
import { parseOwnerArguments, runOwnerCommand } from './church-owner-command.mjs';

const church = '11111111-1111-4111-8111-111111111111';
const member = '22222222-2222-4222-8222-222222222222';
const incoming = '33333333-3333-4333-8333-333333333333';
const operation = '44444444-4444-4444-8444-444444444444';
const supportCase = '55555555-5555-4555-8555-555555555555';
const attempt = '66666666-6666-4666-8666-666666666666';
const request = '77777777-7777-4777-8777-777777777777';
const reference = 'ADM-77777777777747778777777777777777';
const options = { churchId: church, reference, supportDeletion: true, membershipId: member,
  assistanceRequestId: request, execute: false };
const args = ['--church', church, '--case', reference, '--membership', member, '--support-deletion', '--assistance-request', request];
function fixture(action: 'archive_church' | 'replace_church_admin') {
  const prepared = { operation_id: operation, operation_type: action, token: 'a'.repeat(64),
    expires_at: '2026-12-01T12:00:00Z', assistance_request_id: request, assistance_reference: reference,
    preview: { church_id: church, slug: 'synthetic-church', official_name: 'Synthetic Church', status: 'published',
      administrator_count: 1, pending_archival_requests: 0, pending_invitations: 0,
      passenger_requests: 0, driver_offers: 0, pending_responses: 0, agreements: 0,
      membership_id: member, administration_case_id: supportCase, replacement_account_id: incoming,
      private_extra: 'PRIVATE-CASE-REFERENCE' } };
  const result = { operation_id: operation, church_id: church, status: action === 'archive_church' ? 'archived' : 'replaced',
    membership_id: member, replacement_account_id: incoming, replacement_membership_id: attempt, private_extra: 'PRIVATE-CASE-REFERENCE' };
  const dependencies = { query: vi.fn().mockReturnValueOnce({ allowed: true }).mockReturnValueOnce(prepared)
    .mockReturnValueOnce({ operation_id: operation, attempt_id: attempt }).mockReturnValueOnce(result),
  confirm: vi.fn().mockResolvedValue(`EXECUTE ${operation}`), output: vi.fn(), interactive: true, environment: 'staging' };
  return { prepared, dependencies };
}
describe('known deletion-assistance owner handoff', () => {
  it.each(['archive_church', 'replace_church_admin'] as const)('parses %s with explicit expected public target and request', (action) => {
    const replacement = action === 'replace_church_admin' ? ['--replacement', incoming] : [];
    expect(parseOwnerArguments([...args, '--action', action, ...replacement]))
      .toEqual({ ...options, action, ...(replacement.length ? { replacementAccountId: incoming } : {}) });
  });
  it.each([
    ['--church', church, '--case', reference, '--membership', member, '--action', 'archive_church', '--assistance-request', request],
    [...args, '--action', 'restore_church'],
    [...args, '--action', 'archive_church', '--assistance-request', request],
    [...args.slice(0,-1), 'invalid', '--action', 'archive_church'],
  ].map((input) => ({ input })))('refuses unsupported or ambiguous intake selection %#', ({ input }) => {
    expect(() => parseOwnerArguments(input)).toThrow();
  });
  it.each(['archive_church', 'replace_church_admin'] as const)('previews %s with only the fixed request-bound preparation', async (action) => {
    const { dependencies } = fixture(action);
    await runOwnerCommand({ ...options, action, ...(action === 'replace_church_admin' ? { replacementAccountId: incoming } : {}) }, dependencies);
    expect(dependencies.query.mock.calls[1]).toEqual(action === 'archive_church'
      ? ['select ops.prepare_deletion_assistance_archival($1::uuid)', [request]]
      : ['select ops.prepare_deletion_assistance_replacement($1::uuid, $2::uuid)', [request, incoming]]);
    expect(dependencies.confirm).not.toHaveBeenCalled(); expect(dependencies.query).toHaveBeenCalledTimes(2);
    const output = JSON.parse(dependencies.output.mock.calls[0][0]);
    expect(output.preview.assistance_request_id).toBe(request); expect(output.preview.administration_case_id).toBe(supportCase);
    expect(JSON.stringify(output)).not.toContain('PRIVATE'); expect(JSON.stringify(output)).not.toContain('a'.repeat(64));
  });
  it.each(['request', 'reference', 'church', 'membership', 'case', 'not final'])('rejects a mismatched %s before confirmation', async (kind) => {
    const { prepared, dependencies } = fixture('archive_church');
    if (kind === 'request') prepared.assistance_request_id = incoming;
    if (kind === 'reference') prepared.assistance_reference = 'DIFFERENT-CASE';
    if (kind === 'church') prepared.preview.church_id = incoming;
    if (kind === 'membership') prepared.preview.membership_id = incoming;
    if (kind === 'case') prepared.preview.administration_case_id = 'PRIVATE-CASE';
    if (kind === 'not final') prepared.preview.administrator_count = 2;
    await expect(runOwnerCommand({ ...options, action: 'archive_church', execute: true }, dependencies)).rejects.toThrow();
    expect(dependencies.confirm).not.toHaveBeenCalled(); expect(dependencies.output).not.toHaveBeenCalled();
    expect(dependencies.query).toHaveBeenCalledTimes(2);
  });
  it.each(['archive_church', 'replace_church_admin'] as const)('keeps native %s committed attempt and result validation', async (action) => {
    const { dependencies } = fixture(action);
    const result = await runOwnerCommand({ ...options, action, execute: true,
      ...(action === 'replace_church_admin' ? { replacementAccountId: incoming } : {}) }, dependencies);
    expect(result.status).toBe(action === 'archive_church' ? 'archived' : 'replaced');
    expect(dependencies.query.mock.calls[2][0]).toContain('begin_church_lifecycle_attempt');
    expect(dependencies.query.mock.calls[3][0]).toContain('execute_church_lifecycle');
    const output = JSON.parse(dependencies.output.mock.calls.at(-1)![0]);
    expect(output.assistance_request_id).toBe(request); expect(output.administration_case_id).toBe(supportCase);
    expect(JSON.stringify(dependencies.output.mock.calls)).not.toContain('PRIVATE');
    expect(JSON.stringify(dependencies.output.mock.calls)).not.toContain('a'.repeat(64));
  });
});
