import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { revokeDeletionAuthSubject } from '../src/lib/account-deletion/auth-revocation.ts';

// Exact disposable stack only. These are actual Auth administrative deletion and
// session/refresh calls; App deleting standing is a separate synthetic fixture.
export async function verifyDeletionAuthRevocation({ url, publicKey, serviceRoleKey, container, sql }) {
  const origin = new URL(url);
  assert.equal(container === 'supabase_db_orthodox-routes' && origin.protocol === 'http:'
    && ['127.0.0.1', 'localhost'].includes(origin.hostname) && !origin.username && !origin.password
    && origin.pathname === '/' && !origin.search && !origin.hash, true, 'Auth deletion requires the exact CLI-local stack.');
  const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const boundedFetch = (input, init) => fetch(input, { ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
  const client = (key = publicKey, token = null) => createClient(url, key, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
    global: { fetch: boundedFetch, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) },
  });
  const admin = client(serviceRoleKey); const subjects = [];
  const password = `Synthetic-delete-${randomUUID()}-Aa1!`;
  const phoneStem = String(Date.now()).slice(-9);
  const makeUser = async (index) => {
    const email = `auth-deletion-${randomUUID()}@example.test`; const phone = `+390${phoneStem}${index}`;
    const created = await admin.auth.admin.createUser({ email, phone, password, email_confirm: true, phone_confirm: true,
      user_metadata: { synthetic_marker: `PRIVATE_USER_${index}` }, app_metadata: { synthetic_marker: `PRIVATE_APP_${index}` } });
    assert.equal(Boolean(created.error), false); assert.equal(typeof created.data.user?.id, 'string');
    const subject = { id: created.data.user.id, email, phone }; subjects.push(subject); return subject;
  };
  const signIn = async (subject) => {
    const actor = client(); const signed = await actor.auth.signInWithPassword({ email: subject.email, password });
    assert.equal(Boolean(signed.error), false); assert.equal(Boolean(signed.data.session), true);
    return { actor, access: signed.data.session.access_token, refresh: signed.data.session.refresh_token };
  };
  try {
    const account = await makeUser(1); const preAccount = await makeUser(2); const witness = await makeUser(3);
    const sessions = [await signIn(account), await signIn(account)];
    const preSession = await signIn(preAccount); const witnessSession = await signIn(witness);
    const createdAccount = await sessions[0].actor.schema('api').rpc('create_account', {
      p_display_name: 'Synthetic Auth Deletion', p_preferred_language: 'en', p_phone_e164: null,
    });
    assert.equal(Boolean(createdAccount.error), false);
    assert.equal(sql(`select count(*) from auth.sessions where user_id = ${literal(account.id)}::uuid;`), '2');
    const refusedAdmin = await client(publicKey, sessions[0].access).auth.admin.deleteUser(account.id, true);
    assert.equal(Boolean(refusedAdmin.error), true, 'An ordinary signed subject obtained administrative deletion.');
    assert.equal(sql(`select deleted_at is null from auth.users where id = ${literal(account.id)}::uuid;`), 't');
    sql(`update app.account set status = 'deleting', deleted_at = null where id = ${literal(account.id)}::uuid;`);

    for (const [subject, priorSessions] of [[account, sessions], [preAccount, [preSession]]]) {
      assert.deepEqual(await revokeDeletionAuthSubject(subject.id, admin), { status: 'revoked' });
      assert.equal(sql(`select exists(select 1 from auth.users where id = ${literal(subject.id)}::uuid and deleted_at is not null
        and coalesce(encrypted_password, '') = '' and raw_user_meta_data = '{}'::jsonb and raw_app_meta_data = '{}'::jsonb);`), 't');
      assert.equal(sql(`select count(*) from auth.sessions where user_id = ${literal(subject.id)}::uuid;`), '0');
      assert.equal(sql(`select count(*) from auth.refresh_tokens where user_id = ${literal(subject.id)} and not revoked;`), '0');
      assert.equal(sql(`select count(*) from auth.identities where user_id = ${literal(subject.id)}::uuid
        and (coalesce(identity_data, '{}'::jsonb) <> '{}'::jsonb or provider_id !~ '^[A-Za-z0-9_-]{43}$');`), '0');
      const fingerprint = () => sql(`select md5(to_jsonb(identity)::text) from auth.users as identity where id = ${literal(subject.id)}::uuid;`);
      const first = fingerprint(); assert.deepEqual(await revokeDeletionAuthSubject(subject.id, admin), { status: 'revoked' });
      assert.equal(fingerprint(), first, 'Repeated Auth revocation rewrote the tombstone.');
      for (const previous of priorSessions) {
        const current = await previous.actor.auth.getUser(previous.access);
        assert.equal(Boolean(current.error), true, 'A deleted Auth subject still resolved through the Auth API.');
        const refresh = await client().auth.refreshSession({ refresh_token: previous.refresh });
        assert.equal(Boolean(refresh.error), true, 'A deleted session minted a fresh access token.');
        if (subject.id === account.id) {
          const privateRead = await client(publicKey, previous.access).schema('api').rpc('current_account');
          assert.equal(Boolean(privateRead.error), true, 'A stale real JWT retained private account access after App deletion standing.');
        }
      }
      const signInAgain = await client().auth.signInWithPassword({ email: subject.email, password });
      assert.equal(Boolean(signInAgain.error), true);
    }
    assert.equal(sql(`select exists(select 1 from app.account where id = ${literal(account.id)}::uuid and status = 'deleting');`), 't');
    assert.equal(sql(`select count(*) from app.account where id = ${literal(preAccount.id)}::uuid;`), '0');
    const resurrected = await client(publicKey, preSession.access).schema('api').rpc('create_account', {
      p_display_name: 'Synthetic Stale JWT Resurrection', p_preferred_language: 'en', p_phone_e164: null,
    });
    assert.equal(Boolean(resurrected.error), true, 'A real stale JWT recreated an application account after actual Auth deletion.');
    assert.equal(sql(`select count(*) from app.account where id = ${literal(preAccount.id)}::uuid;`), '0');
    assert.equal(sql(`select app.current_email_is_verified(${literal(preAccount.id)}::uuid);`), 'f');
    const prePrivateRead = await client(publicKey, preSession.access).schema('api').rpc('current_account');
    assert.equal(Boolean(prePrivateRead.error), true, 'An actually deleted pre-account identity retained application access.');
    const ineligible = await client(publicKey, preSession.access).schema('api').rpc('current_eligibility');
    assert.equal(Boolean(ineligible.error), false); assert.equal(ineligible.data?.eligible, false);

    const definitions = () => sql(`select jsonb_agg(jsonb_build_object('oid', oid, 'body', md5(pg_get_functiondef(oid)),
      'acl', proacl::text, 'mode', provolatile, 'definer', prosecdef, 'config', proconfig) order by oid)
      from pg_proc where oid in ('app.current_actor_id()'::regprocedure, 'app.current_email_is_verified(uuid)'::regprocedure);`);
    const expected = definitions();
    const migration = (name) => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
    const guard = migration('20261201110000_auth_deleted_identity_boundary');
    sql(guard); assert.equal(definitions(), expected);
    sql(`${migration('20261029140000_account_lifecycle_read_boundary')}
      ${migration('20261020130000_verified_email_binding')} ${guard}`);
    assert.equal(definitions(), expected);
    for (const role of ['anon', 'authenticated', 'service_role', 'orthodox_routes_church_operator']) {
      for (const signature of ['app.current_actor_id()', 'app.current_email_is_verified(uuid)']) {
        assert.equal(sql(`select has_function_privilege(${literal(role)}, ${literal(signature)}, 'EXECUTE');`), 'f');
      }
    }
    assert.equal(sql(`select count(*) from pg_proc where oid in ('app.current_actor_id()'::regprocedure,
      'app.current_email_is_verified(uuid)'::regprocedure) and provolatile = 's' and proconfig @> array['search_path=""'];`), '2');
    assert.equal(sql(`select count(*) from pg_proc where (oid = 'app.current_actor_id()'::regprocedure and not prosecdef)
      or (oid = 'app.current_email_is_verified(uuid)'::regprocedure and prosecdef);`), '2');
    const normalAccount = await witnessSession.actor.schema('api').rpc('create_account', {
      p_display_name: 'Synthetic Unrelated Witness', p_preferred_language: 'en', p_phone_e164: null,
    });
    assert.equal(Boolean(normalAccount.error), false, 'Normal verified pre-account registration was broken.');
    assert.equal(Boolean((await witnessSession.actor.auth.getUser(witnessSession.access)).error), false);
    assert.equal(Boolean((await witnessSession.actor.auth.refreshSession({ refresh_token: witnessSession.refresh })).error), false);
    process.stdout.write('Deletion Auth revocation verified: actual soft deletion with retained FK targets, metadata/identity clearing, two-session revocation, refresh/login refusal, stale real JWT denial including pre-account resurrection, unchanged tombstone retry, normal registration/unrelated session preservation and composed migration/mode/ACL replay.\n');
  } finally {
    for (const subject of subjects) {
      sql(`delete from app.account where id = ${literal(subject.id)}::uuid;`);
      const removed = await admin.auth.admin.deleteUser(subject.id);
      assert.equal(Boolean(removed.error), false, 'Synthetic Auth deletion identity cleanup failed.');
      sql(`delete from auth.audit_log_entries where payload->>'user_id' = ${literal(subject.id)} or payload->>'actor_id' = ${literal(subject.id)};`);
      assert.equal(sql(`select count(*) from auth.users where id = ${literal(subject.id)}::uuid;`), '0');
    }
  }
}
