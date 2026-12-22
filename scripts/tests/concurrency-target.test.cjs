// The concurrency tests write to a database, so the check on where they may connect is
// tested here without any database. This file runs as part of the normal test command.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseTarget, createDatabase } = require('./concurrency/database.cjs');

test('the concurrency tests accept only a PostgreSQL server on this machine', () => {
  for (const [host, expected] of [['localhost', 'localhost'], ['127.0.0.1', '127.0.0.1'], ['[::1]', '::1']]) {
    const target = parseTarget(`postgres://tester:p%40ss@${host}:55432/postgres`);
    assert.deepEqual([target.host, target.port, target.user, target.password, target.database], [expected, 55432, 'tester', 'p@ss', 'postgres']);
  }
  for (const url of [
    'postgres://postgres:x@db.example.supabase.co:5432/postgres',
    'postgres://postgres:x@localhost.example.com/postgres',
    'postgres://localhost:x@db.example.com/postgres',
    'postgres://postgres:x@192.168.0.10/postgres',
    'postgres://postgres:x@0.0.0.0/postgres',
    'postgres://postgres:x@localhost/postgres?host=db.example.com',
    'postgres://postgres:x@localhost/postgres#db.example.com',
    'postgres:///postgres',
    'postgres://localhost/postgres',
    'https://postgres:x@localhost/postgres',
    'localhost',
  ]) assert.throws(() => parseTarget(url), /CONCURRENCY_DATABASE_URL/, url);
});

test('a missing address is a failure, never a skip', async () => {
  for (const value of ['', null]) await assert.rejects(() => createDatabase(value), /未設定/);
});
