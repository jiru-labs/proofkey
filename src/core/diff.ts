/**
 * Word-level diff between the original text and a model's rewrite.
 *
 * This is load-bearing in two places. It is how a correction gets applied to a
 * rich text editor without destroying formatting — replacing a whole block with
 * a flat string deletes every tag inside it, so instead only the words that
 * actually changed are rewritten, and markup around them is never touched. It
 * is also how one blob of corrected text becomes the individual spans the
 * inline layer underlines.
 *
 * Diffing is used rather than asking the model for structured JSON because it
 * works against any endpoint, including small local models that cannot reliably
 * emit valid JSON, and it cannot fail to parse.
 */

export interface Change {
  /** Offsets into the original text. */
  start: number;
  end: number;
  /** Text that replaces that span. Empty for a pure deletion. */
  replacement: string;
  /**
   * Set when `replacement` holds the capital ProofKey puts at the start of a
   * sentence: the replacement without it, for a piece that turns out to go on
   * from the one before. Null when the capital is all there was to it.
   */
  uncapitalised?: string | null;
}

interface Token {
  text: string;
  /**
   * What tokens are compared by: the text in NFC. A keyboard that composes
   * diacritics (NFD) and a model that answers in NFC spell "Tiếng" with
   * different code points, and comparing them raw flagged every such word as
   * an Accent fix that changed nothing anyone could see.
   */
  key: string;
  start: number;
  end: number;
}

/**
 * Above this, the quadratic table stops being worth it. Real edits are
 * sentence-sized; anything larger is a whole-document rewrite where a single
 * replacement is the honest answer anyway.
 */
const MAX_TOKENS = 1500;

/** Splits into words and whitespace runs, keeping exact source offsets. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\s+|\S+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    tokens.push({
      text: match[0],
      key: match[0].replace(/\u00a0/g, ' ').normalize('NFC'),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

const NON_PROSE_START = /^[@#/`$~<]/;
const NON_PROSE_BODY = /:\/\/|www\.|[_=\\/\d]|\p{L}\.\p{L}/u;

/**
 * Capitalises the first prose word of a trimmed sentence, or returns it
 * unchanged. Done locally so the measured live-check prompt can stay untouched.
 *
 * Skips leading punctuation, bullets and emoji to find the first word, leaves
 * single-word (unfinished) input alone, and backs off on anything that looks
 * like a handle, path, URL, identifier, number or camelCase brand name.
 */
