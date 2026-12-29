/**
 * Sentence segmentation, used to keep live checking cheap.
 *
 * Only sentences whose text changed are ever sent, and the one the caret sits
 * in is held back until the user stops — checking a half-typed sentence
 * produces nonsense suggestions and spends tokens to do it. See the settle pass
 * in `src/content/live.ts` for why "held back" is not "skipped": a message of
 * one unterminated sentence is nothing but the caret's sentence.
 *
 * `Intl.Segmenter` does the work where available: it handles scripts without
 * spaces and punctuation conventions that a regex would get wrong, which
 * matters for a tool that claims to work in any language.
 */

export interface Sentence {
  text: string;
  start: number;
  end: number;
}

const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
    : null;

export function segment(text: string): Sentence[] {
  if (!text) return [];

  if (segmenter) {
    const out: Sentence[] = [];
    for (const part of segmenter.segment(text)) {
      const value = part.segment;
      if (!value.trim()) continue;
      out.push(...splitAfterPeriods(value, part.index));
    }
    return out;
  }

  return fallbackSegment(text);
}

/**
 * Lower-case abbreviations that end in a period without ending the sentence
 * (English, Spanish, German, French, Italian, Portuguese). Keeping a word here
 * only costs a missed split; one that is missing costs a capital on the next
 * word ("Acme Inc. And they pay").
 */
export const ABBREVIATIONS: ReadonlySet<string> = new Set(
  (
    'etc vs approx incl dept est fig misc no nos vol cf al mr mrs ms dr prof sr sra srta dra lic ing ' +
    'inc ltd llc corp co bros sec ch st jr esq assoc gov min max ext ' +
    'aprox pág pag núm num tel av avda ej ud uds vd cía bzw usw ggf evtl bspw vgl mme mlle env sig sto pto'
  ).split(' '),
);

// A period, the whitespace after it, then (optionally opening punctuation and) a
// lower-case letter. `Intl.Segmenter` follows UAX #29 SB8 and does not break
// here, so "went well. we stay" is one segment until someone capitalises "we" —
// and then the boundaries, and every cache key built on them, change under the
// user's feet. Splitting here makes a boundary independent of that capital.
const LOWER_AFTER_PERIOD = /\.(\s+)(?=[¿¡"'(«“]*\p{Ll})/gu;

function splitAfterPeriods(value: string, offset: number): Sentence[] {
  const out: Sentence[] = [];
  let from = 0;
  LOWER_AFTER_PERIOD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOWER_AFTER_PERIOD.exec(value)) !== null) {
    if (!endsSentence(value, match.index)) continue;
    const end = match.index + 1 + match[1]!.length;
    out.push({ text: value.slice(from, end), start: offset + from, end: offset + end });
    from = end;
  }
  out.push({ text: value.slice(from), start: offset + from, end: offset + value.length });
  return out;
}

/** Whether the period at `dot` closes a sentence rather than an ellipsis, initial or abbreviation. */
function endsSentence(value: string, dot: number): boolean {
  if (value[dot - 1] === '.') return false;
  let begin = dot;
  while (begin > 0 && !/\s/u.test(value[begin - 1]!)) begin--;
  const word = value.slice(begin, dot);
  const core = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (word.includes('.') && /^\p{L}{1,2}(?:\.\p{L}{1,2})+$/u.test(core)) return false;
  if ([...core.replace(/[^\p{L}\p{N}]/gu, '')].length < 2) return false;
  if (begin === 0 && /^\d+$/.test(core)) return false;
  return !ABBREVIATIONS.has(core.toLowerCase());
}

/**
 * Whether `text` ends with terminal sentence punctuation, so a writer who
 * finished a sentence and paused does not have to wait for the longer settle
 * pass reserved for half-typed sentences.
 */
export function isSentenceComplete(text: string): boolean {
  const trimmed = text.trimEnd().replace(/["'”’»)\]}」』】》]+$/u, '');
  if (!trimmed) return false;
  const last = trimmed[trimmed.length - 1]!;
  if (last === '!' || last === '?' || last === '。' || last === '！' || last === '？') return true;
  if (last === '.') return endsSentence(trimmed, trimmed.length - 1);
  return false;
}

/** Only reached on engines without `Intl.Segmenter`; deliberately conservative. */
function fallbackSegment(text: string): Sentence[] {
  const out: Sentence[] = [];
  const pattern = /[^.!?。！？\n]+(?:[.!?。！？]+|\n+|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (!match[0].trim()) continue;
    out.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  return out;
}

/**
 * Whether the piece at `start` goes on from a quote that ended in "?" or "!":
 * `"Are you coming?" she asked.` The segmenter breaks there whatever follows,
 * and a capital on "she" would be a mistake put into correct text.
 */
export function continuesSentence(text: string, start: number): boolean {
  if (/^[”’»]/.test(text.slice(start).trimStart()) && /[!?…]\s*$/.test(text.slice(0, start))) return true;
  return /[!?…][^\S\n]?["'”’»“)\]」]+[^\S\n]*$/.test(text.slice(0, start));
}

/** Index of the sentence containing `caret`, or -1. */
export function sentenceAt(sentences: Sentence[], caret: number): number {
  return sentences.findIndex((sentence, index) =>
    index === sentences.length - 1
      ? caret >= sentence.start && caret <= sentence.end
      : caret >= sentence.start && caret < sentence.end,
  );
}

/**
 * Stable key for the cache. Trailing whitespace is ignored so that typing a
 * space after a finished sentence does not re-send it.
 */
export function sentenceKey(text: string): string {
  const normalised = text.trim();
  let hash = 5381;
  for (let i = 0; i < normalised.length; i++) {
    hash = ((hash << 5) + hash + normalised.charCodeAt(i)) | 0;
  }
  return `${normalised.length}:${(hash >>> 0).toString(36)}`;
}
