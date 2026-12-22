// A throwaway database on a real PostgreSQL server, for tests that need several connections.
// Only a server on this machine is ever contacted, and never a Supabase one.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const migrationsDir = path.resolve(__dirname, '../../../supabase/migrations');
const VARIABLE = 'CONCURRENCY_DATABASE_URL';
const LOCAL_HOSTS = new Map([['localhost', 'localhost'], ['127.0.0.1', '127.0.0.1'], ['[::1]', '::1']]);

/** Turns the URL into explicit settings, or throws. Nothing is connected to here. */
function parseTarget(value) {
  if (!value) throw new Error(`${VARIABLE} が未設定です。localhost のテスト用 PostgreSQL を指定してください`);
  let url;
  try { url = new URL(value); } catch { throw new Error(`${VARIABLE} の形式が不正です`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error(`${VARIABLE} は postgres:// で始めてください`);
  const host = LOCAL_HOSTS.get(url.hostname);
  if (!host) throw new Error(`${VARIABLE} に指定できるのは localhost だけです`);
  // PostgreSQL URLs may carry ?host=..., which would replace the host checked above.
  if (url.search || url.hash) throw new Error(`${VARIABLE} にパラメータは付けられません`);
  if (!url.username) throw new Error(`${VARIABLE} にユーザー名がありません`);
  return {
    host,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)) || 'postgres',
    ssl: false,
    connectionTimeoutMillis: 10000,
  };
}

// The minimum stand-in for what Supabase provides: three roles, the auth tables and
// function the migrations refer to, and the default privileges on the public schema.
const SUPABASE_STAND_IN = `
  do $$ declare r text; begin
    foreach r in array array['anon','authenticated','service_role'] loop
      if not exists (select 1 from pg_roles where rolname=r) then execute format('create role %I',r); end if;
    end loop;
  end $$;
  alter role service_role bypassrls;
  create schema auth;
  create table auth.users(id uuid primary key);
  create table auth.identities(user_id uuid, provider text, identity_data jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
  grant usage on schema public,auth to anon,authenticated,service_role;
  grant execute on all functions in schema auth to anon,authenticated,service_role;
  alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
  alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
`;

/** Creates a new database, applies every migration unchanged, and returns how to connect and drop it. */
async function createDatabase(value = process.env[VARIABLE]) {
  const target = parseTarget(value);
  const { Client } = require('pg');
  const connect = async (database) => {
    const client = new Client({ ...target, database });
    await client.connect();
    return client;
  };

  const server = await connect(target.database);
  const name = `limu_concurrency_${crypto.randomBytes(6).toString('hex')}`;
  const drop = async () => {
    try { await server.query(`drop database if exists ${name} with (force)`); } finally { await server.end(); }
  };
  try {
    // A tunnel can make a remote server look local. Supabase servers always have this role.
    const supabase = await server.query("select 1 from pg_roles where rolname='supabase_admin'");
    if (supabase.rowCount) throw new Error('Supabase のデータベースには接続できません。テスト用の PostgreSQL を指定してください');
    await server.query(`create database ${name}`);
    const setup = await connect(name);
    try {
      await setup.query(SUPABASE_STAND_IN);
      for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
        try { await setup.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8')); }
        catch (e) { e.message = `${file}: ${e.message}`; throw e; }
      }
    } finally { await setup.end(); }
    const version = (await server.query('show server_version')).rows[0].server_version;
    return { version, connect: () => connect(name), drop };
  } catch (error) {
    await drop().catch(() => {}); // Keep the first error, which explains the failure.
    throw error;
  }
}

module.exports = { parseTarget, createDatabase };
