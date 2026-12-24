import type { HubState, SessionRecord } from "./types";

/** Title sampling period; the CLI swaps its title symbol about once per second while it works. */
export const TITLE_POLL_MS = 400;
/** The symbol must change this often inside the window; one change is just a start or stop. */
const MIN_CHANGES = 2;
const WINDOW_MS = 3_500;

interface TitleTrack {
  symbol: string;
  text: string;
  changes: number[];
}

/** Split "<symbol> title"; the symbol is any run of non-letter, non-digit characters before the space. */
export function splitTitleSymbol(name: string): { symbol: string; text: string } {
  const m = /^([^\p{L}\p{N}\s]{1,3})\s+(.*)$/u.exec(name.trim());
  return m ? { symbol: m[1], text: m[2] } : { symbol: "", text: name.trim() };
}

/**
 * Finds terminals whose CLI is working by its animated title symbol. This also covers turns that the CLI
 * starts itself (a finished background task wakes it), for which no prompt hook fires. It looks for change,
 * not for specific symbols, so a different animation keeps working.
 */
export class TitleActivityTracker {
  private readonly tracks = new Map<string, TitleTrack>();
  private busy: ReadonlySet<string> = new Set<string>();

  getBusyTermIds(): ReadonlySet<string> {
    return this.busy;
  }

  /** Take one sample; returns true when the set of working terminals changed. */
  sample(terminals: Iterable<readonly [string, string]>, nowMs: number): boolean {
    const seen = new Set<string>();
    const next = new Set<string>();
    for (const [termId, name] of terminals) {
      seen.add(termId);
      const { symbol, text } = splitTitleSymbol(name);
      const track = this.tracks.get(termId);
      if (!track || track.text !== text) {
        // New title: keep earlier changes so that a rename mid-turn does not flicker.
        this.tracks.set(termId, { symbol, text, changes: track?.changes ?? [] });
      } else if (track.symbol !== symbol) {
        track.symbol = symbol;
        track.changes.push(nowMs);
      }
      const cur = this.tracks.get(termId)!;
      cur.changes = cur.changes.filter((t) => nowMs - t <= WINDOW_MS);
      if (cur.changes.length >= MIN_CHANGES) {
        next.add(termId);
      }
    }
    for (const id of [...this.tracks.keys()]) {
      if (!seen.has(id)) {
        this.tracks.delete(id);
      }
    }
    const changed =
      next.size !== this.busy.size || [...next].some((id) => !this.busy.has(id));
    if (changed) {
      this.busy = next;
    }
    return changed;
  }
}

/**
 * Display-only copy of the state in which conversations with a working title read as running.
 * Hook states that say more (waiting for approval, closed) win. Never write the result back.
 */
export function withTitleActivity(
  state: HubState,
  busyTermIds: ReadonlySet<string> | undefined
): HubState {
  if (!busyTermIds || busyTermIds.size === 0) {
    return state;
  }
  let sessions: Record<string, SessionRecord> | null = null;
  for (const [key, sess] of Object.entries(state.sessions ?? {})) {
    if (
      !sess ||
      sess.closed ||
      sess.approval_pending ||
      !sess.term_id ||
      !busyTermIds.has(sess.term_id) ||
      (sess.status !== "idle" && sess.status !== "your_turn")
    ) {
      continue;
    }
    sessions = sessions ?? { ...state.sessions };
    sessions[key] = { ...sess, status: "running" };
  }
  return sessions ? { ...state, sessions } : state;
}
