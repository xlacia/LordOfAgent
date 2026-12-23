import { EventEmitter } from "events";
import { HubClient } from "./hubClient";
import { HubState } from "./types";
import { isTaskUserOwned } from "./viewModel";

export interface UnreadStoreDisposable {
  dispose(): void;
}

/**
 * Shared persistent unread store backed by Core state (`state.unread_task_ids`)
 * with a lightweight serialized optimistic overlay so UI updates immediately
 * and stays consistent across extension windows and restarts.
 */
export class TaskUnreadStore {
  private seq = 0;
  private readonly pending = new Map<
    string,
    { unread: boolean; seq: number }
  >();
  private persistQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly emitter = new EventEmitter();

  constructor(private readonly hubClient: HubClient) {}

  onDidChange(listener: () => void): UnreadStoreDisposable {
    this.emitter.on("change", listener);
    return {
      dispose: () => {
        this.emitter.off("change", listener);
      },
    };
  }

  private emitChange(): void {
    if (!this.disposed) {
      this.emitter.emit("change");
    }
  }

  getUnreadTaskIds(state?: HubState): string[] {
    let effectiveState = state;
    if (!effectiveState) {
      try {
        effectiveState = this.hubClient.readSnapshot().state;
      } catch {
        effectiveState = undefined;
      }
    }
    const result = new Set<string>();
    const baseList = effectiveState?.unread_task_ids;
    if (Array.isArray(baseList)) {
      for (const rawTid of baseList) {
        if (typeof rawTid === "string" && rawTid.trim()) {
          result.add(rawTid.trim());
        }
      }
    }
    for (const [tid, entry] of this.pending.entries()) {
      if (entry.unread) {
        result.add(tid);
      } else {
        result.delete(tid);
      }
    }
    if (effectiveState) {
      const tasks = effectiveState.tasks ?? {};
      const works = effectiveState.works ?? {};
      for (const tid of Array.from(result)) {
        const known = Boolean(tasks[tid] || works[tid]);
        if (known && !isTaskUserOwned(effectiveState, tid)) {
          result.delete(tid);
          const pendingEntry = this.pending.get(tid);
          if (pendingEntry?.unread) {
            this.pending.delete(tid);
          }
        }
      }
    }
    return Array.from(result);
  }

  async markRead(
    taskId: string,
    options?: { skipRemote?: boolean; silent?: boolean }
  ): Promise<void> {
    const tid = typeof taskId === "string" ? taskId.trim() : "";
    if (!tid || this.disposed) {
      return;
    }

    const beforeUnread = this.getUnreadTaskIds().includes(tid);
    const mySeq = ++this.seq;
    this.pending.set(tid, { unread: false, seq: mySeq });
    if (beforeUnread && !options?.silent) {
      this.emitChange();
    }

    const run = this.persistQueue.then(async () => {
      if (this.disposed) {
        return;
      }
      const curBefore = this.pending.get(tid);
      if (!curBefore || curBefore.seq !== mySeq) {
        return;
      }
      if (!options?.skipRemote) {
        const fn = (this.hubClient as Partial<HubClient>).taskMarkRead;
        if (typeof fn === "function") {
          try {
            await fn.call(this.hubClient, tid);
          } catch {
            // Keep optimistic overlay when running against mocked HubClient / missing state file.
          }
        }
      }
      const curAfter = this.pending.get(tid);
      if (curAfter && curAfter.seq === mySeq) {
        try {
          const snap = this.hubClient.readSnapshot();
          if (
            !snap.corrupt &&
            !(snap.state.unread_task_ids ?? []).includes(tid)
          ) {
            this.pending.delete(tid);
          }
        } catch {
          // Keep optimistic overlay if snapshot cannot be read.
        }
      }
    });
    this.persistQueue = run.catch(() => undefined);
    await run;
  }

  markUnread(
    taskIds: readonly string[],
    options?: { state?: HubState; silent?: boolean }
  ): Promise<void> {
    if (this.disposed || !Array.isArray(taskIds) || taskIds.length === 0) {
      return Promise.resolve();
    }
    let snap = options?.state;
    if (!snap) {
      try {
        snap = this.hubClient.readSnapshot().state;
      } catch {
        snap = undefined;
      }
    }
    const diskUnread = new Set<string>(
      (snap?.unread_task_ids ?? [])
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.trim())
        .filter(Boolean)
    );

    const toPersist: Array<{ tid: string; seq: number }> = [];
    let changed = false;

    for (const rawTid of taskIds) {
      const tid = typeof rawTid === "string" ? rawTid.trim() : "";
      if (!tid) {
        continue;
      }
      if (
        snap &&
        (snap.tasks?.[tid] || snap.works?.[tid]) &&
        !isTaskUserOwned(snap, tid)
      ) {
        continue;
      }
      const curPending = this.pending.get(tid);
      if (curPending?.unread === true) {
        continue;
      }
      if (diskUnread.has(tid) && curPending?.unread !== false) {
        continue;
      }
      const mySeq = ++this.seq;
      this.pending.set(tid, { unread: true, seq: mySeq });
      changed = true;
      if (snap?.tasks && snap.tasks[tid]) {
        toPersist.push({ tid, seq: mySeq });
      }
    }

    if (changed && !options?.silent) {
      this.emitChange();
    }

    if (toPersist.length === 0) {
      return Promise.resolve();
    }

    const run = this.persistQueue.then(async () => {
      for (const { tid, seq } of toPersist) {
        if (this.disposed) {
          return;
        }
        const curBefore = this.pending.get(tid);
        if (!curBefore || curBefore.seq !== seq) {
          continue;
        }
        const fn = (this.hubClient as Partial<HubClient>).taskMarkUnread;
        if (typeof fn === "function") {
          try {
            await fn.call(this.hubClient, tid);
          } catch {
            // Keep optimistic overlay when running against mocked HubClient / missing state file.
          }
        }
        const curAfter = this.pending.get(tid);
        if (curAfter && curAfter.seq === seq) {
          try {
            const latest = this.hubClient.readSnapshot();
            if (
              !latest.corrupt &&
              (latest.state.unread_task_ids ?? []).includes(tid)
            ) {
              this.pending.delete(tid);
            }
          } catch {
            // Keep optimistic overlay if snapshot cannot be read.
          }
        }
      }
    });
    this.persistQueue = run.catch(() => undefined);
    return run;
  }

  async flush(): Promise<void> {
    await this.persistQueue;
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.emitter.removeAllListeners();
  }
}
