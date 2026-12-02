import type { AddressInfo } from 'node:net';

import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import type { SQLParams } from '../../../../src/ohne/database/adapter.ts';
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
import { buildDesiredSchema } from '../../../../src/ohne/database/schema/desired.ts';
import { syncDatabase } from '../../../../src/ohne/database/schema/sync.ts';
import { registerDatabase, registerDialect } from '../../../../src/ohne/database/use-database.ts';
import { useFields } from '../../../../src/ohne/fields/use-fields.ts';
import { hook } from '../../../../src/ohne/hooks/hook.ts';
import { useHooks } from '../../../../src/ohne/hooks/use-hooks.ts';
import { dispatch } from '../../../../src/ohne/http/dispatch.ts';
import { createRouter } from '../../../../src/ohne/http/router.ts';
import { createServer } from '../../../../src/ohne/http/server.ts';
import { DEFAULTS } from '../../../../src/ohne/layers/config.ts';
import { useLayers } from '../../../../src/ohne/layers/use-layers.ts';
import { usePrinter } from '../../../../src/ohne/printer/use-printer.ts';
import { queryUntyped } from '../../../../src/ohne/query/query.ts';
import { connectTest, dialect } from '../../../_dialect.ts';

usePrinter().configure({ stream: { write: () => true } });
useLayers().add({ path: '/login-test', defaults: DEFAULTS, input: {} });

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
registerDialect(dialect);
registerDatabase(
  new Proxy(db, {
    get(target, key) {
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

async function attempt(
  ip: string,
  signal?: AbortSignal,
  email = 'thrall@horde.gg',
  password = 'lok-tar',
): Promise<Response> {
  const request = new Request('http://localhost/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal,
  });
  const { response } = await dispatch(login, request, new URL(request.url), {}, { ip });
  return response;
}

describe('POST /auth/login', () => {
  it('answers 503 with Retry-After to a second login from an IP already checking one', async () => {
    const [first, second] = await Promise.all([attempt('203.0.113.7'), attempt('203.0.113.7')]);
    deepStrictEqual([first.status, second.status].sort(), [401, 503]);
    strictEqual((first.status === 503 ? first : second).headers.get('Retry-After'), '1');

    strictEqual((await attempt('203.0.113.7')).status, 401);
  });

  it('keeps the permit of a client that goes away until its check settles', async () => {
    const controller = new AbortController();
    const first = attempt('203.0.113.8', controller.signal);
    await new Promise(setImmediate);
    controller.abort();

    strictEqual((await attempt('203.0.113.8')).status, 503);
    await first;
  });

  it('answers 429 past ten attempts a minute from one IP', async () => {
    for (let i = 0; i < 10; i++)
      strictEqual((await attempt('198.51.100.1', undefined, `grunt-${i}@horde.gg`)).status, 401);
    const refused = await attempt('198.51.100.1', undefined, 'grunt-10@horde.gg');
    strictEqual(refused.status, 429);
    const retryAfter = Number(refused.headers.get('Retry-After'));
    ok(retryAfter >= 1 && retryAfter <= 6);
    strictEqual((await attempt('198.51.100.2', undefined, 'grunt-10@horde.gg')).status, 401);
  });

  it('counts no attempt for a 503', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => attempt('198.51.100.3')));
    deepStrictEqual(answers.map((answer) => answer.status).sort(), [
      401,
      ...Array.from({ length: 11 }, () => 503),
    ]);
    strictEqual((await attempt('198.51.100.3')).status, 401);
  });

  it('counts no attempt for a 400', async () => {
    for (let i = 0; i < 11; i++) {
      const request = new Request('http://localhost/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'thrall@horde.gg' }),
      });
      const { response } = await dispatch(
        login,
        request,
        new URL(request.url),
        {},
        {
          ip: '198.51.100.4',
        },
      );
      strictEqual(response.status, 400);
    }
    strictEqual((await attempt('198.51.100.4')).status, 401);
  });

  it('runs one password check per IPv6 /64', async () => {
    const [first, second] = await Promise.all([
      attempt('2001:db8:5:6::1'),
      attempt('2001:db8:5:6::2'),
    ]);
    deepStrictEqual([first.status, second.status].sort(), [401, 503]);
  });

  it('answers 400 to an email carrying U+0000', async () => {
    strictEqual((await attempt('203.0.113.40', undefined, 'thrall\u0000@horde.gg')).status, 400);
  });

  it('answers 413 to a body past 4 KB', async () => {
    const { server } = createServer(createRouter([login]), {
      maxBodySize: DEFAULTS.api.maxBodySize,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/login`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'thrall@horde.gg', password: 'x'.repeat(5 * 1024) }),
        },
      );
      strictEqual(response.status, 413);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('POST /auth/login racing a password change', () => {
  async function racing(
    email: string,
    change: (UUID: string) => void,
  ): Promise<{ response: Response; fired: string[]; sessions: number }> {
    const { UUID } = await queryUntyped('Users').createOrThrow({ email, password: 'old-password' });
    const fired: string[] = [];
    hook('auth:signed-in', () => {
      fired.push('signed-in');
    });
    hook('auth:credential-rejected', () => {
      fired.push('credential-rejected');
    });
    change(UUID as string);
    try {
      const response = await attempt('192.0.2.1', undefined, email, 'old-password');
      const sessions = await queryUntyped('Sessions').unscoped().where({ user: UUID }).count();
      return { response, fired, sessions };
    } finally {
      afterRead = undefined;
      useHooks().delete('auth:signed-in');
      useHooks().delete('auth:credential-rejected');
      useHooks().delete('record:committed');
    }
  }

  function changePassword(UUID: string): Promise<unknown> {
    return queryUntyped('Users').where({ UUID }).updateOrThrow({ password: 'new-password' });
  }

  function assertRefused({ response, fired, sessions }: Awaited<ReturnType<typeof racing>>): void {
    strictEqual(response.status, 401);
    deepStrictEqual(response.headers.getSetCookie(), []);
    strictEqual(sessions, 0);
    deepStrictEqual(fired, ['credential-rejected']);
  }

  it('opens no session for a password changed after the login read it', async () => {
    const email = 'jaina@kirintor.gg';
    const result = await racing(email, (UUID) => {
      afterRead = async (sql, params) => {
        if (!sql.includes('"password"') || !JSON.stringify(params).includes(email)) return;
        afterRead = undefined;
        await changePassword(UUID);
      };
    });
    assertRefused(result);
  });

  it('opens no session for a password changed after the session was stored', async () => {
    const result = await racing('khadgar@kirintor.gg', (UUID) => {
      hook('record:committed', async ({ collection, operation }) => {
        if (collection !== 'Sessions' || operation !== 'create') return;
        useHooks().delete('record:committed');
        await changePassword(UUID);
      });
    });
    assertRefused(result);
  });

  it('signs in two parallel logins of one user', async () => {
    const email = 'medivh@kirintor.gg';
    const { UUID } = await queryUntyped('Users').createOrThrow({ email, password: 'old-password' });
    const answers = await Promise.all([
      attempt('192.0.2.2', undefined, email, 'old-password'),
      attempt('192.0.2.3', undefined, email, 'old-password'),
    ]);
    deepStrictEqual(
      answers.map((answer) => answer.status),
      [200, 200],
    );
    strictEqual(await queryUntyped('Sessions').unscoped().where({ user: UUID }).count(), 2);
  });
});
