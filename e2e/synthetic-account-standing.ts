import { spawnSync } from 'node:child_process';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const names = { passenger: 'Browser Passenger', driver: 'Browser Driver', other: 'Browser Other' } as const;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const unavailable = () => new Error('The exact local synthetic account fixture is unavailable.');

// Test-process control only: never imported by the application or exposed as HTTP.
// Pin CLI-local API context, the exact disposable container and run-unique fixture
// email/name. No remote target, broad UPDATE, user key or raw diagnostic is accepted.
export function syntheticAccountStanding(apiUrl: string, subject: { email: string; name: string }) {
  let origin: URL;
  try { origin = new URL(apiUrl); } catch { throw unavailable(); }
  const marker = /^core-(passenger|driver|other)-[0-9]+-[0-9]+@example\.test$/.exec(subject.email);
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(origin.hostname)
    || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/'
    || !marker || names[marker[1] as keyof typeof names] !== subject.name) throw unavailable();
  const sql = (input: string) => {
    const result = spawnSync('docker', ['exec', '-i', 'supabase_db_orthodox-routes', 'psql', '-U', 'postgres', '-d', 'postgres',
      '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate', '-f', '-'], {
      input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    if (result.status !== 0) throw unavailable();
    return result.stdout.trim();
  };
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(sql(`select jsonb_build_object('id', account.id, 'status', account.status,
      'updated_at', account.updated_at, 'deleted_at', account.deleted_at)
      from app.account as account join auth.users as identity on identity.id = account.id
      where identity.email = ${literal(subject.email)} and account.display_name = ${literal(subject.name)};`));
  } catch { throw unavailable(); }
  if (!value || typeof value.id !== 'string' || !UUID.test(value.id) || value.status !== 'active'
    || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at)) || value.deleted_at !== null) throw unavailable();
  const id = value.id; const updatedAt = value.updated_at;
  const target = `id = ${literal(id)}::uuid and display_name = ${literal(subject.name)}
    and exists (select 1 from auth.users where id = ${literal(id)}::uuid and email = ${literal(subject.email)})`;
  const update = (assignment: string) => {
    if (sql(`set lock_timeout = '5s'; update app.account set ${assignment} where ${target} returning true;`) !== 't') throw unavailable();
  };
  return {
    set(state: 'deleting' | 'deleted') {
      if (!['deleting', 'deleted'].includes(state)) throw unavailable();
      update(`status = ${literal(state)}, updated_at = clock_timestamp(),
        deleted_at = ${state === 'deleted' ? 'clock_timestamp()' : 'null'}`);
    },
    restore() { update(`status = 'active', updated_at = ${literal(updatedAt)}::timestamptz, deleted_at = null`); },
  };
}
