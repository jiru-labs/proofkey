export interface IdleCloseState {
  seqAtStart: number;
  seqNow: number;
  engine: boolean;
  loading: boolean;
  downloading: boolean;
}

/**
 * Whether the idle offscreen document is still safe to close after unloading.
 * If another request entered `serial()` after the idle task was queued, closing
 * would strand that request until the service worker's timeout expires.
 */
export function mayClose(state: IdleCloseState): boolean {
  return state.seqNow === state.seqAtStart && !state.engine && !state.loading && !state.downloading;
}
