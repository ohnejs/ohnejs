import { isEmpty } from '../is/is-empty.ts';
import { setCapped } from '../map/set-capped.ts';
import { languageFallbacks } from './language-fallbacks.ts';

const resolved = new Map<string, string | undefined>();
const LIMIT = 256;
const EXTENSION = /-[a-wyz0-9]-|-x-/i;

/**
 * The tag `Intl` formats `language` with: the most specific entry of its fallback chain that has real data.
 * The probe skips extensions like `-u-ca-chinese`, which a language keeps whenever its base has data.
 * An engine may list a language it has no data for, and then format with CLDR root placeholders like `M09`.
 * Returns `undefined` when no entry has data, so `Intl` falls back to the engine's default language.
 *
 * @example
 * ```ts
 * intlLanguage('de-AT') // -> 'de-AT'
 * intlLanguage('bs')    // -> 'bs', or undefined in a browser without Bosnian data
 * ```
 */
export function intlLanguage(language: string): string | undefined {
  let tag = resolved.get(language);
  if (!resolved.has(language)) {
    const base = language.split(EXTENSION, 1)[0];
    const found = languageFallbacks(base).find(hasData);
    tag = found === base ? language : found;
  }
  setCapped(resolved, language, tag, LIMIT);
  return tag;
}

/**
 * Whether `Intl` formats `tag` with its own data rather than CLDR root placeholders.
 */
function hasData(tag: string): boolean {
  if (isEmpty(Intl.DateTimeFormat.supportedLocalesOf(tag))) return false;
  const month = new Intl.DateTimeFormat(tag, { month: 'long', timeZone: 'UTC' });
  return !/^M\d{2}$/.test(month.format(Date.UTC(2024, 8, 1)));
}