export function capitaliseStart(sentence: string): string {
  const tokenPattern = /\S+/g;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(sentence)) !== null) {
    const token = match[0];
    if (NON_PROSE_START.test(token) || NON_PROSE_BODY.test(token)) return sentence;
    if (!/\p{L}/u.test(token)) continue;

    // First word is still being typed until whitespace separates another token.
    if (!/\s+\S/.test(sentence.slice(match.index + token.length))) return sentence;

    const parts = /^([^\p{L}]*)(\p{L})([\s\S]*)$/u.exec(token);
    if (!parts) return sentence;
    const [, lead = '', first = '', rest = ''] = parts;

    // Leading quotes or brackets are fine, but not non-prose sigils inside them (e.g. `"@ana"`).
    if (/[@#/`$~<]/.test(lead)) return sentence;
    if (!/^\p{Ll}$/u.test(first)) return sentence;
    if (/\p{Lu}/u.test(rest)) return sentence;

    // Georgian has upper case but starts no sentence with it, and a Turkish "i"
    // has another capital ("İ"), which only the language can tell.
    if (/\p{Script=Georgian}/u.test(first)) return sentence;
    if (first === 'i' && /[ığşİĞŞ]/.test(sentence)) return sentence;

    const upper = first.toUpperCase();
    if (upper === first) return sentence;

    const letterAt = match.index + lead.length;
    return sentence.slice(0, letterAt) + upper + sentence.slice(letterAt + first.length);
  }

  return sentence;
}

/**
 * Returns the minimal set of edits turning `before` into `after`, or `null`
 * when the inputs are too large to diff — callers should replace wholesale.
 */
export function diffWords(before: string, after: string): Change[] | null {
  if (before === after) return [];

  const allA = tokenize(before);
  const allB = tokenize(after);

  // Trim unchanged leading and trailing tokens before checking MAX_TOKENS or
  // building the quadratic LCS table: a one-word fix in a 2,000-token field
  // shrinks to a tiny middle slice instead of falling back to wholesale replace.
  let prefix = 0;
  const maxPrefix = Math.min(allA.length, allB.length);
  while (prefix < maxPrefix && allA[prefix]!.key === allB[prefix]!.key) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(allA.length - prefix, allB.length - prefix);
  while (
    suffix < maxSuffix &&
    allA[allA.length - 1 - suffix]!.key === allB[allB.length - 1 - suffix]!.key
  ) {
    suffix++;
  }

  const a = allA.slice(prefix, allA.length - suffix);
  const b = allB.slice(prefix, allB.length - suffix);
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return null;

  const n = a.length;
  const m = b.length;
  const tailOffset = allA.length - suffix < allA.length ? allA[allA.length - suffix]!.start : before.length;

  // Longest common subsequence over suffixes, so the backtrack runs forward
  // and produces changes already in document order.
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i]!.key === b[j]!.key
          ? lcs[(i + 1) * width + (j + 1)]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + (j + 1)]!);
    }
  }

  const changes: Change[] = [];
  let pending: Change | null = null;

  const beginChange = (index: number): Change => ({
    // An insertion with nothing to delete anchors at the next token's start.
    start: index < n ? a[index]!.start : tailOffset,
    end: index < n ? a[index]!.start : tailOffset,
    replacement: '',
  });

  const flush = () => {
    if (pending && (pending.start !== pending.end || pending.replacement !== '')) {
      changes.push(pending);
    }
    pending = null;
  };

  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.key === b[j]!.key) {
      flush();
      i++;
      j++;
      continue;
    }

    pending ??= beginChange(i);

    const deleteScore = i < n ? lcs[(i + 1) * width + j]! : -1;
    const insertScore = j < m ? lcs[i * width + (j + 1)]! : -1;

    if (i < n && deleteScore >= insertScore) {
      pending.end = a[i]!.end;
      i++;
    } else {
      pending.replacement += b[j]!.text;
      j++;
    }
  }
  flush();

  return mergeAdjacent(changes, before);
}

/**
 * Whether a change is one word rewritten as one recognisably similar word — a
 * typo, an accent, a capital, an inflection. The word survives the edit; only
 * its spelling changed.
 */
function isWordFix(change: Change, before: string): boolean {
  const original = before.slice(change.start, change.end).trim();
  const replacement = change.replacement.trim();
  if (!original || !replacement) return false;
  if (/\s/.test(original) || /\s/.test(replacement)) return false;

  const { category, severity } = classifyChange(change, before);
  return severity === 'spelling' || category === 'Word form';
}

/**
 * Joins changes separated by a single space. Rewriting "was there" as "went
 * there" reads as one correction and applies as one undo step, which is what a
 * user expects from a phrase-level fix.
 *
 * Two misspelled words in a row are not that. "mi extencion" offered as a
 * single "my extension" was reported from x.com, and it is wrong twice over:
 * you cannot take one typo and leave the other, and the merged span has no
 * single-word category left, so two spelling mistakes were labelled and
 * coloured as `Grammar`. Where both halves are the same word respelled, they
 * stay two corrections — because that is what they are.
 *
 * The test is deliberately about the halves rather than about their number. A
 * pair where one side becomes a *different* word is a restructure, and the
 * boundary between "one fix" and "two" there is genuinely the model's to draw,
 * so those still merge.
 */
function mergeAdjacent(changes: Change[], before: string): Change[] {
  const merged: Change[] = [];

  for (const change of changes) {
    const previous = merged[merged.length - 1];
    if (previous) {
      const between = before.slice(previous.end, change.start);
      const separate = isWordFix(previous, before) && isWordFix(change, before);
      if (between.length > 0 && between.trim() === '' && !between.includes('\n') && !separate) {
        previous.replacement += between + change.replacement;
        previous.end = change.end;
        continue;
      }
    }
    merged.push({ ...change });
  }

  return merged;
}

