import type { PopupState } from '../core/messages';

/**
 * What a new popup state needs redrawn. The popup refreshes on every write to
 * the usage record, which a live check in the tab makes on each request;
 * rebuilding everything then closed the provider list the user had open, took
 * focus off it and had a screen reader read the whole popup again. So: nothing
 * when the state is the same, only the usage and error lines when only they
 * moved, and everything otherwise.
 */
export function popupChange(previous: PopupState | null, next: PopupState): 'none' | 'usage' | 'full' {
  if (!previous) return 'full';
  if (JSON.stringify(previous) === JSON.stringify(next)) return 'none';
  const rest = (state: PopupState) => JSON.stringify({ ...state, usage: null });
  return rest(previous) === rest(next) ? 'usage' : 'full';
}
