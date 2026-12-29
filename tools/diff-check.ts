/**
 * Sanity check for the word diff, runnable without a browser:
 *
 *     node --experimental-strip-types tools/diff-check.ts
 *
 * The invariant that matters: applying the changes to the original must
 * reproduce the rewrite exactly. If that holds, applying them to the DOM
 * produces the right text too.
 */

import { autoFixable, bareWord, capitaliseStart, protectedSpans, classifyChange, diffWords, type Change } from '../src/core/diff.ts';

function apply(before: string, changes: Change[]): string {
  let out = before;
  for (const change of [...changes].reverse()) {
    out = out.slice(0, change.start) + change.replacement + out.slice(change.end);
  }
  return out;
}

const cases: [string, string][] = [
  // The playground's contenteditable case — the one that ate the bold tag.
  [
    'Our quarterly report show that revenue have increased by 12%, wich is better then we expected.',
    'Our quarterly report shows that revenue has increased by 12%, which is better than we expected.',
  ],
  [
    'i has been working on this projet since last week and their is still alot of things to do.',
    'I have been working on this project since last week and there are still a lot of things to do.',
  ],
  ['Espero que puedes venir mañana', 'Espero que puedas venir mañana'],
  ['unchanged text', 'unchanged text'],
  ['delete these extra words here', 'delete words here'],
  ['insert', 'please insert something'],
  ['', 'from nothing'],
  ['everything goes', ''],
  ['tildes: cancion, tambien', 'tildes: canción, también'],
  ['Hello  world', 'Hello world'],
];

let failures = 0;

for (const [before, after] of cases) {
  const changes = diffWords(before, after);
  if (changes === null) {
    console.log(`SKIP (too large): ${before.slice(0, 40)}`);
    continue;
  }

  const rebuilt = apply(before, changes);
  const ok = rebuilt === after;
  if (!ok) failures++;

  const touched = changes.reduce((sum, c) => sum + (c.end - c.start), 0);
  const ratio = before.length ? Math.round((touched / before.length) * 100) : 0;

  console.log(`${ok ? 'PASS' : 'FAIL'}  ${changes.length} change(s), ${ratio}% of text touched`);
  if (!ok) {
    console.log(`  expected: ${JSON.stringify(after)}`);
    console.log(`  got:      ${JSON.stringify(rebuilt)}`);
  }
  for (const change of changes) {
    const { category } = classifyChange(change, before);
    console.log(
      `    [${category}] ${JSON.stringify(before.slice(change.start, change.end))}` +
        ` -> ${JSON.stringify(change.replacement)}`,
    );
  }
}

console.log(failures === 0 ? '\nAll cases reproduce the rewrite exactly.' : `\n${failures} FAILED`);

/**
 * How the edits are cut up, which the round-trip above cannot see: "mi
 * extencion" offered as one correction and as two both reproduce the rewrite
 * exactly. The cut is what the user actually acts on — it decides what can be
 * accepted on its own, and it decides the label, because a span of more than
 * one word has no single-word category left to be given.
 */
const grouping: [string, string, [string, string, string][]][] = [
  // Reported from x.com: two typos in a row were one suggestion labelled
  // Grammar, so neither could be taken without the other.
  [
    'this is a test, and ai want to see if mi extencion is working correctly.',
    'this is a test, and I want to see if my extension is working correctly.',
    [
      ['ai', 'I', 'Spelling'],
      ['mi', 'my', 'Spelling'],
      ['extencion', 'extension', 'Spelling'],
    ],
  ],
  [
    'tildes: cancion, tambien',
    'tildes: canción, también',
    [
      ['cancion,', 'canción,', 'Accent'],
      ['tambien', 'también', 'Accent'],
    ],
  ],
  // A restructure stays one correction. Where a word becomes a *different*
  // word, the boundary between "one fix" and "two" is the model's to draw.
  [
    'i was there when he went',
    'I went there when he was',
    [
      ['i was', 'I went', 'Grammar'],
      ['went', 'was', 'Word choice'],
    ],
  ],
  [
    'their is alot of things',
    'there are a lot of things',
    [['their is alot', 'there are a lot', 'Grammar']],
  ],
];