/** Crude category for a change, used to label and colour suggestions. */
export function classifyChange(change: Change, before: string): {
  category: string;
  severity: 'grammar' | 'spelling' | 'style';
} {
  const original = before.slice(change.start, change.end);
  const replacement = change.replacement;

  if (!original.trim()) return { category: 'Missing word', severity: 'grammar' };
  if (!replacement.trim()) return { category: 'Redundant', severity: 'style' };

  const strippedOriginal = stripDiacritics(original);
  const strippedReplacement = stripDiacritics(replacement);
  if (original !== replacement && strippedOriginal === strippedReplacement) {
    return { category: 'Accent', severity: 'spelling' };
  }

  const punctuationOnly = /^[\p{P}\p{S}\s]+$/u;
  if (punctuationOnly.test(original) && punctuationOnly.test(replacement)) {
    return { category: 'Punctuation', severity: 'grammar' };
  }

  const originalWords = original.trim().split(/\s+/).length;
  const replacementWords = replacement.trim().split(/\s+/).length;
  if (originalWords === 1 && replacementWords === 1) {
    const aParts = splitOuterPunctuation(original);
    const bParts = splitOuterPunctuation(replacement);
    const a = original.trim().toLowerCase();
    const b = replacement.trim().toLowerCase();

    if (a === b) return { category: 'Capitalisation', severity: 'spelling' };

    const coreA = aParts.core.toLowerCase();
    const coreB = bParts.core.toLowerCase();
    const samePunct = aParts.prefix === bParts.prefix && aParts.suffix === bParts.suffix;

    if (coreA && coreA === coreB && !samePunct) {
      return { category: 'Punctuation', severity: 'grammar' };
    }

    // One word extending the other is an inflection — "show"/"shows",
    // "walk"/"walked" — which is agreement or tense, not a typo. Checked on the
    // core word so trailing punctuation ("show."/"shows.") does not mask it.
    // A final letter typed twice — "wonderfull", "untill" — also extends the
    // word, but no inflection adds just a copy of the last letter, so that one
    // is a typo.
    if (coreA && coreB && samePunct && (coreA.startsWith(coreB) || coreB.startsWith(coreA))) {
      const [shorter, longer] = coreA.length < coreB.length ? [coreA, coreB] : [coreB, coreA];
      const doubledLast = longer.length === shorter.length + 1 && longer.at(-1) === shorter.at(-1);
      if (!doubledLast) return { category: 'Word form', severity: 'grammar' };
    }

    return editDistanceWithin(coreA || a, coreB || b, 2)
      ? { category: 'Spelling', severity: 'spelling' }
      : { category: 'Word choice', severity: 'style' };
  }

  return { category: 'Grammar', severity: 'grammar' };
}

/**
 * Whether a finding is safe to write without asking: the narrow band of
 * corrections where the word stays the same word.
 *
 * Narrower than severity `spelling` on purpose. `classifyChange` calls any
 * one-word change within two edits a typo, which is right for a label and
 * wrong for an edit nobody clicked: every two-letter word is within two of
 * every other, so "mi" → "my" and "in" → "on" are "spelling" too — and each is
 * the model choosing a different word, which is the user's call. So: accents
 * and capitals always; otherwise words of three letters or more, one edit
 * apart (two from seven letters up), with a swapped pair counted as one edit
 * so "teh" → "the" qualifies. A pinned variety's spelling lands here too —
 * "color" → "colour", "center" → "centre", "video" → "vídeo" — while
 * "program" → "programme" reads as a word form and its vocabulary
 * ("ordenador" / "computadora") as word choice, and both stay underlined.
 *
 * What it cannot see is two real words one letter apart — "house" → "horse".
 * Telling those apart needs a dictionary of every language the user writes,
 * which the content script does not carry; that case is the model's judgement,
 * written with an Undo beside it and never written twice.
 *
 * Nor is anything with a digit in it, a handle, an address, a path or an
 * identifier: there one character is another amount, person or place.
 */
