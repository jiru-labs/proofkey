import { autoFixable, bareWord, capitaliseStart, classifyChange, diffWords, protectedSpans, type Change } from '../core/diff';
import { askWorker, type CheckResult, type ContentState } from '../core/messages';
import { continuesSentence, isSentenceComplete, segment, sentenceAt, sentenceKey, type Sentence } from '../core/sentences';
import type { Suggestion } from '../core/types';
import { createCard, type CardNav, type SuggestionCard } from './card';
import { createHighlighter, type FieldRef, type Highlighter, type TextSpan } from './highlight';
import { offerNews } from './news';
import { noteApplied } from './review';
import { toast } from './toast';
import { applyToTarget, deepActiveElement, flatten, isSensitive, offsetOfPoint, outermostEditableHost, rangeFor, type FlatText } from './target';

/**
 * The as-you-type layer.
 *
 * Cost is the whole design constraint: every check spends the user's own key,
 * so three rules keep requests rare. Checks fire only after typing stops; only
 * sentences whose text changed since the last check are sent; and the sentence
 * the caret sits in is held back, because a half-typed sentence produces
 * confident nonsense and pays for the privilege.
 *
 * Held back, not dropped. Taken literally, that third rule meant a message of
 * one unterminated sentence — a tweet, a chat line, most of what this extension
 * is typed into — was never checked at all, and the badge reported the silence
 * as a clean result. The settle pass below is the correction: once typing has
 * stopped for longer than the ordinary debounce, the sentence is no longer
 * half-typed in any sense that matters, and it is sent — wherever in it the
 * caret happens to be sitting.
 *
 * Results are cached by sentence content, so going back to fix paragraph four
 * never re-sends paragraphs one through three.
 */

// `<input type="email">` rejects `setSelectionRange` per HTML spec and should
// not be live-proofread anyway.
const TEXTUAL_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', '']);
const MIN_SENTENCE_LENGTH = 4;
const MAX_CACHE_ENTRIES = 500;

/** Events that mean a person is editing the field, as opposed to ProofKey writing to it. */
const USER_EDIT_EVENTS = ['keydown', 'paste', 'compositionstart', 'drop'] as const;

/** Upper bound on fixes written in one pause. */
const MAX_AUTO_FIXES = 24;

/** How long the notice carrying Undo stays up, at least. */
const UNDO_NOTICE_MS = 8000;

/**
 * How many times, per burst of typing, automatic correction may start another
 * pass by itself. A pass that rewrites text can change where sentences begin
 * and end, leaving some uncached; this lets them be checked without a
 * keystroke, and the cap keeps a model that keeps "fixing" from looping.
 */
const MAX_AUTO_FOLLOW_UPS = 3;

/** Short delay before a boundary-shift follow-up pass when the user is already paused. */
const AUTO_FOLLOW_UP_MS = 250;

const UNREACHED = 'Could not reach ';

/** How often, at most, typing tells the worker to keep the model ready. */
const WARM_EVERY_MS = 60_000;

interface Session {
  field: FieldRef;
  highlighter: Highlighter;
  /** Sentence content hash -> the edits found in it. Empty array means clean. */
  cache: Map<string, Change[]>;
  suggestions: Suggestion[];
  dismissed: Set<string>;
  timer: number;
  /** Separate from `timer`: the longer wait before the caret's sentence is sent. */
  settleTimer: number;
  inFlight: boolean;
  dirtyWhileChecking: boolean;
  /** A check came due while the tab was in the background; it runs when the tab is shown again. */
  dueWhileHidden: boolean;
  /** When the worker was last asked to keep the model ready, so typing does not ask on every key. */
  warmedAt: number;
  /** Watches rich-text fields for edits that emit no `input` event. */
  observer: MutationObserver | null;
  /** Last text seen, so a re-render that changes nothing cannot re-arm the debounce. */
  lastText: string;
  /** When the user last typed, pasted or composed in the field. Our own writes do not count. */
  lastUserAt: number;
  /** When the current quiet period began (last user edit or attach), for accurate settle waits. */
  quietSince: number;
  /** True while automatic correction (or its Undo) is writing, so its own `input` events are not read as typing. */
  autoRunning: boolean;
  /** True while a shortcut or menu action is running on this field, suspending live checks and auto-correct. */
  externalRunning: boolean;
  /** Follow-up passes automatic correction has started since the user last typed. */
  autoFollowUps: number;
  /** True during an active IME/dead-key composition; checking and auto-correct stand down. */
  composing: boolean;
  /** Last badge state, so scroll/resize can reposition it without recomputing suggestions. */
  badgeKind: 'checking' | 'clean' | 'issues' | 'error' | 'waiting' | null;
  badgeTitle: string;
  /**
   * Sentence texts automatic correction has already written into, by content
   * hash. A sentence that comes back to one of these — Undo, Ctrl+Z, a paste —
   * is the user saying they meant it, so its findings stay underlines.
   */
  autoTouched: Set<string>;
  /**
   * Fixes the user took back, as `original\u0000replacement`. Seen in a
   * sentence restored to one of `autoTouched`, and kept by the pair rather than
   * the sentence: the next keystroke in that sentence gives it a new hash, and
   * without this the fix it just undid would be written straight back.
   */
  rejected: Set<string>;
}

/**
 * What outlives the focus. A session ends when the user clicks into another
 * field, and with it went the checks already paid for, the suggestions they
 * dismissed and the fixes they took back, which automatic correction then
 * wrote again on their return.
 */
interface FieldMemory extends Pick<Session, 'cache' | 'dismissed' | 'rejected'> {
  /** What the cached checks were made under; see `checkRules`. */
  rules: string;
}

export interface ExternalEditOutcome {
  applied: boolean;
  actionId: string;
  start: number;
  end: number;
  original: string;
  replacement: string;
}

export interface LiveController {
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  setAutoCorrect(enabled: boolean, englishVarietyPinned: boolean): void;
  updateState(next: ContentState): void;
  beginExternalEdit(node: Element): void;
  endExternalEdit(node: Element, outcome?: ExternalEditOutcome): void;
  destroy(): void;
}

/** Splits a per-occurrence suggestion id (`key#index@start`) into its parts. */
function parseSuggestionId(id: string): { key: string; index: number; dismissId: string } {
  const at = id.lastIndexOf('@');
  const base = at >= 0 ? id.slice(0, at) : id;
  const hash = base.lastIndexOf('#');
  return {
    key: hash >= 0 ? base.slice(0, hash) : base,
    index: hash >= 0 ? Number(base.slice(hash + 1)) : -1,
    dismissId: base,
  };
}

