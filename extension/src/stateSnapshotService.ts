/**
 * Shared revision-keyed StateSnapshotService for the Extension Host (Audit §4.1 & §15).
 *
 * Ensures refreshAll, sidebar, monitor, notifications, handovers, attach flow,
 * and owner lookups consume ONE validated snapshot per state.json revision instead
 * of repeatedly calling fs.readFileSync + JSON.parse + schema validation.
 */

import * as fs from "fs";
import * as path from "path";
import { StateSnapshot } from "./hubClient";
import { CardRecord, HubState, TaskRecord } from "./types";
import { recordPerfCounter } from "./perfCounters";

export interface StateDerivedIndexes {
  revisionKey: string;
  cardByMember: Map<string, CardRecord>;
  cardById: Map<string, CardRecord>;
  tasksBySession: Map<string, TaskRecord[]>;
  tasksByCard: Map<string, TaskRecord[]>;
  ownerKindByTaskId: Map<string, string>;
}

export class StateSnapshotService {
  private cachedRevKey: string | null = null;
  private cachedSnapshot: StateSnapshot | null = null;
  private cachedIndexes: StateDerivedIndexes | null = null;
  private cachedStatePath: string | null = null;

  constructor(
    private readonly getStateDir: () => string,
    private readonly readRawSnapshot: () => StateSnapshot
  ) {}

  private computeFileRevKey(statePath: string): string | null {
    try {
      const st = fs.statSync(statePath, { bigint: true });
      if (!st.isFile()) {
        return null;
      }
      return `${statePath}|${st.mtimeNs}|${st.size}|${st.ctimeNs}|${st.ino}`;
    } catch {
      return null;
    }
  }

  invalidate(): void {
    this.cachedRevKey = null;
    this.cachedSnapshot = null;
    this.cachedIndexes = null;
  }

  /**
   * Return the cached validated snapshot when state.json's (path, mtimeMs, size, ctimeMs)
   * has not changed; otherwise load and validate once and cache for all consumers.
   */
  getSharedSnapshot(): StateSnapshot {
    const statePath = path.join(this.getStateDir(), "state.json");
    const revKey = this.computeFileRevKey(statePath);
    if (
      revKey !== null &&
      revKey === this.cachedRevKey &&
      statePath === this.cachedStatePath &&
      this.cachedSnapshot !== null
    ) {
      recordPerfCounter("stateSnapshotCacheHits", 1);
      return this.cachedSnapshot;
    }
    const snap = this.readRawSnapshot();
    this.cachedStatePath = statePath;
    this.cachedRevKey = revKey;
    this.cachedSnapshot = snap;
    this.cachedIndexes = null;
    return snap;
  }

  /**
   * Bypass the revision cache for mutating commands that require a guaranteed fresh read.
   */
  readFreshSnapshot(): StateSnapshot {
    const statePath = path.join(this.getStateDir(), "state.json");
    const revKey = this.computeFileRevKey(statePath);
    const snap = this.readRawSnapshot();
    this.cachedStatePath = statePath;
    this.cachedRevKey = revKey;
    this.cachedSnapshot = snap;
    this.cachedIndexes = null;
    return snap;
  }

  /**
   * Build and cache per-revision card/member/task/owner lookup maps once (Audit §4.3 & §15).
   */
  getDerivedIndexes(state?: HubState): StateDerivedIndexes {
    const snap = state ? null : this.getSharedSnapshot();
    const effState = state ?? snap!.state;
    const revKey =
      this.cachedRevKey ??
      `${this.getStateDir()}|${effState.updated_at ?? ""}|${Object.keys(effState.tasks ?? {}).length}`;
    if (
      this.cachedIndexes !== null &&
      this.cachedIndexes.revisionKey === revKey
    ) {
      return this.cachedIndexes;
    }

    const cardByMember = new Map<string, CardRecord>();
    const cardById = new Map<string, CardRecord>();
    for (const card of effState.cards ?? []) {
      if (!card || !card.card_id) {
        continue;
      }
      cardById.set(card.card_id, card);
      for (const m of card.members ?? []) {
        if (m) {
          cardByMember.set(m, card);
        }
      }
    }

    const tasksBySession = new Map<string, TaskRecord[]>();
    const tasksByCard = new Map<string, TaskRecord[]>();
    const ownerKindByTaskId = new Map<string, string>();
    const works = effState.works ?? {};
    const tasks = (effState.tasks ?? {}) as Record<string, TaskRecord | undefined>;
    for (const [tid, task] of Object.entries(tasks)) {
      if (!task) {
        continue;
      }
      const skey = task.session_key || task.parent_session_key;
      if (skey) {
        let arr = tasksBySession.get(skey);
        if (!arr) {
          arr = [];
          tasksBySession.set(skey, arr);
        }
        arr.push(task);
      }
      const cid =
        task.card_id || (skey ? cardByMember.get(skey)?.card_id : undefined);
      if (cid) {
        let arr = tasksByCard.get(cid);
        if (!arr) {
          arr = [];
          tasksByCard.set(cid, arr);
        }
        arr.push(task);
      }
      const wrec = task.work_id ? works[task.work_id] : undefined;
      const oref = wrec?.owner_ref ?? task.owner_ref;
      if (oref && typeof oref.kind === "string") {
        ownerKindByTaskId.set(tid, oref.kind);
      } else if (task.parent_task_id) {
        ownerKindByTaskId.set(tid, "task");
      } else if (task.parent_session_key) {
        ownerKindByTaskId.set(tid, "session");
      } else if (task.card_id) {
        ownerKindByTaskId.set(tid, "card");
      } else {
        ownerKindByTaskId.set(tid, "human");
      }
    }

    const built: StateDerivedIndexes = {
      revisionKey: revKey,
      cardByMember,
      cardById,
      tasksBySession,
      tasksByCard,
      ownerKindByTaskId,
    };
    this.cachedIndexes = built;
    return built;
  }
}
