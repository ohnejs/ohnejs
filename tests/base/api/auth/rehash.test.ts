import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';

import type { SQLParams, Transaction } from '../../../../src/ohne/database/adapter.ts';
import type { AnyHandler, Route } from '../../../../src/ohne/routes/route.ts';

import loginHandler from '../../../../src/base/api/auth/login.post.ts';
import SessionsCollection from '../../../../src/base/collections/Sessions.ts';
import UsersCollection from '../../../../src/base/collections/Users.ts';
import datePatternField from '../../../../src/base/fields/date-pattern.ts';
import languageField from '../../../../src/base/fields/language.ts';
import localeField from '../../../../src/base/fields/locale.ts';
import passwordField from '../../../../src/base/fields/password.ts';
import rolesField from '../../../../src/base/fields/roles.ts';
import timezoneField from '../../../../src/base/fields/timezone.ts';
import { useCollections } from '../../../../src/ohne/collections/use-collections.ts';
import { collectionTableName } from '../../../../src/ohne/database/naming/table-names.ts';
import { buildDesiredSchema } from '../../../../src/ohne/database/schema/desired.ts';
import { syncDatabase } from '../../../../src/ohne/database/schema/sync.ts';
import { registerDatabase, registerDialect } from '../../../../src/ohne/database/use-database.ts';
import { useFields } from '../../../../src/ohne/fields/use-fields.ts';
import { dispatch } from '../../../../src/ohne/http/dispatch.ts';
import { useLayers } from '../../../../src/ohne/layers/use-layers.ts';
import { usePrinter } from '../../../../src/ohne/printer/use-printer.ts';
import { queryUntyped } from '../../../../src/ohne/query/query.ts';
import { hashPassword } from '../../../../src/utils/crypto/index.ts';
import { busyError, connectTest, dialect } from '../../../_dialect.ts';

usePrinter().configure({ stream: { write: () => true } });

useLayers().add({
  path: '/auth-rehash-test',
  input: { auth: { password: { cost: 1024, minLength: 4 } } },
});

useFields().register('password', { name: 'password', fieldType: passwordField });
useFields().register('roles', { name: 'roles', fieldType: rolesField });
useFields().register('language', { name: 'language', fieldType: languageField });
useFields().register('locale', { name: 'locale', fieldType: localeField });
useFields().register('timezone', { name: 'timezone', fieldType: timezoneField });
useFields().register('datePattern', { name: 'datePattern', fieldType: datePatternField });
useCollections().register('Users', { name: 'Users', collection: UsersCollection });
useCollections().register('Sessions', { name: 'Sessions', collection: SessionsCollection });

const db = await connectTest();
let afterRead: ((sql: string, params?: SQLParams) => Promise<void>) | undefined;
let busy = false;
registerDialect(dialect);
registerDatabase(
  new Proxy(db, {
    get(target, key) {
      if (key === 'transaction')
        return <T>(fn: (tx: Transaction) => Promise<T>, mode?: 'deferred' | 'immediate') =>
          busy ? Promise.reject(busyError()) : target.transaction(fn, mode);
      const value = Reflect.get(target, key);
      if (key !== 'query' && key !== 'queryOne') return value.bind(target);
      return async (sql: string, params?: SQLParams) => {
        const rows = await value.call(target, sql, params);
        await afterRead?.(sql, params);
        return rows;
      };
    },
  }),
);
await syncDatabase(db, dialect, {
  desired: buildDesiredSchema(useCollections(), useFields() as never),
});

const login: Route = {
  method: 'POST',
  pattern: '/auth/login',
  file: '/auth/login.ts',
  layer: 'ohnejs/base',
  handler: loginHandler as AnyHandler,
};

async function attempt(email: string, password: string): Promise<Response> {
  const request = new Request('http://localhost/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const { response } = await dispatch(login, request, new URL(request.url), {});
  return response;
}

async function storedHash(email: string): Promise<string> {
  const row = await db.queryOne<{ password: string }>(
    'SELECT "password" FROM "Users" WHERE "email" = ?',
    [email],
  );
  ok(row);
  return row.password;
}

describe('login rehashes a stale-cost password', () => {
  it('rewrites the stored hash at the raised cost, even below a raised minimum length', async () => {
    await queryUntyped('Users').createOrThrow({ email: 'anduin@example.com', password: 'hunter2' });
    ok((await storedHash('anduin@example.com')).startsWith('scrypt$1024$'));

    useLayers().add({
      path: '/auth-rehash-raise',
      input: { auth: { password: { cost: 2048, minLength: 12 } } },
    });

    const wrong = await attempt('anduin@example.com', 'nope');
    strictEqual(wrong.status, 401);
    ok((await storedHash('anduin@example.com')).startsWith('scrypt$1024$'));

    const raised = await attempt('anduin@example.com', 'hunter2');
    strictEqual(raised.status, 200);
    ok((await storedHash('anduin@example.com')).startsWith('scrypt$2048$'));

    const settled = await attempt('anduin@example.com', 'hunter2');
    strictEqual(settled.status, 200);
    ok((await storedHash('anduin@example.com')).startsWith('scrypt$2048$'));
  });
});

describe('login rehashes only the password it verified', () => {
  async function staleAccount(email: string): Promise<string> {
    const { UUID } = await queryUntyped('Users').createOrThrow({
      email,
      password: 'stale-password',
    });
    await db.run(`UPDATE "${collectionTableName('Users')}" SET "password" = ? WHERE "UUID" = ?`, [
      await hashPassword('stale-password', { cost: 512 }),
      UUID as string,
    ]);
    return UUID as string;
  }

  function sessionsOf(user: string): Promise<number> {
    return queryUntyped('Sessions').unscoped().where({ user }).count();
  }

  it('keeps a reset that lands while the login rehashes', async () => {
    const email = 'varian@example.com';
    const UUID = await staleAccount(email);
    afterRead = async (sql, params) => {
      if (!sql.includes('"password"') || !JSON.stringify(params).includes(email)) return;
      afterRead = undefined;
      await queryUntyped('Users').where({ UUID }).updateOrThrow({ password: 'reset-password' });
    };

    strictEqual((await attempt(email, 'stale-password')).status, 401);
    strictEqual(await sessionsOf(UUID), 0);
    strictEqual((await attempt(email, 'stale-password')).status, 401);
    strictEqual((await attempt(email, 'reset-password')).status, 200);
  });

  it('signs in two parallel logins that both rehash', async () => {
    const email = 'tirion@example.com';
    const UUID = await staleAccount(email);

    const answers = await Promise.all([
      attempt(email, 'stale-password'),
      attempt(email, 'stale-password'),
    ]);
    deepStrictEqual(
      answers.map((answer) => answer.status),
      [200, 200],
    );
    strictEqual(await sessionsOf(UUID), 2);
    ok(!(await storedHash(email)).startsWith('scrypt$512$'));
    strictEqual((await attempt(email, 'stale-password')).status, 200);
  });

  it('answers 503 when the rehash finds the database busy', async () => {
    const email = 'bolvar@example.com';
    const UUID = await staleAccount(email);
    busy = true;
    try {
      const response = await attempt(email, 'stale-password');
      strictEqual(response.status, 503);
      strictEqual(response.headers.get('Retry-After'), '1');
    } finally {
      busy = false;
    }
    strictEqual(await sessionsOf(UUID), 0);
    ok((await storedHash(email)).startsWith('scrypt$512$'));
  });
});
