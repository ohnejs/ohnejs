import { isString, isUndefined, parseMediaType } from '../../utils/index.ts';
import { badRequest, unsupportedMediaType } from './http-error.ts';
import { readRawBody } from './read-raw-body.ts';
import { translate } from './translate.ts';
import { useRequest } from './use-request.ts';

/**
 * Reads a form request body into `FormData`.
 * Accepts `multipart/form-data` and `application/x-www-form-urlencoded`.
 * Any other `Content-Type` rejects with `415`, a malformed body with `400`.
 * A U+0000 (NUL) in a field name, a text value, or a file name rejects with `400`; file content may hold one.
 * An absent body yields empty `FormData`.
 * Valid only within a request.
 *
 * File parts are buffered in memory, bounded by `api.maxBodySize`.
 *
 * @example
 * ```ts
 * const form = await readFormBody()
 * form.get('email')  // -> 'a@b.c'
 * form.get('avatar') // -> File
 * ```
 */
export async function readFormBody(): Promise<FormData> {
  const contentType = useRequest().headers.get('content-type') ?? '';
  const { type } = parseMediaType(contentType);
  if (type !== 'multipart/form-data' && type !== 'application/x-www-form-urlencoded') {
    throw unsupportedMediaType();
  }

  const bytes = await readRawBody();
  if (isUndefined(bytes)) return new FormData();

  let form: FormData;
  try {
    const body = type === 'multipart/form-data' ? bytes : withEmptyValues(bytes);
    form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
  } catch {
    throw badRequest(translate('api.body.invalidForm'));
  }
  for (const [name, value] of form) {
    if (name.includes('\0') || (isString(value) ? value : value.name).includes('\0'))
      throw badRequest(translate('api.body.containsNUL'));
  }
  return form;
}

const AMPERSAND = 0x26;
const EQUALS = 0x3d;
const QUESTION_MARK = 0x3f;

/**
 * Appends `=` to every non-empty urlencoded pair that lacks one, leaving the parsed entries unchanged.
 */
function withEmptyValues(bytes: Uint8Array): Uint8Array {
  // The urlencoded parser takes quadratic time over pairs without `=`.
  const out = new Uint8Array(Math.ceil(bytes.length * 1.5));
  let length = 0;
  let open = false;
  let valued = false;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    if (byte === AMPERSAND) {
      if (open && !valued) out[length++] = EQUALS;
      open = valued = false;
    } else if (index > 0 || byte !== QUESTION_MARK) {
      open = true;
      valued ||= byte === EQUALS;
    }
    out[length++] = byte;
  }
  if (open && !valued) out[length++] = EQUALS;
  return out.subarray(0, length);
}
