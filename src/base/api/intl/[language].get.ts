import { badRequest, defineHandler, notFound } from 'ohnejs';
import {
  canonicalizeLanguage,
  deriveIntlData,
  type IntlData,
  intlLanguage,
  isNull,
  isUndefined,
  setCapped,
} from 'ohnejs/utils';

import { translate } from '../../../ohne/http/translate.ts';

const derived = new Map<string, IntlData>();
const LIMIT = 64;
const MAX_LENGTH = 256;

/**
 * `GET /intl/:language`
 *
 * Serves the `Intl` data the dashboard formats a language with: names, presets, relative time, separators.
 * A browser may list a language it has no data for; the dashboard then fetches this and formats from it.
 * The data comes from the server's own engine, read through the language's fallback chain.
 * Responds `400` for a malformed language tag and `404` for a language the server has no data for either.
 */
export default defineHandler(({ params }): IntlData => {
  const language =
    params.language.length > MAX_LENGTH ? null : canonicalizeLanguage(params.language);
  if (isNull(language)) {
    throw badRequest(translate('api.messages.invalidLanguage', { language: params.language }));
  }
  const tag = intlLanguage(language);
  if (isUndefined(tag)) throw notFound(translate('api.intl.unknownLanguage', { language }));
  const data = derived.get(tag) ?? deriveIntlData(tag);
  setCapped(derived, tag, data, LIMIT);
  return data;
});