function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function capSet<T>(set: Set<T>, max: number): void {
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

const suggestionContext = new WeakMap<Suggestion, { before: string; after: string }>();
const undoContext = new WeakMap<Suggestion, { before: string; after: string }>();

export function createLive(shadow: ShadowRoot, initialState: ContentState): LiveController {
  let state = { ...initialState };
  let enabled = state.liveEnabled;
  let autoCorrectOn = state.autoCorrect === true;
  let capitaliseOn = state.capitaliseSentences !== false;
  let englishPinned = state.englishVarietyPinned === true;
  let session: Session | null = null;
  const memories = new WeakMap<Element, FieldMemory>();
  const allowedWords = (words: string[]) => new Set(words.map((word) => bareWord(word).toLowerCase()).filter(Boolean));
  let dictionary = allowedWords(state.dictionary);
  let repositionFrame = 0;

  const badge = document.createElement('button');
  badge.className = 'pk-badge';
  badge.type = 'button';
  badge.hidden = true;
  shadow.append(badge);

  // Says what F8 opened. The focus stays in the text, so a screen reader would
  // otherwise not know that a card came up.
  const said = document.createElement('div');
  said.className = 'pk-said';
  said.setAttribute('role', 'status');
  shadow.append(said);

  const card: SuggestionCard = createCard(shadow, {
    apply: (suggestion) => void applySuggestion(suggestion),
    dismiss: (suggestion) => {
      if (session) {
        session.dismissed.add(parseSuggestionId(suggestion.id).dismissId);
        capSet(session.dismissed, MAX_CACHE_ENTRIES);
      }
      rebuild();
    },
    addToDictionary: (suggestion) => {
      const word = bareWord(suggestion.original) || suggestion.original.trim();
      dictionary.add(word.toLowerCase());
      void askWorker({ type: 'proofkey:add-word', word });
      rebuild();
    },
    applyAll: () => void applyAllSuggestions(),
  });

  // ------------------------------------------------------------ field wiring

  function eligible(node: EventTarget | null): FieldRef | null {
    if (!(node instanceof Element)) return null;
    if (node instanceof HTMLTextAreaElement && !node.readOnly && !node.disabled) {
      return isSensitive(node) ? null : { kind: 'input', node };
    }
    if (
      node instanceof HTMLInputElement &&
      !node.readOnly &&
      !node.disabled &&
      TEXTUAL_INPUT_TYPES.has(node.type.toLowerCase()) &&
      node.type.toLowerCase() !== 'password'
    ) {
      return isSensitive(node) ? null : { kind: 'input', node };
    }
    if (node instanceof HTMLElement && node.isContentEditable) {
      const host = outermostEditableHost(node);
      return host && !isSensitive(host) ? { kind: 'contenteditable', node: host } : null;
    }
    return null;
  }

  function readField(field: FieldRef): { text: string; flat?: FlatText } {
    if (field.kind === 'input') return { text: field.node.value };
    const flat = flatten(field.node);
    return { text: flat.text, flat };
  }

  const syncFloating = () => {
    repositionFrame = 0;
    if (!session) return;
    if (!session.field.node.isConnected) {
      detach();
      return;
    }
    if (session.badgeKind) setBadge(session.badgeKind, session.badgeTitle);
    const openId = card.currentId();
    if (openId) {
      const rect = session.highlighter.rectFor(openId);
      if (rect) card.move(rect);
      else card.hide();
    }
  };

  const onViewportChange = () => {
    if (!session || repositionFrame !== 0) return;
    repositionFrame = requestAnimationFrame(syncFloating);
  };

  const onCompositionStart = () => {
    if (!session) return;
    session.composing = true;
    session.lastUserAt = performance.now();
    session.quietSince = session.lastUserAt;
    session.autoFollowUps = 0;
    session.highlighter.clearFlash();
    clearTimeout(session.timer);
    clearTimeout(session.settleTimer);
  };

  const onCompositionEnd = () => {
    if (!session) return;
    session.composing = false;
    session.lastUserAt = performance.now();
    session.quietSince = session.lastUserAt;
    session.autoFollowUps = 0;
    session.lastText = fieldText(session.field);
    if (session.inFlight) session.dirtyWhileChecking = true;
    schedule();
  };

  /** Changes when a cached check no longer stands for what a new one would say. */
  function checkRules(): string {
    return `${state.checkSignature ?? ''}\u0000${capitaliseOn}`;
  }

  function remember(node: Element): FieldMemory {
    const rules = checkRules();
    let memory = memories.get(node);
    if (!memory) {
      memory = { cache: new Map(), dismissed: new Set(), rejected: new Set(), rules };
      memories.set(node, memory);
    } else if (memory.rules !== rules) {
      memory.cache.clear();
      // By their place among the cached changes: over another model's, they
      // would hide suggestions nobody has seen.
      memory.dismissed.clear();
      memory.rules = rules;
    }
    return memory;
  }

  function attach(field: FieldRef): void {
    detach();
    const now = performance.now();
    const { cache, dismissed, rejected } = remember(field.node);
    const active: Session = {
      field,
      highlighter: createHighlighter(field, shadow),
      cache,
      suggestions: [],
      dismissed,
      timer: 0,
      settleTimer: 0,
      inFlight: false,
      dirtyWhileChecking: false,
      dueWhileHidden: false,
      warmedAt: now,
      observer: null,
      lastText: fieldText(field),
      lastUserAt: 0,
      quietSince: now,
      autoRunning: false,
      externalRunning: false,
      autoFollowUps: 0,
      composing: false,
      badgeKind: null,
      badgeTitle: '',
      autoTouched: new Set(),
      rejected,
    };
    session = active;
    field.node.addEventListener('input', onInput);
    field.node.addEventListener('compositionstart', onCompositionStart, true);
    field.node.addEventListener('compositionend', onCompositionEnd, true);
    for (const type of USER_EDIT_EVENTS) field.node.addEventListener(type, onUserEdit, true);
    window.addEventListener('scroll', onViewportChange, { passive: true, capture: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
    void askWorker({ type: 'proofkey:warm' }).catch(() => undefined);
    offerNews(shadow);

    // `input` is not enough on its own. A framework editor that handles a
    // command itself calls preventDefault and reconciles the DOM in its own
    // code, and a programmatic DOM change emits no `input` event at all.
    // Measured on the real Lexical editor (WhatsApp, X): typing fires one
    // `input` per keystroke, but select-all-and-paste fires none, and undo
    // fires none. Both still mutate the DOM. Listening only for `input` meant
    // the whole message could be replaced under a green tick and nothing would
    // look again — the badge was not wrong so much as answering an older
    // question.
    //
    // Text-compared rather than mutation-counted, because composers mutate
    // themselves constantly — placeholders, carets, decorations — and a bare
    // re-schedule per mutation would hold the debounce open forever and never
    // check anything.
    if (field.kind === 'contenteditable') {
      const observer = new MutationObserver(() => {
        if (session !== active || active.autoRunning || active.externalRunning || active.composing) return;
        if (!active.field.node.isConnected) {
          detach();
          return;
        }
        const { text, flat } = readField(active.field);
        if (text === active.lastText) return;
        active.highlighter.clearFlash();
        active.lastText = text;
        active.lastUserAt = performance.now();
        active.quietSince = active.lastUserAt;
        active.autoFollowUps = 0;
        if (active.inFlight) active.dirtyWhileChecking = true;
        noteTakenBack(active, text, caretOffset(active.field, flat));
        schedule();
      });
      observer.observe(field.node, { childList: true, characterData: true, subtree: true });
      active.observer = observer;
    }

    schedule();
  }

  function detach(): void {
    if (!session) return;
    clearTimeout(session.timer);
    clearTimeout(session.settleTimer);
    if (repositionFrame) {
      cancelAnimationFrame(repositionFrame);
      repositionFrame = 0;
    }
    session.observer?.disconnect();
    session.field.node.removeEventListener('input', onInput);
    session.field.node.removeEventListener('compositionstart', onCompositionStart, true);
    session.field.node.removeEventListener('compositionend', onCompositionEnd, true);
    for (const type of USER_EDIT_EVENTS) session.field.node.removeEventListener(type, onUserEdit, true);
    window.removeEventListener('scroll', onViewportChange, { capture: true });
    window.removeEventListener('resize', onViewportChange);
    session.highlighter.destroy();
    session = null;
    card.hide();
    badge.hidden = true;
  }

  const onFocusIn = (event: FocusEvent) => {
    if (!enabled) return;
    const rawTarget = event.composedPath()[0] ?? event.target;
    const field = eligible(rawTarget);
    // Focus moving into our own card must not tear the session down.
    if (!field) return;
    if (session && field.node === session.field.node) return;
    attach(field);
  };

  const onUserEdit = () => {
    if (!session || session.externalRunning) return;
    session.lastUserAt = performance.now();
    session.quietSince = session.lastUserAt;
    session.autoFollowUps = 0;
  };

  const onInput = (event: Event) => {
    if (!session) return;
    if ((event as InputEvent).isComposing || session.composing) return;
    // ProofKey's own writes (auto-correct, its Undo, or a shortcut rewrite)
    // emit `input` too. Keep the observer baseline current, but never treat
    // them as user typing — otherwise each fix sets `dirtyWhileChecking` and
    // schedules a pointless follow-up check pass right after it landed.
    if (session.autoRunning || session.externalRunning) {
      session.lastText = fieldText(session.field);
      return;
    }
    session.highlighter.clearFlash();
    const now = performance.now();
    session.lastUserAt = now;
    session.quietSince = now;
    session.autoFollowUps = 0;
    // Keeps the observer's baseline current, so an edit that fires `input` is
    // not then re-reported as a mutation the observer has never seen.
    const { text, flat } = readField(session.field);
    session.lastText = text;
    noteTakenBack(session, text, caretOffset(session.field, flat));
    if (session.inFlight) session.dirtyWhileChecking = true;
    // Typing keeps the in-browser model loaded: it is unloaded after a quiet
    // spell, and loading it again stalls the page while it happens.
    if (now - session.warmedAt > WARM_EVERY_MS) {
      session.warmedAt = now;
      void askWorker({ type: 'proofkey:warm' }).catch(() => undefined);
    }
    schedule();
  };

  function schedule(delayMs = state.debounceMs): void {
    if (!session || session.composing || session.externalRunning) return;
    clearTimeout(session.timer);
    // Any keystroke also cancels a pending settle: the sentence just changed,
    // so the pause it was waiting for did not happen.
    clearTimeout(session.settleTimer);
    session.timer = window.setTimeout(() => void check(false), delayMs);
  }

  /**
   * Arms the settle pass, but only when there is something for it to do: a
   * long-enough sentence under the caret that nobody has checked yet.
   *
   * The gate is the pause, not where the caret happens to be. It used to also
   * require the caret at the end of everything written, on the reasoning that
   * anyone who had clicked back into the middle was mid-edit and should be left
   * alone. That reading has no exit: a one-sentence message is the caret's
   * sentence, the ordinary check skips it by design, and the settle pass refused
   * it too — so clicking into the middle of a tweet, or pasting one and clicking
   * anywhere in it, meant nothing was ever sent, and the badge sat grey saying
   * "not checked yet" until the caret happened to end up at the end again.
   *
   * Nothing is lost by dropping it. Any keystroke cancels a pending settle, so
   * the timer already means "typing has stopped" — which is the thing that was
   * actually being asked about, and it is true of a paused mid-text edit too.
   *
   * Self-terminating by construction. The settle pass caches that sentence, and
   * only the ordinary check arms a settle — so a settle never arms another, and
   * a failed one is retried by the next keystroke rather than by a loop.
   */
  function maybeScheduleSettle(precomputed?: { text: string; flat?: FlatText }): void {
    if (!session || session.composing || session.externalRunning) return;
    const active = session;
    if (!active.field.node.isConnected) {
      detach();
      return;
    }

    const { text, flat } = precomputed ?? readField(active.field);
    const caret = caretOffset(active.field, flat);

    const sentences = segment(text);
    const sentence = sentences[sentenceAt(sentences, caret)];
    if (!sentence) return;
    if (sentence.text.trim().length < MIN_SENTENCE_LENGTH) return;
    if (active.cache.has(sentenceKey(sentence.text))) return;

    // Subtract quiet time already elapsed (e.g. while an earlier sentence was
    // in flight) so a slow reply does not tack another full settle window on top.
    const quietTarget = state.debounceMs + state.settleMs;
    const elapsed = active.quietSince > 0 ? performance.now() - active.quietSince : state.debounceMs;
    const delay = state.settleMs === 0 ? 0 : Math.max(0, Math.round(quietTarget - elapsed));
    clearTimeout(active.settleTimer);
    active.settleTimer = window.setTimeout(() => void check(true), delay);
  }

  // ------------------------------------------------------------- the check

  function fieldText(field: FieldRef): string {
    return field.kind === 'input' ? field.node.value : flatten(field.node).text;
  }

  function caretOffset(field: FieldRef, precomputedFlat?: FlatText): number {
    if (field.kind === 'input') return field.node.selectionStart ?? -1;
    const selection = window.getSelection();
    if (!selection?.focusNode) return -1;
    if (!field.node.contains(selection.focusNode)) return -1;
    // `end`: a caret on a blank line the field does not count (Slate's
    // zero-width sentinel) sits after the text above it, not in the next
    // paragraph, which would then be held back as if it were being typed.
    return offsetOfPoint(precomputedFlat ?? flatten(field.node), selection.focusNode, selection.focusOffset, 'end') ?? -1;
  }

  async function check(includeCaret: boolean): Promise<void> {
    if (!session || session.composing || session.externalRunning) return;
    const active = session;
    // Not dropped: a check asked for while one is out (new settings, the end of
    // a shortcut's edit) follows it. Dropped, that text waited for a keystroke.
    if (active.inFlight) {
      active.dirtyWhileChecking = true;
      return;
    }
    if (!active.field.node.isConnected || isSensitive(active.field.node)) {
      detach();
      return;
    }
    // Nobody is looking, so nothing is sent, but the check is still owed: type,
    // switch tabs inside the pause and come back, and the new sentence sat
    // under the previous check's tick until the next keystroke.
    if (document.hidden) {
      active.dueWhileHidden = true;
      return;
    }
    active.dueWhileHidden = false;
    const startedAt = performance.now();
    const signature = state.checkSignature;

    const snapshot = readField(active.field);
    const { text, flat } = snapshot;
    if (text.trim().length < state.minChars) {
      active.suggestions = [];
      active.highlighter.clear();
      active.badgeKind = null;
      badge.hidden = true;
      return;
    }

    const sentences = segment(text);
    const caret = caretOffset(active.field, flat);
    const caretIdx = sentenceAt(sentences, caret);
    const caretSentence = caretIdx >= 0 ? sentences[caretIdx] : undefined;
    // A sentence closed with terminal punctuation (`.` / `!` / `?`) with the
    // caret sitting at its end is finished, so checking it on the first pause
    // avoids making a writer wait for the settle pass reserved for half-typed text.
    const caretSentenceReady =
      !!caretSentence &&
      isSentenceComplete(caretSentence.text) &&
      caret >= caretSentence.start + caretSentence.text.trimEnd().length;
    const skipIndex = includeCaret || caretSentenceReady ? -1 : caretIdx;

    // Deduplicate identical uncached sentences so repeated lines in one field
    // are not sent and billed twice in the same batch.
    const seenKeys = new Set<string>();
    const pending = sentences.filter((sentence, index) => {
      if (index === skipIndex) return false;
      if (sentence.text.trim().length < MIN_SENTENCE_LENGTH) return false;
      const key = sentenceKey(sentence.text);
      if (active.cache.has(key) || seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });

    if (pending.length === 0) {
      computeSuggestions(active, text, sentences);
      if (canAutoCorrectNow(active, startedAt) && nextAutoFix(active)) {
        await autoCorrect(active, startedAt);
      } else {
        paintSession(active, flat, sentences);
      }
      if (!includeCaret && session === active && !active.externalRunning) maybeScheduleSettle(snapshot);
      return;
    }

    const batch = pending.slice(0, state.maxSentencesPerRequest);
    active.inFlight = true;
    setBadge('checking');
    // A failed batch is never cached, so "more sentences left" stays true for
    // it: scheduling the next batch after a failure sent the same one again on
    // every debounce, a 429 answered with another request, forever. The settle
    // check would send it once more, too.
    let failed = false;

    try {
      const result = await askWorker<CheckResult>({
        type: 'proofkey:check',
        sentences: batch.map((sentence) => sentence.text.trim()),
      });

      // Kept before anything can set it aside: the focus moving or a shortcut
      // taking over does not make it wrong for the sentences it was asked
      // about, and thrown away they were sent, and billed, again. Not when
      // another model, or other rules, are asked for now.
      const unchecked = new Set(result.ok && Array.isArray(result.value.unchecked) ? result.value.unchecked : []);
      if (result.ok && state.checkSignature === signature) {
        const { corrections } = result.value;
        // Sentences no model read stay out of the cache, so they are neither
        // underlined nor counted clean and go out again with the next check.
        batch.forEach((sentence, index) => {
          if (!unchecked.has(index)) active.cache.set(sentenceKey(sentence.text), checkedChanges(sentence.text.trim(), corrections[index]));
        });
        capMap(active.cache, MAX_CACHE_ENTRIES);
      }

      if (session !== active || active.externalRunning) return; // focus moved or a shortcut took over
      if (!active.field.node.isConnected) {
        detach();
        return;
      }

      // Before the answer can be set aside below: the notice says the model was
      // moved, and it is that move that changes the settings.
      if (result.ok && result.value.notice) toast(shadow, { kind: 'info', text: result.value.notice });

      // The cache was emptied for the new model or rules, and is still to fill.
      if (state.checkSignature !== signature) {
        active.dirtyWhileChecking = true;
        return;
      }

      if (!result.ok) {
        failed = true;
        setBadge('error', result.error);
        return;
      }

      // A batch that cached nothing counts as failed and schedules nothing (see
      // `failed`), so every follow-up this check schedules comes after one
      // that checked something new, and a sentence that keeps failing waits
      // for typing instead of going out again on every debounce.
      if (batch.every((_, index) => unchecked.has(index))) {
        failed = true;
        setBadge('error', 'The provider did not check this text');
        return;
      }

      const fresh = readField(active.field);
      const freshSentences = computeSuggestions(active, fresh.text);
      // When automatic correction can run right away, skip the intermediate
      // underline/badge flash and paint once the batch settles.
      if (canAutoCorrectNow(active, startedAt) && nextAutoFix(active)) {
        await autoCorrect(active, startedAt);
      } else {
        paintSession(active, fresh.flat, freshSentences);
      }
    } finally {
      if (session === active) {
        active.inFlight = false;
        if (!active.externalRunning) {
          if (active.dirtyWhileChecking || (!failed && pending.length > batch.length)) {
            active.dirtyWhileChecking = false;
            schedule();
          } else if (!includeCaret && !failed) {
            maybeScheduleSettle();
          }
        }
      }
    }
  }

  /**
   * What the model's reply changes in a sentence. White space is folded before
   * a sentence is sent (`formatCheckPayload`), so the reply is compared with
   * what was sent, and the offsets carried back: the user's own spacing came
   * out as a "Missing word", and Apply all took the columns out of a pasted
   * table.
   */
  function checkedChanges(original: string, corrected: string | undefined): Change[] {
    const at: number[] = [];
    let sent = '';
    for (const { 0: run, index } of original.matchAll(/\s+|\S/g)) {
      at.push(index);
      sent += /\s/.test(run) ? ' ' : run;
    }
    at.push(original.length);
    const reply = corrected ?? sent;
    const fixed = capitaliseOn ? capitaliseStart(reply) : reply;
    if (fixed === sent) return [];
    const changes = diffWords(sent, fixed) ?? [];
    // The cache is by sentence, and the same words can start one here and go on
    // from a quote there, so which it is gets decided where they are shown.
    if (fixed !== reply) {
      let capital = 0;
      while (fixed[capital] === reply[capital]) capital += 1;
      let moved = 0;
      for (const change of changes) {
        const from = change.start + moved;
        if (capital >= from && capital < from + change.replacement.length) {
          const plain = reply.slice(from, from + change.replacement.length);
          change.uncapitalised = plain === sent.slice(change.start, change.end) ? null : plain;
          break;
        }
        moved += change.replacement.length - (change.end - change.start);
      }
    }
    return changes.map((change) => ({ ...change, start: at[change.start]!, end: at[change.end]! }));
  }

  /** Derives `active.suggestions` from the cache without painting underlines or badge. */
  function computeSuggestions(active: Session, text: string, preSegmented?: Sentence[]): Sentence[] {
    const sentences = preSegmented ?? segment(text);
    const suggestions: Suggestion[] = [];
    const keyCounts = new Map<string, number>();

    for (const sentence of sentences) {
      const key = sentenceKey(sentence.text);
      const occ = keyCounts.get(key) ?? 0;
      keyCounts.set(key, occ + 1);
      const changes = active.cache.get(key);
      if (!changes || changes.length === 0) continue;

      // The cache was built from the trimmed sentence; realign to the field.
      const offset = sentence.start + (sentence.text.length - sentence.text.trimStart().length);
      const source = sentence.text.trim();
      const goesOn = changes.some((change) => change.uncapitalised !== undefined) && continuesSentence(text, sentence.start);
      const untouchable = protectedSpans(source, state.neverFlag ?? []);

      changes.forEach((found, index) => {
        const lowered = goesOn && found.uncapitalised !== undefined;
        if (lowered && found.uncapitalised === null) return;
        const change = lowered ? { ...found, replacement: found.uncapitalised! } : found;
        const dismissId = `${key}#${index}`;
        if (active.dismissed.has(dismissId)) return;

        // A change reaching past its sentence would read the next one's text,
        // and an insertion there matches anything. Cached changes are built
        // inside their sentence; one that is not is stale.
        if (change.end > source.length) return;
        const original = source.slice(change.start, change.end);
        const word = bareWord(original);
        if (word && dictionary.has(word.toLowerCase()) && (word === original.trim() || word !== bareWord(change.replacement))) return;
        if (untouchable.some((span) => change.start < span.end && change.end > span.start)) return;

        const start = offset + change.start;
        const end = offset + change.end;
        // Guard against the text having moved since the check.
        if (text.slice(start, end) !== original) return;

        // Tag by occurrence count (not character offset) so repeated identical
        // sentences get distinct highlight ids while an open card on a later
        // sentence keeps its id when an earlier sentence changes length.
        const id = occ === 0 ? dismissId : `${dismissId}@${occ}`;
        const { category, severity } = classifyChange(change, source);
        const suggestion: Suggestion = { id, start, end, original, replacement: change.replacement, category, severity };
        if (original === '') {
          suggestionContext.set(suggestion, {
            before: text.slice(Math.max(0, start - 12), start),
            after: text.slice(end, end + 12),
          });
        }
        suggestions.push(suggestion);
      });
    }

    active.suggestions = suggestions.sort((a, b) => a.start - b.start);
    return sentences;
  }

  function hasUncheckedSentences(active: Session, sentences: Sentence[]): boolean {
    return sentences.some(
      (sentence) =>
        sentence.text.trim().length >= MIN_SENTENCE_LENGTH &&
        !active.cache.has(sentenceKey(sentence.text)),
    );
  }

  function paintSession(active: Session, flat: FlatText | undefined, sentences: Sentence[]): void {
    active.highlighter.render(active.suggestions, flat);

    // An open card outlives nothing it describes. The user can paste, undo, or
    // type one more character while it is up, and the offsets it carries were
    // captured when it opened — so an offer left on screen after its underline
    // has gone is an offer to write over whatever replaced it. Surviving
    // suggestions can still have moved, and are re-anchored rather than closed.
    const openId = card.currentId();
    if (openId) {
      const rect = active.suggestions.some((suggestion) => suggestion.id === openId)
        ? active.highlighter.rectFor(openId)
        : null;
      if (rect) card.move(rect);
      else card.hide();
    }

    if (active.suggestions.length > 0) {
      setBadge('issues');
      return;
    }

    // A tick is a claim about text that was actually sent. Anything still
    // uncached has not been — the caret's sentence before the settle pass, or a
    // batch too big for one request — and reporting that as clean is how this
    // whole path came to look like it was working when it had done nothing.
    setBadge(hasUncheckedSentences(active, sentences) ? 'waiting' : 'clean');
  }

  /** Rebuilds suggestions from the cache against the field's current text. */
  function rebuild(precomputed?: { text: string; flat?: FlatText }): void {
    if (!session) return;
    const active = session;
    if (!active.field.node.isConnected) {
      detach();
      return;
    }
    const { text, flat } = precomputed ?? readField(active.field);
    const sentences = computeSuggestions(active, text);
    paintSession(active, flat, sentences);
  }

  // ---------------------------------------------------------------- applying

  /**
   * The card closes on Apply whatever comes of it, so a correction that did not
   * go in has to be said: in silence it reads as done, or as a dead button.
   */
  function sayNotWritten(active: Session, before: string): void {
    if (session !== active) return;
    toast(shadow, {
      kind: 'error',
      text:
        fieldText(active.field) === before
          ? 'That could not be written here. Your text was left as it was.'
          : 'This editor changed the text in a way ProofKey could not check. Look it over before you send it.',
    });
  }

  async function applySuggestion(suggestion: Suggestion, automatic = false, paint = true): Promise<boolean> {
    if (!session) return false;
    const active = session;
    const context = suggestion.original === '' ? suggestionContext.get(suggestion) : undefined;
    const before = automatic ? '' : fieldText(active.field);

    const applied = await applyToTarget(
      active.field.kind === 'input'
        ? {
            kind: 'input',
            node: active.field.node,
            start: suggestion.start,
            end: suggestion.end,
            text: suggestion.original,
            ...(context ? { context } : {}),
          }
        : {
            kind: 'contenteditable',
            node: active.field.node,
            start: suggestion.start,
            end: suggestion.end,
            text: suggestion.original,
            ...(context ? { context } : {}),
          },
      suggestion.replacement,
    );
    if (!applied) {
      // Either the editor refused the write, or the text moved and it was
      // refused for us. Either way what is on screen no longer matches what was
      // offered, so re-derive from the field and let that close the card.
      if (paint) rebuild();
      if (!automatic) sayNotWritten(active, before);
      return false;
    }
    // A fix nobody clicked is not something the user did, so it does not count
    // towards the rating question.
    if (!automatic) void noteApplied(shadow);

    // Applying is deliberately not recorded as a dismissal. `dismissed` is keyed
    // by sentence content and the cache never forgets, so marking the applied
    // finding dismissed retired it for that exact text for the rest of the
    // session. Bring the original back — paste it, undo, retype it — and the
    // findings returned from cache already suppressed, with no request sent to
    // contradict them. On a sentence carrying a single error that is a green
    // tick over text nobody corrected, which is what x.com and WhatsApp saw.
    //
    // Nothing is needed in its place. A corrected sentence hashes differently,
    // so the entry the finding came from no longer matches anything in the
    // field; and where it does still match — the same sentence written twice —
    // the other copy really does still have the error in it.

    // The corrected sentence hashes differently now, so the next pass would pay
    // to check it again. Carrying the findings across to the new hash avoids
    // that — but it has to carry the *remaining* ones. Recording the sentence
    // clean instead, as this used to, retired every other finding in it: fix
    // one word of three and the badge went green over the other two.
    //
    // Offsets here are relative to the trimmed sentence, and `delta` is a pure
    // length difference, so the same number shifts both coordinate systems.
    const { key: previousKey, index: appliedIndex } = parseSuggestionId(suggestion.id);
    const previous = active.cache.get(previousKey) ?? [];
    const appliedChange = previous[appliedIndex];
    const delta = suggestion.replacement.length - (suggestion.end - suggestion.start);

    const afterSnapshot = readField(active.field);
    active.lastText = afterSnapshot.text;
    if (suggestion.replacement === '') {
      undoContext.set(suggestion, {
        before: afterSnapshot.text.slice(Math.max(0, suggestion.start - 12), suggestion.start),
        after: afterSnapshot.text.slice(suggestion.start, suggestion.start + 12),
      });
    }
    const sentences = segment(afterSnapshot.text);
    // Strict `< sentence.end` prevents a suggestion on the first word of
    // sentence `i + 1` (where `suggestion.start === sentences[i].end`) from
    // overwriting sentence `i`'s cache entry.
    const rewritten =
      sentences.find((sentence) => suggestion.start >= sentence.start && suggestion.start < sentence.end) ??
      sentences.find((sentence) => suggestion.start >= sentence.start && suggestion.start <= sentence.end);

    if (rewritten) {
      // If a pure deletion at the start of the sentence exposed leading
      // whitespace, `.trimStart()` drops it too — fold that into the offset delta.
      const trimmedLeadShift =
        appliedChange && appliedChange.start === 0 && !suggestion.replacement.trim()
          ? (rewritten.text.length - rewritten.text.trimStart().length)
          : 0;
      const shift = delta - trimmedLeadShift;
      // A fix that ends one sentence and starts another ("home i ate" →
      // "home. I ate") leaves the later findings in the half that is now a
      // sentence of its own, past the end of this one. Carried here they came
      // back as insertions inside the new sentence, and once it was checked
      // on its own the same word was offered twice: "ate an an apple". That
      // half is new text and gets checked; it needs nothing from here.
      const limit = rewritten.text.trim().length;
      const carried: { change: Change; from: number }[] = [];
      previous.forEach((change, index) => {
        if (index === appliedIndex) return;
        const moved =
          appliedChange && change.start > appliedChange.start
            ? { ...change, start: Math.max(0, change.start + shift), end: Math.max(0, change.end + shift) }
            : change;
        if (moved.end > limit) return;
        carried.push({ change: moved, from: index });
      });
      const key = sentenceKey(rewritten.text);
      active.cache.set(key, carried.map(({ change }) => change));
      capMap(active.cache, MAX_CACHE_ENTRIES);
      // Dismissals are keyed by position in the old array. Dropping one entry
      // renumbers everything after it, so they have to be re-indexed or a
      // suggestion the user dismissed reappears the moment they apply another.
      carried.forEach(({ from }, index) => {
        if (active.dismissed.has(`${previousKey}#${from}`)) active.dismissed.add(`${key}#${index}`);
      });
      capSet(active.dismissed, MAX_CACHE_ENTRIES);
    }

    if (paint) {
      rebuild(afterSnapshot);
      if (!automatic && suggestion.replacement.length > 0) {
        active.highlighter.flash(
          [{ start: suggestion.start, end: suggestion.start + suggestion.replacement.length }],
          afterSnapshot.flat,
        );
      }
    } else {
      computeSuggestions(active, afterSnapshot.text, sentences);
    }
    return true;
  }

  /**
   * Writes every suggestion on screen, from what is already cached: no request.
   *
   * Last first, so writing one never moves the offsets of the ones before it,
   * and only ones that end before the last write began, so two suggestions over
   * the same words never both land. Marked as an automatic run while it writes
   * so its own input events are not taken for typing.
   */
  async function applyAllSuggestions(): Promise<void> {
    if (!session || session.autoRunning || session.externalRunning || session.suggestions.length === 0) return;
    const active = session;
    const maxSteps = active.suggestions.length;
    const before = fieldText(active.field);
    let caret = caretOffset(active.field);
    const done: Suggestion[] = [];
    const flashSpans: TextSpan[] = [];
    let lastStart = Infinity;

    active.highlighter.clearFlash();
    active.autoRunning = true;
    try {
      for (let step = 0; step < maxSteps; step++) {
        if (session !== active || active.externalRunning) break;
        let next: Suggestion | null = null;
        for (const suggestion of active.suggestions) {
          if (suggestion.end > lastStart) continue;
          if (
            !next ||
            suggestion.start > next.start ||
            (suggestion.start === next.start && suggestion.end > next.end)
          ) {
            next = suggestion;
          }
        }
        if (!next) break;
        lastStart = next.start;

        if (!(await applySuggestion(next, true, false))) break;
        if (session !== active) break;
        caret = shiftedCaret(caret, next);

        const delta = next.replacement.length - (next.end - next.start);
        for (const span of flashSpans) {
          if (span.start >= next.end) {
            span.start += delta;
            span.end += delta;
          }
        }
        if (next.replacement.length > 0) {
          flashSpans.push({ start: next.start, end: next.start + next.replacement.length });
        }
        done.push(next);
      }
    } finally {
      active.autoRunning = false;
    }

    if (session !== active || active.externalRunning) return;
    placeCaret(active.field, caret);
    const finalSnapshot = readField(active.field);
    const finalSentences = computeSuggestions(active, finalSnapshot.text);
    paintSession(active, finalSnapshot.flat, finalSentences);
    if (done.length === 0) {
      sayNotWritten(active, before);
      return;
    }

    // Counted once, as one click, and never allowed to ask for a review over
    // the Undo it would otherwise replace.
    void noteApplied(shadow, false);
    if (flashSpans.length > 0) active.highlighter.flash(flashSpans, finalSnapshot.flat);
    const text =
      done.length === 1
        ? `Applied ${formatFixPair(done[0]!.original, done[0]!.replacement)}`
        : `Applied ${done.length} suggestions`;
    toast(shadow, {
      kind: 'ok',
      text,
      action: { label: 'Undo', run: () => void undoFixes(active, done) },
      minMs: UNDO_NOTICE_MS,
    });
  }

  // ------------------------------------------------------ automatic correction

  function canAutoCorrectNow(active: Session, since: number): boolean {
    return (
      session === active &&
      autoCorrectOn &&
      !active.autoRunning &&
      !active.externalRunning &&
      active.lastUserAt <= since &&
      userIsIdleIn(active.field)
    );
  }

  /**
   * Writes the spelling-level findings into the field, on the same pause that
   * found them.
   *
   * On a pause rather than per word, for the reasons the whole layer already
   * runs on one: a word-by-word check is a request per word on the user's key,
   * a half-typed sentence draws confident nonsense, and an edit landing while
   * someone types puts their next keystroke inside the correction. The pause
   * also gives the timing that reads as "while I write": a finished sentence is
   * sent on the first short pause, while the caret moves on into the next one;
   * only the sentence still under the caret waits for the longer settle.
   *
   * Only what `autoFixable` passes: accents, capitals, and typos small enough
   * that the word stays the same word — a pinned variety's spelling included
   * ("color" → "colour"). Grammar and wording change meaning often enough that
   * they stay the user's call.
   *
   * It stands down the moment anything says the user is busy: a keystroke since
   * the pause began, focus somewhere else, an open suggestion card, or a
   * selection held open.
   */
  async function autoCorrect(active: Session, since: number): Promise<void> {
    if (!autoCorrectOn || active.autoRunning || active.externalRunning) return;

    const done: Suggestion[] = [];
    const flashSpans: TextSpan[] = [];
    let interruptedByUser = false;
    active.autoRunning = true;
    try {
      // Bounded: every pass writes one fix and re-keys its sentence, so a model
      // whose correction is itself "wrong" can never ping-pong forever.
      for (let step = 0; step < MAX_AUTO_FIXES; step++) {
        if (session !== active || !autoCorrectOn || active.externalRunning) break;
        if (active.lastUserAt > since) {
          interruptedByUser = true;
          break;
        }
        if (!userIsIdleIn(active.field)) break;

        const next = nextAutoFix(active);
        if (!next) break;
        const { key } = parseSuggestionId(next.id);
        const began = performance.now();
        const interrupted = (): boolean => active.lastUserAt > since || pointerDownAt > began;
        active.autoTouched.add(key);
        capSet(active.autoTouched, MAX_CACHE_ENTRIES);

        const caret = caretOffset(active.field);
        if (!(await applySuggestion(next, true, false))) {
          // Stood aside for the user, who moved the caret: tried again on the
          // next pause, since nothing was written in this sentence.
          if (interrupted()) {
            active.autoTouched.delete(key);
            interruptedByUser = true;
          }
          break;
        }
        if (session !== active) break;
        if (!interrupted()) {
          placeCaret(active.field, shiftedCaret(caret, next));
        } else {
          interruptedByUser = true;
        }

        const delta = next.replacement.length - (next.end - next.start);
        for (const span of flashSpans) {
          if (span.start >= next.end) {
            span.start += delta;
            span.end += delta;
          }
        }
        if (next.replacement.length > 0) {
          flashSpans.push({ start: next.start, end: next.start + next.replacement.length });
        }
        done.push(next);
        if (interruptedByUser) break;
      }
    } finally {
      active.autoRunning = false;
    }

    if (session !== active || active.externalRunning) return;
    const finalSnapshot = readField(active.field);
    const finalSentences = computeSuggestions(active, finalSnapshot.text);
    paintSession(active, finalSnapshot.flat, finalSentences);

    if (done.length > 0) {
      if (flashSpans.length > 0) active.highlighter.flash(flashSpans, finalSnapshot.flat);
      announceFixes(active, done);
    }

    // Two cases that need another pass without waiting for a new keystroke:
    // 1. A non-editing key (End, Arrow) interrupted a multi-fix batch partway,
    //    leaving cached auto-fixes unfinished (if the user keeps typing, `onInput`
    //    resets the timer as usual).
    // 2. Writing a fix moved a sentence boundary, leaving a piece uncached.
    if (interruptedByUser && nextAutoFix(active) !== null && active.autoFollowUps < MAX_AUTO_FOLLOW_UPS) {
      active.autoFollowUps++;
      schedule();
    } else if (done.length > 0 && hasUncheckedSentences(active, finalSentences) && active.autoFollowUps < MAX_AUTO_FOLLOW_UPS) {
      active.autoFollowUps++;
      schedule(Math.min(state.debounceMs, AUTO_FOLLOW_UP_MS));
    }
  }

  /** The last spelling fix in the field, outside any sentence already written into. */
  function nextAutoFix(active: Session): Suggestion | null {
    let best: Suggestion | null = null;
    for (const suggestion of active.suggestions) {
      if (!autoFixable(suggestion.original, suggestion.replacement, suggestion.category, englishPinned)) continue;
      if (active.rejected.has(fixPair(suggestion.original, suggestion.replacement))) continue;
      if (active.autoTouched.has(parseSuggestionId(suggestion.id).key)) continue;
      // Last first, so writing one never moves the offsets of the ones before it.
      if (!best || suggestion.start > best.start) best = suggestion;
    }
    return best;
  }

  /**
   * Records as rejected every fix in a sentence that is back to text automatic
   * correction once wrote into. Run on each edit rather than on the next
   * check, because Ctrl+Z and a keystroke can both land inside one debounce,
   * and by the time a check looks the restored sentence is already gone.
   */
  function noteTakenBack(active: Session, text: string, caret = -1): void {
    if (active.autoTouched.size === 0 || active.autoRunning) return;
    const sentences = segment(text);
    const caretIdx = caret >= 0 ? sentenceAt(sentences, caret) : -1;
    const inspect = caretIdx >= 0 ? [sentences[caretIdx]!] : sentences;
    for (const sentence of inspect) {
      const key = sentenceKey(sentence.text);
      if (!active.autoTouched.has(key)) continue;
      const source = sentence.text.trim();
      for (const change of active.cache.get(key) ?? []) {
        const original = source.slice(change.start, change.end);
        if (autoFixable(original, change.replacement, classifyChange(change, source).category, englishPinned)) {
          active.rejected.add(fixPair(original, change.replacement));
          if (change.uncapitalised) active.rejected.add(fixPair(original, change.uncapitalised));
          capSet(active.rejected, MAX_CACHE_ENTRIES);
        }
      }
    }
  }

  function fixPair(original: string, replacement: string): string {
    return `${original.trim()}\u0000${replacement.trim()}`;
  }

  function userIsIdleIn(field: FieldRef): boolean {
    if (session?.composing || session?.externalRunning || card.isOpen()) return false;
    const focused = deepActiveElement();
    if (!focused || !(focused === field.node || field.node.contains(focused))) return false;
    if (field.kind === 'input') {
      return field.node.selectionStart !== null && field.node.selectionStart === field.node.selectionEnd;
    }
    const selection = window.getSelection();
    return !!selection && selection.isCollapsed;
  }

  /** Where the caret belongs once `fix` has been written, measured before it was. */
  function shiftedCaret(caret: number, fix: Suggestion): number {
    if (caret < 0) return caret;
    if (caret >= fix.end) return caret + fix.replacement.length - (fix.end - fix.start);
    if (caret > fix.start) return fix.start + fix.replacement.length;
    return caret;
  }

  /**
   * Puts the caret back where the user left it. The write path has to select
   * the misspelt word to replace it, and leaving the caret there would send the
   * next keystroke into the middle of an earlier sentence.
   */
  function placeCaret(field: FieldRef, offset: number): void {
    if (offset < 0) return;
    if (field.kind === 'input') {
      try {
        field.node.setSelectionRange(offset, offset);
      } catch {
        // Some input types refuse selection; their caret stays where the write left it.
      }
      return;
    }
    const range = rangeFor(flatten(field.node), offset, offset);
    const selection = window.getSelection();
    if (!range || !selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** Formats a pair for the toast, trimming identical outer punctuation ("thursday." → "Thursday."). */
  function formatFixPair(original: string, replacement: string): string {
    let a = original.trim();
    let b = replacement.trim();
    while (a.length > 1 && b.length > 1 && a[0] === b[0] && /[^\p{L}\p{N}]/u.test(a[0]!)) {
      a = a.slice(1);
      b = b.slice(1);
    }
    while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1) && /[^\p{L}\p{N}]/u.test(a.at(-1)!)) {
      a = a.slice(0, -1);
      b = b.slice(0, -1);
    }
    return `“${a}” → “${b}”`;
  }

  function announceFixes(active: Session, fixes: Suggestion[]): void {
    const ordered = [...fixes].sort((a, b) => a.start - b.start);
    let text: string;
    if (ordered.length === 1) {
      const only = ordered[0]!;
      text = `Corrected ${formatFixPair(only.original, only.replacement)}`;
    } else {
      const preview = ordered
        .slice(0, 2)
        .map((fix) => formatFixPair(fix.original, fix.replacement))
        .join(', ');
      const extra = ordered.length > 2 ? ` +${ordered.length - 2} more` : '';
      text = `Corrected ${ordered.length} words: ${preview}${extra}`;
    }
    toast(shadow, {
      kind: 'ok',
      text,
      action: { label: 'Undo', run: () => void undoFixes(active, fixes) },
      // The words take a second to read; noticing that something you did not
      // type has changed, and reaching Undo, takes longer.
      minMs: UNDO_NOTICE_MS,
    });
  }

  /**
   * Takes the fixes back, last written first, which is what returns each one to
   * the offsets it was written at. Each undone pair is recorded directly in
   * `rejected` so even editors that swallow synthetic input events never have
   * the fix written back, and the caret is returned to where the user left it.
   */
  async function undoFixes(active: Session, fixes: Suggestion[]): Promise<void> {
    // A second click, or a write already under way, would interleave with this one.
    if (session !== active || active.autoRunning || active.externalRunning) return;
    active.highlighter.clearFlash();
    let caret = caretOffset(active.field);
    active.autoRunning = true;
    try {
      for (const fix of [...fixes].reverse()) {
        const end = fix.start + fix.replacement.length;
        const context = fix.replacement === '' ? undoContext.get(fix) : undefined;
        const undone = await applyToTarget(
          active.field.kind === 'input'
            ? {
                kind: 'input',
                node: active.field.node,
                start: fix.start,
                end,
                text: fix.replacement,
                ...(context ? { context } : {}),
              }
            : {
                kind: 'contenteditable',
                node: active.field.node,
                start: fix.start,
                end,
                text: fix.replacement,
                ...(context ? { context } : {}),
              },
          fix.original,
        );
        if (!undone) {
          toast(shadow, { kind: 'info', text: 'The text has changed since — use Ctrl+Z to undo.' });
          break;
        }
        active.rejected.add(fixPair(fix.original, fix.replacement));
        capSet(active.rejected, MAX_CACHE_ENTRIES);
        if (caret >= end) caret += fix.original.length - fix.replacement.length;
        else if (caret > fix.start) caret = fix.start + fix.original.length;
      }
      if (session === active) {
        active.lastText = fieldText(active.field);
        placeCaret(active.field, caret);
      }
    } finally {
      active.autoRunning = false;
    }
    if (session === active) rebuild();
  }

  // ----------------------------------------------------------------- badge

  function setBadge(
    kind: 'checking' | 'clean' | 'issues' | 'error' | 'waiting',
    title = '',
  ): void {
    if (!session || !enabled || !session.field.node.isConnected) {
      badge.hidden = true;
      return;
    }
    const previousKind = session.badgeKind;
    session.badgeKind = kind;
    session.badgeTitle = title;

    const rect = session.field.node.getBoundingClientRect();
    const outOfView =
      rect.width === 0 ||
      rect.height === 0 ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth;
    if (outOfView) {
      badge.hidden = true;
      return;
    }

    const rtl = getComputedStyle(session.field.node).direction === 'rtl';
    const left = rtl ? Math.max(4, rect.left + 6) : Math.min(window.innerWidth - 28, rect.right - 28);
    const top = Math.max(4, Math.min(window.innerHeight - 28, rect.bottom - 28));

    const pop = kind === 'clean' && previousKind !== null && previousKind !== 'clean';
    badge.hidden = false;
    badge.className = `pk-badge pk-badge--${kind}${pop ? ' pk-badge--pop' : ''}`;
    badge.style.left = `${left}px`;
    badge.style.top = `${top}px`;
    badge.textContent =
      kind === 'issues' ? String(session.suggestions.length) : kind === 'clean' ? '✓' : '';
    const label =
      title
        ? kind === 'error'
          ? `${title} — click to retry`
          : title
        : {
            checking: 'ProofKey is checking…',
            clean: 'No issues found',
            error: 'Check failed — click to retry',
            waiting: 'Not checked yet — pause a moment, or click to check now',
            issues: `${session.suggestions.length} suggestion${session.suggestions.length === 1 ? '' : 's'} — click or press F8 to review`,
          }[kind];
    badge.title = label;
    badge.setAttribute('aria-label', label);
  }

  function cardNavFor(index: number): CardNav | undefined {
    if (!session || session.suggestions.length <= 1) return undefined;
    const total = session.suggestions.length;
    return {
      index,
      total,
      step: (delta) => openSuggestionAt((index + delta + total) % total),
    };
  }

  function openSuggestionAt(index: number): void {
    if (!session) return;
    const suggestion = session.suggestions[index];
    if (!suggestion) return;
    const rect = session.highlighter.rectFor(suggestion.id);
    if (rect) card.show(suggestion, scrollToRect(session.field.node, rect), cardNavFor(index));
  }

  // ------------------------------------------------------------ review keys

  /** Where F8 goes on from once a card has closed; null starts at the caret. */
  let reviewedAt: number | null = null;

  /**
   * F8 and Shift+F8 open the next and the previous suggestion, as they do for
   * problems in code editors. The only other way there without a mouse was to
   * Tab past the whole page to the badge.
   *
   * Taken only while the field being typed in has something to review; at any
   * other time the key is the page's. An action the user bound to F8 wins: the
   * shortcut listener was registered first and stops the event.
   */
  const onReviewKey = (event: KeyboardEvent): void => {
    if (!event.isTrusted || event.isComposing) return;
    if (event.key !== 'F8' || event.ctrlKey || event.altKey || event.metaKey) {
      if (event.key !== 'Shift') reviewedAt = null;
      return;
    }
    if (!enabled || !session || session.externalRunning || session.suggestions.length === 0) return;
    const path = event.composedPath();
    if (!path.includes(session.field.node) && !path.includes(shadow.host)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;

    const { suggestions } = session;
    const step = event.shiftKey ? -1 : 1;
    const shown = suggestions.findIndex((suggestion) => suggestion.id === card.currentId());
    let index: number;
    if (shown >= 0) {
      index = (shown + step + suggestions.length) % suggestions.length;
    } else {
      const from = reviewedAt ?? caretOffset(session.field) - 0.5;
      index = step > 0
        ? suggestions.findIndex((suggestion) => suggestion.start > from)
        : suggestions.filter((suggestion) => suggestion.start < from).length - 1;
      // Past the last one: round to the other end.
      if (index < 0) index = step > 0 ? 0 : suggestions.length - 1;
    }
    openSuggestionAt(index);
    const suggestion = suggestions[index]!;
    if (card.currentId() !== suggestion.id) return;
    reviewedAt = suggestion.start;
    const change = !suggestion.original.trim()
      ? `add “${suggestion.replacement.trim()}”`
      : suggestion.replacement.trim()
        ? `“${suggestion.original}” to “${suggestion.replacement}”`
        : `remove “${suggestion.original}”`;
    said.textContent = `Suggestion ${index + 1} of ${suggestions.length}: ${change}. Control Enter applies it, Escape closes.`;
  };

  // Only the user's click: a check spends a request on their key, and a page
  // script can reach this button in the open shadow root and `.click()` it.
  // Enter and Space on the focused badge are trusted clicks too.
  badge.addEventListener('click', (event) => {
    if (!event.isTrusted || !session) return;
    if (session.suggestions.length > 0) {
      const openId = card.currentId();
      const currentIdx = openId ? session.suggestions.findIndex((s) => s.id === openId) : -1;
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % session.suggestions.length : 0;
      openSuggestionAt(nextIdx);
      return;
    }
    if (session.badgeKind === 'waiting' || session.badgeKind === 'error') {
      clearTimeout(session.timer);
      clearTimeout(session.settleTimer);
      void check(true);
    }
  });

  // ------------------------------------------------------- pointer handling

  /**
   * Underlines are painted by the highlight engine or by a pointer-transparent
   * overlay, so neither can be clicked directly. Hit-testing against each
   * line-box rect works for both, handles multi-line wraps accurately, and
   * keeps the field itself interactive.
   */
  function suggestionAtPoint(x: number, y: number): { suggestion: Suggestion; rect: DOMRect } | null {
    if (!session) return null;
    for (const suggestion of session.suggestions) {
      for (const rect of session.highlighter.rectsFor(suggestion.id)) {
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          return { suggestion, rect };
        }
      }
    }
    return null;
  }

  // Open and close on `pointerup` rather than `click`: Edge's spellchecker
  // swallows `click` on words it has flagged while still firing pointerdown
  // and pointerup (measured 2026-11-29, Edge 153: 4 of 12 clicks lost with
  // spellcheck on, none with it off). Those are exactly the words ProofKey
  // underlines too. Only a pointer that stayed put opens the card, so a
  // drag-select across an underline does not; any release outside one still
  // closes it, as a click did.
  let pointerDown: { x: number; y: number } | null = null;
  /** When the user last pressed the pointer: a click moves the caret, and putting it back would undo that. */
  let pointerDownAt = 0;

  const onPointerDown = (event: PointerEvent) => {
    reviewedAt = null;
    pointerDownAt = performance.now();
    if (event.button !== 0 || !event.isPrimary) return;
    pointerDown = { x: event.clientX, y: event.clientY };
  };

  // A touch that turns into a scroll is cancelled, not released.
  const onPointerCancel = () => {
    pointerDown = null;
  };

  const onPointerUp = (event: PointerEvent) => {
    const down = pointerDown;
    pointerDown = null;
    if (event.button !== 0 || !event.isPrimary || !down) return;
    if (!enabled || !session) return;
    // Clicks inside ProofKey's own shadow UI (card buttons like Explain/Apply,
    // badge, toast) are handled by those controls; never close the card in
    // capture phase before their own click handlers run.
    if (event.composedPath().includes(shadow.host)) return;
    // A fingertip wobbles more than a mouse between touching and lifting.
    const slop = event.pointerType === 'touch' ? 10 : 4;
    const still = Math.abs(event.clientX - down.x) <= slop && Math.abs(event.clientY - down.y) <= slop;
    const hit = still ? suggestionAtPoint(event.clientX, event.clientY) : null;
    if (hit) {
      const idx = session.suggestions.findIndex((s) => s.id === hit.suggestion.id);
      card.show(hit.suggestion, hit.rect, idx >= 0 ? cardNavFor(idx) : undefined);
    } else if (card.isOpen()) {
      card.hide();
    }
  };

  function activateFocused(): void {
    // Only a document that holds the focus may be read: in a compose frame the
    // user never entered, activeElement has been the frame's editable body all
    // along, and attaching would send its whole prefilled text — the quoted
    // reply — with no keystroke of ours in it.
    if (!document.hasFocus()) return;
    // A page with live checking on is likely to be typed into: have the model
    // loaded while the page is still being read, not on the first sentence.
    void askWorker({ type: 'proofkey:warm' }).catch(() => undefined);
    // An editor auto-focused on load (or clicked before get-state returned)
    // never emits another focusin, so attach to it explicitly.
    const field = eligible(deepActiveElement());
    if (field) attach(field);
  }

  // Back on the page. A check that never reached its server is tried again as
  // well: what fixes it (starting Ollama, a VPN) happens somewhere else, and
  // "check failed" stayed up over a server that answers by now. Only that
  // failure: a provider that did answer may have billed it, and coming back is
  // not asking for another. `UNREACHED` is how `request.ts` words it.
  const onReturn = (event: Event): void => {
    if (!event.isTrusted || document.hidden || !session || session.inFlight) return;
    const unreached = session.badgeKind === 'error' && session.badgeTitle.startsWith(UNREACHED);
    if (session.dueWhileHidden || unreached) schedule();
  };

  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('keydown', onReviewKey, true);
  if (enabled) activateFocused();

  return {
    isEnabled: () => enabled,
    setAutoCorrect(next, pinned) {
      autoCorrectOn = next;
      englishPinned = pinned;
    },
    setEnabled(next) {
      enabled = next;
      if (!next) {
        detach();
        return;
      }
      activateFocused();
    },
    updateState(next) {
      const prevSignature = state.checkSignature;
      const prevDict = state.dictionary.join('\u0000');
      const prevCapitalise = capitaliseOn;
      state = { ...next };
      autoCorrectOn = next.autoCorrect === true;
      capitaliseOn = next.capitaliseSentences !== false;
      englishPinned = next.englishVarietyPinned === true;
      dictionary = allowedWords(next.dictionary);

      if (next.liveEnabled !== enabled) {
        enabled = next.liveEnabled;
        if (!enabled) {
          detach();
          return;
        }
        activateFocused();
        return;
      }

      if (session) {
        if (
          (prevSignature && next.checkSignature && prevSignature !== next.checkSignature) ||
          prevCapitalise !== capitaliseOn
        ) {
          remember(session.field.node); // Empties the cache, now that the rules changed.
          session.autoTouched.clear();
          schedule();
        } else {
          if (prevDict !== next.dictionary.join('\u0000')) rebuild();
          // The key is not in the signature (nor should it be), so a key fixed
          // in settings left "check failed" up over a provider that now works.
          if (session.badgeKind === 'error') schedule();
        }
      }
    },
    beginExternalEdit(node) {
      if (!session || session.field.node !== node) return;
      session.externalRunning = true;
      clearTimeout(session.timer);
      clearTimeout(session.settleTimer);
      card.hide();
      session.highlighter.clearFlash();
      setBadge('checking');
    },
    endExternalEdit(node, outcome) {
      if (!session || session.field.node !== node) return;
      const active = session;
      active.externalRunning = false;
      active.dirtyWhileChecking = false;
      const fresh = readField(active.field);
      active.lastText = fresh.text;

      const flashSpans: TextSpan[] = [];
      if (outcome?.applied) {
        const rewrittenEnd = outcome.start + outcome.replacement.length;
        // Full grammar proofreading already checked the rewritten sentences;
        // caching them clean avoids immediately spending another live-check
        // request on text ProofKey just corrected. Only sentences wholly inside
        // the rewrite: one the selection cut through has a part the model
        // never saw, and recording it clean hid the error in that part.
        if (outcome.actionId === 'fix-grammar') {
          for (const sentence of segment(fresh.text)) {
            const from = sentence.start + (sentence.text.length - sentence.text.trimStart().length);
            const to = sentence.start + sentence.text.trimEnd().length;
            if (from >= outcome.start && to <= rewrittenEnd && to > from) {
              active.cache.set(sentenceKey(sentence.text), []);
            }
          }
          capMap(active.cache, MAX_CACHE_ENTRIES);
        }

        const changes = diffWords(outcome.original, outcome.replacement);
        if (changes && changes.length > 0) {
          let delta = 0;
          for (const change of changes) {
            const spanStart = outcome.start + change.start + delta;
            const spanEnd = spanStart + change.replacement.length;
            if (spanEnd > spanStart) flashSpans.push({ start: spanStart, end: spanEnd });
            delta += change.replacement.length - (change.end - change.start);
          }
        }
      }

      rebuild(fresh);
      if (flashSpans.length > 0) active.highlighter.flash(flashSpans, fresh.flat);
      // `beginExternalEdit` cancelled whatever check was waiting, and the
      // edit's own input events were ignored, so text left unchecked now (the
      // half of a sentence the selection cut through, a rewrite by any other
      // action) would sit on "waiting" until the next keystroke.
      if (hasUncheckedSentences(active, segment(fresh.text))) schedule();
    },
    destroy() {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('keydown', onReviewKey, true);
      detach();
      card.destroy();
      said.remove();
      badge.remove();
    },
  };
}

/**
 * Scrolls whatever holds `rect` just enough to show it, and returns where it
 * ends up. The new place is worked out rather than measured: an input's
 * underlines follow its scrolling a frame later.
 */
function scrollToRect(node: Element, rect: DOMRect): DOMRect {
  let { x, y } = rect;
  const reveal = (scroller: Element, top: number, bottom: number, left: number, right: number): void => {
    const { scrollTop, scrollLeft } = scroller;
    if (y < top || y + rect.height > bottom) scroller.scrollTop += y + rect.height / 2 - (top + bottom) / 2;
    if (x < left || x + rect.width > right) scroller.scrollLeft += x + rect.width / 2 - (left + right) / 2;
    y -= scroller.scrollTop - scrollTop;
    x -= scroller.scrollLeft - scrollLeft;
  };
  const page = document.scrollingElement;
  for (let el: Element | null = node; el && el !== page; el = el.parentElement ?? hostOf(el)) {
    if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) continue;
    if (el !== node && !/auto|scroll/.test(getComputedStyle(el).overflow)) continue;
    const box = el.getBoundingClientRect();
    reveal(el, box.top, box.bottom, box.left, box.right);
  }
  if (page) reveal(page, 0, window.innerHeight, 0, window.innerWidth);
  return new DOMRect(x, y, rect.width, rect.height);
}

function hostOf(node: Element): Element | null {
  const root = node.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