let groupFailures = 0;
console.log('\nGrouping:');

for (const [before, after, expected] of grouping) {
  const actual = (diffWords(before, after) ?? []).map((change): [string, string, string] => [
    before.slice(change.start, change.end),
    change.replacement,
    classifyChange(change, before).category,
  ]);

  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) groupFailures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(before.slice(0, 46))}`);
  if (!ok) {
    console.log(`    expected: ${JSON.stringify(expected)}`);
    console.log(`    got:      ${JSON.stringify(actual)}`);
  }
}

/**
 * Which findings automatic correction may write without a click. The `false`
 * rows are the point: each is a change `classifyChange` labels Spelling (or a
 * variety difference the model would offer) that swaps one real word for
 * another, so writing it unasked would change what the user said.
 */
const autoCases: [string, string, boolean, boolean?][] = [
  ['corectly', 'correctly', true],
  ['meating', 'meeting', true],
  ['teh', 'the', true],
  ['thursday', 'Thursday', true],
  ['vendia', 'vendía', true],
  ['cancion,', 'canción,', true],
  ['recieved', 'received', true],
  ['accomodation', 'accommodation', true],
  // A final letter typed twice is a typo, not an inflection (UAT 2026-12-02:
  // «wonderfull» was labelled Word form and left underlined by auto-correct).
  ['wonderfull', 'wonderful', true],
  ['untill', 'until', true],
  ['carefull,', 'careful,', true],
  // A pinned variety's spelling (the fourth column: an English variety is pinned).
  ['color', 'colour', true, true],
  ['center', 'centre', true, true],
  ['organize', 'organise', true, true],
  ['analyze', 'analyse', true, true],
  ['video', 'vídeo', true],
  // With no variety pinned, the author's spelling system is theirs: a model
  // converting it is not fixing a typo. Qwen3.5-4B wrote analyze -> analyse
  // into a correct American sentence in 2 of 5 runs of tools/auto-eval.ts.
  ['analyze', 'analyse', false],
  ['colour', 'color', false],
  ['center', 'centre', false],
  ['organise', 'organize', false],
  ['traveled', 'travelled', false],
  ['catalog', 'catalogue', false],
  ['defense', 'defence', false],
  // Different words, however close.
  ['mi', 'my', false],
  ['in', 'on', false],
  ['ai', 'I', false],
  ['program', 'programme', false],
  ['ordenador', 'computadora', false],
  ['alot', 'a lot', false],
  ['their is', 'there is', false],
  ['show', 'shows', false],
  ['walk', 'walked', false],
  ['stop', 'stopped', false],
  ['see', 'seen', false],
  // Two-letter shorter words stay the user's call even when doubled: of/off, to/too.
  ['of', 'off', false],
  ['to', 'too', false],
  // Inflection or variety word sitting before punctuation must stay underlined, not auto-fix.
  ['show.', 'shows.', false],
  ['program.', 'programme.', false],
  // British/American centred/centered pair.
  ['centred', 'centered', false],
  ['centred', 'centered', true, true],
  // The word is the same but the punctuation moved: not a typo.
  ['done.', 'done,', false],
  ['(teh)', 'the()', false],
  // Scripts written without spaces: the "word" is the whole run of text, so
  // the edit-distance bound would let a clause be rewritten. Underlined only.
  ['日本語を勉強します', '日本誤を勉強します', false],
  // Japanese dakuten (NFD diacritic) turns one word into another ("persimmon" -> "key").
  ['かき', 'かぎ', false],
  ['我今天很高心', '我今天很高兴', false],
  ['ฉันชอบกินข้าวผด', 'ฉันชอบกินข้าวผัด', false],
  // Korean is written with spaces, so its words are words.
  ['학교에 감니다', '학교에 갑니다', true],
];

let autoFailures = 0;
console.log('\nAutomatic correction:');
for (const [before, after, expected, englishPinned = false] of autoCases) {
  const change = (diffWords(before, after) ?? [])[0];
  const category = change ? classifyChange(change, before).category : '';
  const actual = !!change && autoFixable(before.slice(change.start, change.end), change.replacement, category, englishPinned);
  const ok = actual === expected;
  if (!ok) autoFailures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(before)} -> ${JSON.stringify(after)} [${category}] ${actual ? 'fixed' : 'underlined'}`);
}

