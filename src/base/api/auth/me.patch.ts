import {
  badRequest,
  checkWriteInput,
  defineHandler,
  queryMetadata,
  queryUntyped,
  readJSONBody,
  unauthorized,
  useDialect,
} from 'ohnejs';
import { hasKey, isEmpty, isPlainObject, isString, isUndefined, pick } from 'ohnejs/utils';

import type { User } from '../../auth/types.ts';

import { validationError } from '../../../ohne/query/write/errors.ts';
import { runWrite } from '../../../ohne/query/write/run-write.ts';
import { checkPassword, stillPassword } from '../../auth/_check-password.ts';
import { accountFields, accountLayout } from '../../auth/account-layout.ts';
import { requireUser } from '../../auth/require-user.ts';
import { toUser } from '../../auth/to-user.ts';
import { linkReach } from '../../collections-api/gate.ts';

/**
 * `PATCH /auth/me`
 *
 * Updates the signed-in user's own account settings from a partial body and answers the whole `User`.
 * The body may name only the fields the account layout places; `email`, `roles`, or any other key is a `422`.
 * A new `password` needs `currentPassword`, the one it replaces; a check counts toward `auth.loginRateLimit`.
 * The write runs through the field pipeline, so sanitizers, validators, and the password hash apply.
 * A link the body names must be one the user could read, as on the collections API.
 * A validator failure answers `422` with per-field messages; a body that is not an object is a `400`.
 * No signed-in user is a `401`.
 */
export default defineHandler(async (): Promise<User> => {
  const user = await requireUser();
  const body = await readJSONBody();
  if (!isPlainObject(body)) throw badRequest();
  const { currentPassword, ...input } = body;
  const layout = await accountLayout(user);
  checkWriteInput(input, pick(queryMetadata('Users').fields, accountFields(layout)), 'update');
  const users = () => queryUntyped('Users').linkReach(linkReach).where({ UUID: user.UUID });
  let records;
  if (hasKey(input, 'password')) {
    if (!isString(currentPassword) || isEmpty(currentPassword))
      throw validationError({ currentPassword: 'validation.required' });
    const hash = await checkPassword(user.UUID, currentPassword, 'currentPassword');
    records = await runWrite(
      useDialect(),
      undefined,
      () => false,
      async (tx) => {
        if (!(await stillPassword(user.UUID, currentPassword, hash, tx)))
          throw validationError({ currentPassword: 'auth.incorrectPassword' });
        return users().use(tx).updateOrThrow(input);
      },
      () => undefined,
    );
  } else records = await users().updateOrThrow(input);
  const [record] = records;
  if (isUndefined(record)) throw unauthorized();
  return toUser(record, layout);
});
