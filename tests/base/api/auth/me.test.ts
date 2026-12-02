import { deepStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';

import type { User } from '../../../../src/base/auth/types.ts';
import type { SQLParams } from '../../../../src/ohne/database/adapter.ts';
import type { AnyHandler, Route } from '../../../../src/ohne/routes/route.ts';

import loginHandler from '../../../../src/base/api/auth/login.post.ts';
import meGetHandler from '../../../../src/base/api/auth/me.get.ts';
import mePatchHandler from '../../../../src/base/api/auth/me.patch.ts';
import { DEFAULT_ACCOUNT_LAYOUT } from '../../../../src/base/auth/account-layout.ts';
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
import { field } from '../../../../src/ohne/fields/field.ts';
import { useFields } from '../../../../src/ohne/fields/use-fields.ts';
import { hook } from '../../../../src/ohne/hooks/hook.ts';
import { useHooks } from '../../../../src/ohne/hooks/use-hooks.ts';
import { dispatch } from '../../../../src/ohne/http/dispatch.ts';
import { DEFAULTS } from '../../../../src/ohne/layers/config.ts';
import { useLayers } from '../../../../src/ohne/layers/use-layers.ts';
import { useMessages } from '../../../../src/ohne/messages/use-messages.ts';
import { usePrinter } from '../../../../src/ohne/printer/use-printer.ts';
import { clearQueryMetadata } from '../../../../src/ohne/query/metadata.ts';
import { queryUntyped } from '../../../../src/ohne/query/query.ts';
import { hashPassword } from '../../../../src/utils/crypto/index.ts';
import { jsonClone } from '../../../../src/utils/index.ts';
import { connectTest, dialect } from '../../../_dialect.ts';

usePrinter().configure({ stream: { write: () => true } });

// A tiny scrypt cost keeps hashing and the login timing-equalizer (`dummyVerify`) fast.
useLayers().add({
  path: '/auth-me-test',
  defaults: DEFAULTS,
  input: {
    auth: { password: { cost: 1024 } },
    collections: { locales: ['en', 'de'], defaultLocale: 'en' },
  },
});

useMessages().register('en', {});
useMessages().register('de', {});
useFields().register('password', { name: 'password', fieldType: passwordField });
useFields().register('roles', { name: 'roles', fieldType: rolesField });
useFields().register('language', { name: 'language', fieldType: languageField });
useFields().register('locale', { name: 'locale', fieldType: localeField });
useFields().register('timezone', { name: 'timezone', fieldType: timezoneField });
useFields().register('datePattern', { name: 'datePattern', fieldType: datePatternField });
useCollections().register('MeSecrets', {
  name: 'MeSecrets',
  collection: { fields: { label: field('text') } },
});
useCollections().register('Users', {
  name: 'Users',
  collection: {
    ...UsersCollection,
    fields: {
      ...UsersCollection.fields,
      secret: field('record', { collection: 'MeSecrets' }),
      phone: field('text', { nullable: true }),
    },
  },
});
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

function route(method: 'GET' | 'POST' | 'PATCH', pattern: string, handler: AnyHandler): Route {
  return { method, pattern, file: `${pattern}.ts`, layer: 'ohnejs/base', handler };
}

const ROUTES = {
  login: route('POST', '/auth/login', loginHandler as AnyHandler),
  get: route('GET', '/auth/me', meGetHandler as AnyHandler),
  patch: route('PATCH', '/auth/me', mePatchHandler as AnyHandler),
};

interface CallOptions {
  json?: unknown;
  cookie?: string;
  bearer?: string;
  ip?: string;
}

async function call(r: Route, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers();
  const sendBody = 'json' in options;
  if (sendBody) headers.set('Content-Type', 'application/json');
  if (options.cookie !== undefined) headers.set('Cookie', options.cookie);
  if (options.bearer !== undefined) headers.set('Authorization', `Bearer ${options.bearer}`);
  const request = new Request(`http://localhost${r.pattern}`, {
    method: r.method ?? 'GET',
    headers,
    body: sendBody ? JSON.stringify(options.json) : undefined,
  });
  const { response } = await dispatch(r, request, new URL(request.url), {}, { ip: options.ip });
  return response;
}

function cookiePair(response: Response): string {
  const header = response.headers.getSetCookie().find((c) => c.startsWith('session='));
  if (header === undefined) throw new Error('no session cookie was set');
  return header.split(';', 1)[0];
}

async function signIn(email: string, password = 'correct horse'): Promise<string> {
  await queryUntyped('Users').createOrThrow({ email, password });
  return cookiePair(await call(ROUTES.login, { json: { email, password } }));
}

async function patch(cookie: string, json: unknown): Promise<Response> {
  return call(ROUTES.patch, { cookie, json });
}

async function errorsOf(response: Response): Promise<Record<string, string>> {
  strictEqual(response.status, 422);
  const body = (await response.json()) as { data: { errors: Record<string, string> } };
  return body.data.errors;
}

function defaults(user: User): User {
  return {
    UUID: user.UUID,
    email: user.email,
    firstName: null,
    lastName: null,
    roles: [],
    dashboardLanguage: null,
    contentLanguage: null,
    timezone: null,
    dateFormat: 'LL',
    timeFormat: 'LTS',
    smartClipboard: false,
  };
}

describe('GET /auth/me', () => {
  it('answers the whole user, its settings at their defaults', async () => {
    const cookie = await signIn('reader@example.com');
    const response = await call(ROUTES.get, { cookie });
    strictEqual(response.status, 200);
    const user = (await response.json()) as User;
    strictEqual(user.email, 'reader@example.com');
    deepStrictEqual(user, defaults(user));
  });

  it('answers 204 uncached without a credential', async () => {
    const response = await call(ROUTES.get);
    strictEqual(response.status, 204);
    strictEqual(response.headers.get('cache-control'), 'no-store');
  });

  it('answers 204 for a dead session cookie and leaves it in place', async () => {
    const response = await call(ROUTES.get, { cookie: 'session=dead' });
    strictEqual(response.status, 204);
    deepStrictEqual(response.headers.getSetCookie(), []);
  });

  it('answers 401 for a dead bearer token', async () => {
    strictEqual((await call(ROUTES.get, { bearer: 'dead' })).status, 401);
  });

  it('answers 204 for a dead session cookie over a live bearer token, as the cookie wins', async () => {
    const token = (await signIn('both@example.com')).slice('session='.length);
    strictEqual((await call(ROUTES.get, { cookie: 'session=dead', bearer: token })).status, 204);
  });
});

describe('PATCH /auth/me', () => {
  it('round-trips every account setting and reads it back', async () => {
    const cookie = await signIn('settings@example.com');
    const settings = {
      firstName: 'Anduin',
      lastName: 'Wrynn',
      dashboardLanguage: 'de',
      contentLanguage: 'de',
      timezone: 'Europe/Berlin',
      dateFormat: 'YYYY-MM-DD',
      timeFormat: 'HH:mm',
      smartClipboard: true,
    };
    const response = await patch(cookie, settings);
    strictEqual(response.status, 200);
    const user = (await response.json()) as User;
    deepStrictEqual(user, { ...defaults(user), ...settings });
    deepStrictEqual(await (await call(ROUTES.get, { cookie })).json(), user);
  });

  it('clears a nullable setting with null', async () => {
    const cookie = await signIn('clear@example.com');
    strictEqual((await patch(cookie, { timezone: 'UTC' })).status, 200);
    const response = await patch(cookie, { timezone: null });
    strictEqual(((await response.json()) as User).timezone, null);
  });

  it('refuses a key outside the allowlist as an unknown field', async () => {
    const cookie = await signIn('strict@example.com');
    deepStrictEqual(await errorsOf(await patch(cookie, { nickname: 'x' })), {
      nickname: 'validation.unknownField',
    });
  });

  it('refuses email and roles, which only an administrator changes', async () => {
    const cookie = await signIn('fixed@example.com');
    const errors = await errorsOf(
      await patch(cookie, { email: 'other@example.com', roles: ['admin'], timezone: 'UTC' }),
    );
    deepStrictEqual(errors, { email: 'validation.unknownField', roles: 'validation.unknownField' });
    strictEqual(((await (await call(ROUTES.get, { cookie })).json()) as User).timezone, null);
  });

  it('runs the field validators and answers their messages per field', async () => {
    const cookie = await signIn('invalid@example.com');
    const errors = await errorsOf(
      await patch(cookie, { timezone: 'Mars/Olympus', dateFormat: '   ', dashboardLanguage: 'fr' }),
    );
    deepStrictEqual(errors, {
      timezone: 'auth.invalidTimezone',
      dateFormat: 'validation.emptyValue',
      dashboardLanguage: 'auth.unknownLanguage',
    });
  });

  it('answers 400 for a body that is not an object', async () => {
    const cookie = await signIn('shape@example.com');
    strictEqual((await patch(cookie, ['timezone'])).status, 400);
    strictEqual((await patch(cookie, null)).status, 400);
  });

  it('lets the auth:account-layout hook narrow the layout', async () => {
    const cookie = await signIn('narrow@example.com');
    let seen: { layout: unknown; email: string } | null = null;
    hook('auth:account-layout', (layout, context) => {
      seen = { layout: jsonClone(layout), email: context.user.email };
      return [{ card: ['timezone'] }];
    });
    try {
      deepStrictEqual(await errorsOf(await patch(cookie, { dateFormat: 'D' })), {
        dateFormat: 'validation.unknownField',
      });
      strictEqual((await patch(cookie, { timezone: 'UTC' })).status, 200);
      deepStrictEqual(seen, { layout: DEFAULT_ACCOUNT_LAYOUT, email: 'narrow@example.com' });
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  it('answers a field the hook places on login, on GET, and after a PATCH', async () => {
    hook('auth:account-layout', (layout) => [...layout, { card: ['phone'] }]);
    try {
      const email = 'placed@example.com';
      await queryUntyped('Users').createOrThrow({ email, password: 'correct horse' });
      const login = await call(ROUTES.login, { json: { email, password: 'correct horse' } });
      strictEqual(((await login.json()) as { phone: unknown }).phone, null);
      const cookie = cookiePair(login);
      const patched = await patch(cookie, { phone: '+1' });
      strictEqual(patched.status, 200);
      strictEqual(((await patched.json()) as { phone: unknown }).phone, '+1');
      const me = (await (await call(ROUTES.get, { cookie })).json()) as { phone: unknown };
      strictEqual(me.phone, '+1');
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  it('refuses every change once the hook empties the layout', async () => {
    const cookie = await signIn('locked@example.com');
    hook('auth:account-layout', () => []);
    try {
      deepStrictEqual(await errorsOf(await patch(cookie, { timezone: 'UTC' })), {
        timezone: 'validation.unknownField',
      });
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  it('changes the password, which the next login verifies, without echoing it', async () => {
    const cookie = await signIn('rotate@example.com', 'old horse');
    const response = await patch(cookie, { password: 'new horse', currentPassword: 'old horse' });
    strictEqual(response.status, 200);
    strictEqual('password' in ((await response.json()) as object), false);

    const email = 'rotate@example.com';
    strictEqual((await call(ROUTES.login, { json: { email, password: 'old horse' } })).status, 401);
    strictEqual((await call(ROUTES.login, { json: { email, password: 'new horse' } })).status, 200);
  });

  it('refuses a new password without the current one, or with a wrong one', async () => {
    const email = 'takeover@example.com';
    const cookie = await signIn(email);
    for (const currentPassword of [undefined, '', 42]) {
      deepStrictEqual(
        await errorsOf(await patch(cookie, { password: 'new horse', currentPassword })),
        {
          currentPassword: 'validation.required',
        },
      );
    }
    deepStrictEqual(
      await errorsOf(
        await patch(cookie, { password: 'new horse', currentPassword: 'wrong horse' }),
      ),
      { currentPassword: 'auth.incorrectPassword' },
    );

    strictEqual((await call(ROUTES.get, { cookie })).status, 200);
    const login = { email, password: 'correct horse' };
    strictEqual((await call(ROUTES.login, { json: login })).status, 200);
  });

  it('ignores a current password sent without a new one', async () => {
    const cookie = await signIn('unchanged@example.com');
    const response = await patch(cookie, { timezone: 'UTC', currentPassword: 'wrong horse' });
    strictEqual(response.status, 200);
    strictEqual(((await response.json()) as User).timezone, 'UTC');
  });

  it('refuses a password the layout does not place before checking the current one', async () => {
    const cookie = await signIn('unplaced@example.com');
    hook('auth:account-layout', () => [{ card: ['timezone'] }]);
    try {
      deepStrictEqual(await errorsOf(await patch(cookie, { password: 'new horse' })), {
        password: 'validation.unknownField',
      });
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  it('counts current password checks toward the login rate limit', async () => {
    const email = 'guesser@example.com';
    const cookie = await signIn(email);
    const ip = '198.51.100.7';
    const json = { password: 'new horse', currentPassword: 'wrong horse' };
    for (let n = 0; n < 10; n++)
      strictEqual((await call(ROUTES.patch, { cookie, ip, json })).status, 422);
    strictEqual((await call(ROUTES.patch, { cookie, ip, json })).status, 429);
    const login = { email, password: 'correct horse' };
    strictEqual((await call(ROUTES.login, { ip, json: login })).status, 429);
  });

  it('answers 401 without a session', async () => {
    strictEqual((await call(ROUTES.patch, { json: { timezone: 'UTC' } })).status, 401);
  });

  it('answers 401 when the user is deleted while the request runs', async () => {
    const cookie = await signIn('vanish@example.com');
    hook('auth:account-layout', async (layout, { user }) => {
      await queryUntyped('Users').where({ UUID: user.UUID }).delete();
      return layout;
    });
    try {
      strictEqual((await patch(cookie, { timezone: 'UTC' })).status, 401);
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  it('refuses a link to a record the user cannot read exactly as a missing one', async () => {
    const cookie = await signIn('linker@example.com');
    const hidden = (await queryUntyped('MeSecrets').createOrThrow({ label: 'x' })).UUID;
    hook('auth:account-layout', () => [{ card: ['secret'] }]);
    try {
      const missing = '01900000-0000-7000-8000-000000000000';
      deepStrictEqual(await errorsOf(await patch(cookie, { secret: hidden })), {
        secret: 'validation.invalidReference',
      });
      deepStrictEqual(await errorsOf(await patch(cookie, { secret: missing })), {
        secret: 'validation.invalidReference',
      });
    } finally {
      useHooks().delete('auth:account-layout');
    }
  });

  describe('racing another password write', () => {
    async function userOf(email: string): Promise<string> {
      const row = await queryUntyped('Users').where({ email }).findFirst();
      return row?.UUID as string;
    }

    function holdCurrentPasswordCheck(UUID: string): {
      reached: Promise<void>;
      resume: () => void;
    } {
      let resume!: () => void;
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const held = new Promise<void>((resolve) => (resume = resolve));
      afterRead = async (sql, params) => {
        if (!sql.includes('"password"') || sql.includes('"email"')) return;
        if (!JSON.stringify(params).includes(UUID)) return;
        afterRead = undefined;
        reach();
        await held;
      };
      return { reached, resume };
    }

    it('refuses a new password once a reset replaced the current one it checked', async () => {
      const email = 'raced-reset@example.com';
      const cookie = await signIn(email, 'old horse');
      const UUID = await userOf(email);
      const { reached, resume } = holdCurrentPasswordCheck(UUID);

      const changing = patch(cookie, { password: 'new horse', currentPassword: 'old horse' });
      await reached;
      await queryUntyped('Users').where({ UUID }).updateOrThrow({ password: 'reset horse' });
      resume();

      deepStrictEqual(await errorsOf(await changing), {
        currentPassword: 'auth.incorrectPassword',
      });
      strictEqual(
        (await call(ROUTES.login, { json: { email, password: 'new horse' } })).status,
        401,
      );
      const reset = { email, password: 'reset horse' };
      strictEqual((await call(ROUTES.login, { json: reset })).status, 200);
    });

    it('changes the password while a sign-in rehashes the current one', async () => {
      const email = 'raced-rehash@example.com';
      const cookie = await signIn(email, 'old horse');
      const UUID = await userOf(email);
      await db.run(`UPDATE "${collectionTableName('Users')}" SET "password" = ? WHERE "UUID" = ?`, [
        await hashPassword('old horse', { cost: 512 }),
        UUID,
      ]);
      const { reached, resume } = holdCurrentPasswordCheck(UUID);

      const changing = patch(cookie, { password: 'new horse', currentPassword: 'old horse' });
      await reached;
      const old = { email, password: 'old horse' };
      strictEqual((await call(ROUTES.login, { json: old })).status, 200);
      resume();

      strictEqual((await changing).status, 200);
      strictEqual(
        (await call(ROUTES.login, { json: { email, password: 'new horse' } })).status,
        200,
      );
    });

    it('changes a password stored through a wrapping field type', async () => {
      useFields().register('password', {
        name: 'password',
        fieldType: {
          ...passwordField,
          serialize: async (value, context) =>
            `wrapped:${await passwordField.serialize!(value, context)}`,
          deserialize: (value) => (value as string).slice('wrapped:'.length),
        },
      });
      clearQueryMetadata();
      try {
        const email = 'wrapped@example.com';
        const cookie = await signIn(email, 'old horse');
        const changed = await patch(cookie, {
          password: 'new horse',
          currentPassword: 'old horse',
        });
        strictEqual(changed.status, 200);
        const login = { email, password: 'new horse' };
        strictEqual((await call(ROUTES.login, { json: login })).status, 200);
      } finally {
        useFields().register('password', { name: 'password', fieldType: passwordField });
        clearQueryMetadata();
      }
    });
  });
});
