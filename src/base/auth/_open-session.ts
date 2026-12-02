import { applyHook, queryUntyped } from 'ohnejs';
import { isBoolean } from 'ohnejs/utils';
import { randomToken } from 'ohnejs/utils/crypto';

import type { CreateSessionOptions } from './create-session.ts';

import { writeSessionCookie } from './_cookie.ts';
import { sessionLifetime } from './_lifetime.ts';
import { hashSessionToken } from './_token.ts';

/**
 * Opens a session as `createSession` does, running `check` once the row is stored, before `auth:signed-in`.
 * A throw from either removes the session again, so no cookie is written.
 */
export async function openSession(
  user: string,
  options: CreateSessionOptions | boolean,
  check?: () => Promise<void>,
): Promise<string> {
  const {
    method = 'custom',
    remember = true,
    multiFactor = false,
  } = isBoolean(options) ? { remember: options } : options;
  const token = randomToken(32);
  const now = Date.now();
  const lifetime = sessionLifetime(remember);
  await queryUntyped('Sessions')
    .unscoped()
    .where({ expiresAt: { atMost: now } })
    .delete();
  const { UUID } = await queryUntyped('Sessions')
    .unscoped()
    .createOrThrow({
      user,
      tokenHash: hashSessionToken(token),
      expiresAt: now + lifetime,
      verifiedAt: now,
    });
  const session = UUID as string;
  try {
    await check?.();
    await applyHook('auth:signed-in', { user, session, method, multiFactor });
  } catch (error) {
    await queryUntyped('Sessions').unscoped().where({ UUID: session }).delete();
    throw error;
  }
  writeSessionCookie(token, remember ? lifetime : undefined);
  return session;
}