const total = failures + groupFailures + autoFailures;
// Large document with a single-word fix must still diff via prefix/suffix trimming.
const longWords = Array.from({ length: 1000 }, (_, i) => `word${i}`);
const longBefore = longWords.join(' ');
longWords[500] = 'fixed500';
const longAfter = longWords.join(' ');
const longChanges = diffWords(longBefore, longAfter);
const longOk = longChanges !== null && longChanges.length === 1 && apply(longBefore, longChanges) === longAfter;
console.log(`\nLarge document prefix/suffix trim:\n  ${longOk ? 'PASS' : 'FAIL'}  2000-token single-word edit`);

// Punctuation-only change on a word should classify as Punctuation, not Spelling.
const punctChange = (diffWords('done.', 'done,') ?? [])[0]!;
const punctCat = classifyChange(punctChange, 'done.').category;
const punctOk = punctCat === 'Punctuation';
console.log(`  ${punctOk ? 'PASS' : 'FAIL'}  "done." -> "done," classifies as Punctuation (got ${punctCat})`);

const capCases: [string, string][] = [
  ['hello world', 'Hello world'],
  ['hello', 'hello'],
  ['¿cómo estás?', '¿Cómo estás?'],
  ['¡hola mundo!', '¡Hola mundo!'],
  ['- buy milk', '- Buy milk'],
  ['* buy milk', '* Buy milk'],
  ['- hello', '- hello'],
  ['"quoted start here"', '"Quoted start here"'],
  ['(parenthetical note)', '(Parenthetical note)'],
  ['😀 hello world', '😀 Hello world'],
  ['iPhone is great', 'iPhone is great'],
  ['eBay is fine', 'eBay is fine'],
  ['@ana see this', '@ana see this'],
  ['"@ana" said hi', '"@ana" said hi'],
  ['#tag here', '#tag here'],
  // Plain word `npm` is capitalised by design: there is no non-prose marker to
  // distinguish it from ordinary prose, unlike `npm.js` or a path.
  ['npm run build', 'Npm run build'],
  ['npm.js is here', 'npm.js is here'],
  ['https://x.com is down', 'https://x.com is down'],
  ['www.example.com is up', 'www.example.com is up'],
  ['e.g. this one', 'e.g. this one'],
  ['3 apples left', '3 apples left'],
  ['macOS update now', 'macOS update now'],
  ['/usr/bin is here', '/usr/bin is here'],
  ['`code` is here', '`code` is here'],
  ['$HOME is set', '$HOME is set'],
  ['~/docs is here', '~/docs is here'],
  ['<div> is a tag', '<div> is a tag'],
  ['foo_bar is set', 'foo_bar is set'],
  ['a=b is true', 'a=b is true'],
  ['c:\\path is windows', 'c:\\path is windows'],
  ['foo/bar is a path', 'foo/bar is a path'],
  ['日本語 です', '日本語 です'],
  ['Already capital', 'Already capital'],
  ['teh cat', 'Teh cat'],
  // Georgian has no capital at the start of a sentence; its upper case is for whole headings.
  ['როგორ ხარ დღეს?', 'როგორ ხარ დღეს?'],
  // The capital of a Turkish "i" is "İ", so a plain "I" would be a wrong letter.
  ['iyi akşamlar dilerim', 'iyi akşamlar dilerim'],
  ['is this fine?', 'Is this fine?'],
];

let capFailures = 0;
console.log('\nSentence-start capitalisation:');
for (const [input, expected] of capCases) {
  const actual = capitaliseStart(input);
  const ok = actual === expected;
  if (!ok) capFailures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(input)} -> ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
}

const capDiff = (diffWords('hello world', capitaliseStart('hello world')) ?? [])[0];
const capCat = capDiff ? classifyChange(capDiff, 'hello world').category : '';
const capAutoOk = !!capDiff && capCat === 'Capitalisation' && autoFixable('hello world'.slice(capDiff.start, capDiff.end), capDiff.replacement, capCat);
if (!capAutoOk) capFailures++;
console.log(`  ${capAutoOk ? 'PASS' : 'FAIL'}  "hello world" -> capitalised classifies as Capitalisation and is autoFixable (got ${capCat || 'no change'})`);

