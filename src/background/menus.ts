/**
 * The context-menu tree and the language a menu click may ask for.
 *
 * Translate used to be one item, "Translate to <the language in settings>", so
 * anyone who needed a different language had to open settings first, and a
 * fresh profile with none set could not translate from the menu at all. It is
 * now a submenu: the user's default, their recent picks, then a fixed list.
 * The same goes for any custom action that uses the target-language token.
 *
 * Pure, with no `chrome` calls, so the Node checks can load it
 * (tools/menus-check.ts); `index.ts` turns the specs into menu items.
 */

import { TARGET_LANGUAGE } from '../core/prompts';
import type { WritingAction } from '../core/types';

/** English names: the prompt is written in English and names the language in it. */
export const MORE_LANGUAGES: readonly string[] = [
  'English',
  'Spanish',
  'Portuguese',
  'French',
  'German',
  'Italian',
  'Dutch',
  'Catalan',
  'Polish',
  'Swedish',
  'Ukrainian',
  'Russian',
  'Turkish',
  'Greek',
  'Arabic',
  'Hebrew',
  'Hindi',
  'Chinese (Simplified)',
  'Chinese (Traditional)',
  'Japanese',
  'Korean',
  'Indonesian',
  'Vietnamese',
  'Thai',
];

export const MAX_RECENT_LANGUAGES = 4;

/** Where the recent picks live: its own key, so neither the settings schema nor a backup changes. */
export const RECENT_LANGUAGES_KEY = 'proofkey:recent-languages';

/**
 * Ids are `<prefix><action id>` for a plain item and `…|<language>` for a
 * language. An action id never holds a bar (they are `custom-` plus a UUID
 * fragment, or a built-in name, and `parseBackup` refuses an imported one
 * with a bar or `::`) and a language never does either, because
 * `cleanLanguage` refuses it.
 */
const LANGUAGE_SEPARATOR = '|';
/** Submenu header and divider: ids no action or language can produce. */
const MORE_SUFFIX = '::more';
const SEPARATOR_SUFFIX = '::sep';

export interface MenuItemSpec {
  id: string;
  parentId: string;
  title?: string;
  type?: 'separator';
}

/**
 * A language as a short run of letters, spaces, brackets and hyphens, or null.
 * This is what may become prompt text, and the message that carries it comes
 * from a page's content script, so it is kept to what a language name looks
 * like rather than trusted.
 */
export function cleanLanguage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > 40) return null;
  return /^[\p{L}\p{M}][\p{L}\p{M} ()-]*$/u.test(name) ? name : null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The recent list after `language` was used: it goes first, once, and four are kept. */
export function pushRecentLanguage(recents: readonly string[], language: string): string[] {
  return [language, ...recents.filter((entry) => !same(entry, language))].slice(0, MAX_RECENT_LANGUAGES);
}

/**
 * Serialises read-modify-write updates to the recent-languages list so two
 * concurrent runs do not read the same list and overwrite one pick.
 */
export function createRecentLanguageRecorder(
  load: () => Promise<string[]>,
  save: (recents: string[]) => Promise<void>,
  onError: (error: unknown) => void = (error) => console.warn('[ProofKey] could not remember the language', error),
): (language: string, settingsLanguage: string) => Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  return (language, settingsLanguage) => {
    if (language.toLowerCase() === settingsLanguage.toLowerCase()) return Promise.resolve();
    const run = queue.then(async () => {
      try {
        await save(pushRecentLanguage(await load(), language));
      } catch (error) {
        onError(error);
      }
    });
    queue = run;
    return run;
  };
}

/** Whatever storage holds, as a list of clean names; anything else is dropped. */
export function readRecentLanguages(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  const clean: string[] = [];
  for (const entry of stored) {
    const name = cleanLanguage(entry);
    if (name && !clean.some((c) => same(c, name))) clean.push(name);
  }
  return clean.slice(0, MAX_RECENT_LANGUAGES);
}

/**
 * The items for the offered actions, under `root`. An action carrying the
 * target-language token becomes "<label> to ▸" with the default language first
 * (it needs no override: its item names none), then the recent picks, a
 * divider, and "More languages" holding the fixed list minus what is above.
 */
export function actionMenuItems(
  root: string,
  prefix: string,
  actions: readonly Pick<WritingAction, 'id' | 'label' | 'systemPrompt'>[],
  defaultLanguage: string,
  recents: readonly string[],
): MenuItemSpec[] {
  const items: MenuItemSpec[] = [];
  for (const action of actions) {
    const id = `${prefix}${action.id}`;
    if (!action.systemPrompt.includes(TARGET_LANGUAGE)) {
      items.push({ id, parentId: root, title: action.label });
      continue;
    }

    items.push({ id, parentId: root, title: `${action.label} to` });
    const shown: string[] = [];
    if (defaultLanguage) {
      items.push({ id: `${id}${LANGUAGE_SEPARATOR}`, parentId: id, title: defaultLanguage });
      shown.push(defaultLanguage);
    }
    for (const language of recents) {
      if (shown.length - (defaultLanguage ? 1 : 0) >= MAX_RECENT_LANGUAGES) break;
      if (shown.some((s) => same(s, language))) continue;
      items.push({ id: `${id}${LANGUAGE_SEPARATOR}${language}`, parentId: id, title: language });
      shown.push(language);
    }
    if (shown.length > 0) items.push({ id: `${id}${SEPARATOR_SUFFIX}`, parentId: id, type: 'separator' });
    const more = `${id}${MORE_SUFFIX}`;
    items.push({ id: more, parentId: id, title: 'More languages' });
    for (const language of MORE_LANGUAGES) {
      if (shown.some((s) => same(s, language))) continue;
      items.push({ id: `${id}${LANGUAGE_SEPARATOR}${language}`, parentId: more, title: language });
    }
  }
  return items;
}

/**
 * Reads a clicked item id. Null for anything that is not an action to run (a
 * divider, a submenu header). `language` is absent for a plain item and for the
 * default child, which both mean "use what the settings say".
 */
export function parseMenuId(id: string, prefix: string): { actionId: string; language?: string } | null {
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  if (rest.includes('::')) return null;
  const at = rest.indexOf(LANGUAGE_SEPARATOR);
  if (at === -1) return { actionId: rest };
  const language = rest.slice(at + 1);
  return language ? { actionId: rest.slice(0, at), language } : { actionId: rest.slice(0, at) };
}

/**
 * The language an explicit request may use: one of the fixed list, the user's
 * own default, or a recent pick — nothing else, however well formed. Without a
 * request the run keeps the default.
 */
export function runLanguage(
  override: unknown,
  defaultLanguage: string,
  recents: readonly string[],
): { language?: string } | { error: string } {
  if (override === undefined) return {};
  const language = cleanLanguage(override);
  const known = [...MORE_LANGUAGES, defaultLanguage, ...recents].filter(Boolean);
  if (!language || !known.some((k) => k === language)) return { error: 'That language is not on the menu.' };
  return { language };
}