export function autoFixable(
  original: string,
  replacement: string,
  category: string,
  englishVarietyPinned = false,
): boolean {
  if (category !== 'Accent' && category !== 'Capitalisation' && category !== 'Spelling') return false;

  const aParts = splitOuterPunctuation(original);
  const bParts = splitOuterPunctuation(replacement);
  const a = aParts.core;
  const b = bParts.core;
  if (!a || !b || /\s/.test(a) || /\s/.test(b)) return false;
  if (NOT_A_WORD.test(original) || NOT_A_WORD.test(replacement) || /\p{Ll}\p{Lu}/u.test(a)) return false;
  // In a script written without spaces the "word" is the whole run of text,
  // and Japanese dakuten/handakuten decompose as Unicode diacritics (turning
  // one word into another, e.g. かき → かぎ). Check before Accent/Capitalisation.
  if (UNSPACED_SCRIPT.test(a) || UNSPACED_SCRIPT.test(b)) return false;
  // Only the word may change; punctuation moving across or around it is not a typo.
  if (aParts.prefix !== bParts.prefix || aParts.suffix !== bParts.suffix) return false;

  if (category === 'Accent' || category === 'Capitalisation') return true;

  // Unpinned, the author's spelling system is kept, so a model converting it
  // is not fixing a typo — and writing that unasked rewrites correct text.
  if (!englishVarietyPinned && sameUnderSpellingSystem(a.toLowerCase(), b.toLowerCase())) return false;

  const shorter = Math.min(a.length, b.length);
  if (shorter < 3) return false;
  return swapDistance(a.toLowerCase(), b.toLowerCase()) <= (shorter >= 7 ? 2 : 1);
}

/**
 * Whether two words differ only the way British and American spelling do —
 * colour/color, analyse/analyze, centre/center, travelled/traveled,
 * defence/defense. Deliberately broad: a pair it catches by accident (four/for)
 * only stays an underline, which is the safe side to err on.
 */
function sameUnderSpellingSystem(a: string, b: string): boolean {
  if (a === b) return false;
  const american = (word: string): string =>
    word
      .replace(/our/g, 'or')
      .replace(/([iy])s(?=(e|ed|es|ing|ation|ations|er|ers)$)/, '$1z')
      .replace(/tred$/, 'tered')
      .replace(/tre(s)?$/, 'ter$1')
      .replace(/ogue(s)?$/, 'og$1')
      .replace(/ence(s)?$/, 'ense$1')
      .replace(/ll(?=(ed|ing|er|ers)$)/, 'l')
      .replace(/ae|oe/g, 'e');
  return american(a) === american(b);
}

const NOT_A_WORD = /[\p{N}@#/\\_=]|\p{L}\.\p{L}/u;

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Splits a token into outer punctuation and the core word between them. */
function splitOuterPunctuation(text: string): { prefix: string; core: string; suffix: string } {
  const trimmed = text.trim();
  const match = /^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u.exec(trimmed);
  if (!match) return { prefix: '', core: trimmed, suffix: '' };
  return { prefix: match[1] ?? '', core: match[2] ?? '', suffix: match[3] ?? '' };
}

/** Edit distance with an adjacent swap counted as one edit (optimal string alignment). */
function swapDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = value;
    }
  }
  return rows[a.length]![b.length]!;
}

function stripDiacritics(text: string): string {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

/** Bounded Levenshtein — only needs to answer "is this a typo or a different word". */
function editDistanceWithin(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) return false;

  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      current.push(value);
      best = Math.min(best, value);
    }
    if (best > limit) return false;
    previous = current;
  }

  return previous[b.length]! <= limit;
}

/** A word without the punctuation around it, so "npm," in a text is the "npm" in the dictionary. */
export function bareWord(text: string): string {
  return text.trim().replace(/^[\s"'“”‘’«»„([{¿¡*]+|[\s"'“”‘’«»)\]}.,;:!?…*]+$/gu, '');
}

/**
 * Where `text` holds one of the user's "Never change these" terms, as written
 * there and as a whole word. The model is told about them too, but the capital
 * at the start of a sentence is put in without asking it.
 */
export function protectedSpans(text: string, terms: readonly string[]): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  const inWord = (char: string | undefined): boolean => !!char && /[\p{L}\p{N}_]/u.test(char);
  for (const raw of terms) {
    const term = raw.trim();
    if (!term) continue;
    for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + term.length)) {
      const end = at + term.length;
      if (inWord(term[0]) && inWord(text[at - 1])) continue;
      if (inWord(term.at(-1)) && inWord(text[end])) continue;
      spans.push({ start: at, end });
    }
  }
  return spans;
}