// Combined typo + sentence-start capitalisation (model fixes "teh" -> "the", local step -> "The").
const combinedDiff = (diffWords('teh cat', capitaliseStart('the cat')) ?? [])[0];
const combinedCat = combinedDiff ? classifyChange(combinedDiff, 'teh cat').category : '';
const combinedAutoOk =
  !!combinedDiff &&
  combinedDiff.replacement === 'The' &&
  combinedCat === 'Spelling' &&
  autoFixable('teh cat'.slice(combinedDiff.start, combinedDiff.end), combinedDiff.replacement, combinedCat);
if (!combinedAutoOk) capFailures++;
console.log(`  ${combinedAutoOk ? 'PASS' : 'FAIL'}  "teh cat" -> "The cat" classifies as Spelling and is autoFixable (got ${combinedCat || 'no change'}, repl=${JSON.stringify(combinedDiff?.replacement ?? '')})`);

// Unicode normalisation is not an edit. A field typed on a keyboard that
// composes diacritics (NFD, as macOS and some Vietnamese input methods give)
// came back from the model in NFC, and the diff flagged every such word as an
// Accent correction and wrote it automatically, with nothing changing on screen.
console.log('\nUnicode normalisation:');
const nfdBefore = 'Ti\u1ebfng Vi\u1ec7t is nice'.normalize('NFD');
const nfdChanges = diffWords(nfdBefore, nfdBefore.normalize('NFC'));
const nfdOk = nfdChanges !== null && nfdChanges.length === 0;
console.log(`  ${nfdOk ? 'PASS' : 'FAIL'}  NFD "Tiếng Việt" vs the same text in NFC yields no change (got ${JSON.stringify(nfdChanges)})`);
const realAccentBefore = 'Tieng Vi\u1ec7t is nice'.normalize('NFD');
const realAccentChanges = diffWords(realAccentBefore, 'Ti\u1ebfng Vi\u1ec7t is nice') ?? [];
const realAccentCat = realAccentChanges[0] ? classifyChange(realAccentChanges[0], realAccentBefore).category : '';
const realAccentOk =
  realAccentChanges.length === 1 &&
  realAccentBefore.slice(realAccentChanges[0]!.start, realAccentChanges[0]!.end) === 'Tieng' &&
  realAccentCat === 'Accent';
console.log(`  ${realAccentOk ? 'PASS' : 'FAIL'}  a real accent change beside NFD text is still one Accent change (got ${JSON.stringify(realAccentChanges)} ${realAccentCat})`);
const nbspChanges = diffWords('Le\u00a0chat est là.', 'Le chat est là.');
const nbspOk = nbspChanges !== null && nbspChanges.length === 0;
console.log(`  ${nbspOk ? 'PASS' : 'FAIL'}  NBSP "Le\\u00a0chat est là." vs plain space yields no change (got ${JSON.stringify(nbspChanges)})`);
const nbspEditBefore = 'Le\u00a0chat est la.';
const nbspEditChanges = diffWords(nbspEditBefore, 'Le chat est là.') ?? [];
const nbspEditOk =
  nbspEditChanges.length === 1 &&
  nbspEditBefore.slice(nbspEditChanges[0]!.start, nbspEditChanges[0]!.end) === 'la.' &&
  nbspEditChanges[0]!.start === 12 &&
  nbspEditChanges[0]!.end === 15 &&
  nbspEditChanges[0]!.replacement === 'là.';
console.log(`  ${nbspEditOk ? 'PASS' : 'FAIL'}  a real edit beside NBSP keeps exact source offsets (got ${JSON.stringify(nbspEditChanges)})`);

