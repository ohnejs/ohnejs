import { applyHook, queryUntyped, type Transaction, unauthorized } from 'ohnejs';
import { isString, isUndefined } from 'ohnejs/utils';
import { verifyPassword } from 'ohnejs/utils/crypto';

import { validationError } from '../../ohne/query/write/errors.ts';
import { enforceLoginRateLimit } from './_login-rate-limit.ts';
import { acquirePasswordPermit } from './_password-permits.ts';
import { dummyVerify } from './dummy-verify.ts';

/**
 * Resolves the stored hash of `user` once `password` matches it, and answers `422` on `field` otherwise.
 * The check holds a password permit and counts toward `auth.loginRateLimit`, like a sign-in.
 * A wrong one fires `auth:credential-rejected` once the permit is back.
 * A user that no longer exists is a `401`.
 */
export async function checkPassword(
  user: string,
  password: string,
  field: string,
): Promise<string> {
  const release = acquirePasswordPermit();
  const hash = await enforceLoginRateLimit()
    .then(() => passwordMatches(user, password))
    .finally(release);
  if (!isUndefined(hash)) return hash;
  await applyHook('auth:credential-rejected', { method: 'password', user });
  throw validationError({ [field]: 'auth.incorrectPassword' });
}

/**
 * The stored hash when `password` is the one `user` signs in with; `401` when the user no longer exists.
 * A user without a password spends a `dummyVerify`, so the answer takes as long as a wrong one.
 */
async function passwordMatches(user: string, password: string): Promise<string | undefined> {
  const hash = await storedPassword(user);
  if (isUndefined(hash)) throw unauthorized();
  if (isString(hash)) return (await verifyPassword(password, hash)) ? hash : undefined;
  await dummyVerify(password);
  return undefined;
}

/**
 * The stored password hash of `user`, `null` without a password, `undefined` once the user is gone.
 * Pass `tx` to read inside an open write transaction.
 */
export async function storedPassword(
  user: string,
  tx?: Transaction,
): Promise<string | null | undefined> {
  const users = queryUntyped('Users').select('password');
  if (!isUndefined(tx)) users.use(tx);
  const row = await users.where({ UUID: user }).findFirst();
  return row?.password as string | null | undefined;
}

/**
 * Whether `password` still signs `user` in, given the `hash` it was last verified against.
 * An unchanged hash needs no second check; a changed one is verified again under a fresh password permit.
 * Pass `tx` to read inside an open write transaction.
 */
export async function stillPassword(
  user: string,
  password: string,
  hash: string,
  tx?: Transaction,
): Promise<boolean> {
  const stored = await storedPassword(user, tx);
  if (stored === hash) return true;
  if (!isString(stored)) return false;
  const release = acquirePasswordPermit();
  return verifyPassword(password, stored).finally(release);
}