// The edges callers rely on: an empty list means nothing to apply, null means
// replace the field wholesale, and a label for spans the diff itself never cuts.
console.log('\nEdges of the diff and its labels:');
let edgeFailures = 0;
const edge = (name: string, ok: boolean, detail = '') => {
  if (!ok) edgeFailures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
};
const many = (prefix: string) => Array.from({ length: 1600 }, (_, i) => `${prefix}${i}`).join(' ');
edge('a changed middle longer than the token cap is null, for a wholesale replace', diffWords(many('a'), many('b')) === null);
const sameEnds = `start ${many('a')} end`;
const capped = diffWords(sameEnds, `start ${many('b')} end`);
edge('shared ends do not save a middle over the cap', capped === null, JSON.stringify(capped?.length));
const underCap = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
const underChanges = diffWords(underCap, underCap.replace(/w/g, 'v'));
edge('a fully changed text under the cap still diffs and reproduces the rewrite',
  underChanges !== null && apply(underCap, underChanges) === underCap.replace(/w/g, 'v'));
edge('identical texts give no changes', JSON.stringify(diffWords('Same text.', 'Same text.')) === '[]');
const label = (before: string, start: number, end: number, replacement: string) => classifyChange({ start, end, replacement }, before);
edge('a span of punctuation only is Punctuation', JSON.stringify(label('Wait!!', 4, 6, '!')) === '{"category":"Punctuation","severity":"grammar"}',
  JSON.stringify(label('Wait!!', 4, 6, '!')));
edge('an insertion is a Missing word', label('a b', 1, 1, ' big').category === 'Missing word');
edge('a deletion is Redundant, as style', JSON.stringify(label('a very b', 1, 6, '')) === '{"category":"Redundant","severity":"style"}');
edge('a word far from the original is Word choice, as style', JSON.stringify(label('the cat sat', 4, 7, 'automobile')) === '{"category":"Word choice","severity":"style"}',
  JSON.stringify(label('the cat sat', 4, 7, 'automobile')));
edge('a change across words is Grammar', label('he go home', 3, 10, 'goes to home').category === 'Grammar');
edge('a two-letter word is never corrected automatically', !autoFixable('si', 'is', 'Spelling'));
// One wrong digit or letter here is another number, person or address.
for (const [from, to, category] of [
  ['1500', '1300', 'Spelling'], ['612345678', '612345677', 'Spelling'], ['@jhon', '@john', 'Spelling'], ['#proyecto', '#Proyecto', 'Capitalisation'],
  ['jhon@corp.com', 'john@corp.com', 'Spelling'], ['https://exmaple.com/a', 'https://example.com/a', 'Spelling'],
  ['exmaple.com', 'example.com', 'Spelling'], ['user_nmae', 'user_name', 'Spelling'], ['getUserID', 'getUserId', 'Capitalisation'],
] as const) {
  edge(`${from} -> ${to} is never written unasked`, !autoFixable(from, to, category));
}
edge('while a brand still gets its capitals', autoFixable('iphone', 'iPhone', 'Capitalisation'));
edge('and a typo at the end of a sentence its fix', autoFixable('meating.', 'meeting.', 'Spelling'));

edge('a word is the same word with a comma after it', bareWord(' npm, ') === 'npm' && bareWord('(Jhon).') === 'Jhon' && bareWord('C++') === 'C++');
const spans = (text: string, ...terms: string[]) => protectedSpans(text, terms).map((s) => text.slice(s.start, s.end)).join('|');
edge('a term never to change is found as a word', spans('kubectl apply, then kubectl.', 'kubectl') === 'kubectl|kubectl');
edge('one of several words too', spans('the Acme Way of work', 'Acme Way') === 'Acme Way');
edge('not inside another word', spans('kubectls', 'kubectl') === '');
edge('nor written another way: "github" may still become "GitHub"', spans('on github', 'GitHub') === '');
edge('and one ending in a sign is found', spans('I write C++ daily', 'C++') === 'C++');

edge('nor a word whose punctuation moves', !autoFixable('teh,', 'the.', 'Spelling'));
edge('nor a change labelled anything but Accent, Capitalisation or Spelling', !autoFixable('go', 'goes', 'Word form'));

const finalTotal = total + (longOk ? 0 : 1) + (punctOk ? 0 : 1) + capFailures + (nfdOk ? 0 : 1) + (realAccentOk ? 0 : 1) + (nbspOk ? 0 : 1) + (nbspEditOk ? 0 : 1) + edgeFailures;
console.log(finalTotal === 0 ? '\nDiff checks passed.' : `\n${finalTotal} FAILED`);
process.exit(finalTotal === 0 ? 0 : 1);
