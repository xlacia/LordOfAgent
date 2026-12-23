import * as fs from "fs";
import * as vscode from "vscode";
import { recordPerfCounter } from "./perfCounters";
import { HubState, SessionRecord, TaskRecord } from "./types";
import { getCanonicalCliLabel, sanitizeSecondaryModelDisplay } from "./viewModel";

export const LOA_READONLY_SCHEME = "loa-readonly";
const MAX_READONLY_BYTES = 1024 * 1024;
const MAX_CLOSED_RECENT_CACHE_BYTES = 4 * 1024 * 1024;

export class LoaReadOnlyContentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly openContents = new Map<string, string>();
  private readonly recentClosed = new Map<string, { text: string; bytes: number }>();
  private recentClosedBytes = 0;
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly closeSub: vscode.Disposable | null;

  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor() {
    this.closeSub =
      typeof vscode.workspace?.onDidCloseTextDocument === "function"
        ? vscode.workspace.onDidCloseTextDocument((doc) => {
            if (doc?.uri?.scheme === LOA_READONLY_SCHEME) {
              this.releaseDocument(doc.uri.toString());
            }
          })
        : null;
  }

  setContent(uriOrKey: vscode.Uri | string, text: string): void {
    const key = typeof uriOrKey === "string" ? uriOrKey : uriOrKey.toString();
    const prevClosed = this.recentClosed.get(key);
    if (prevClosed) {
      this.recentClosedBytes = Math.max(0, this.recentClosedBytes - prevClosed.bytes);
      this.recentClosed.delete(key);
    }
    this.openContents.set(key, text);
    recordPerfCounter("readonlyDocsCached", 1);
    if (typeof uriOrKey !== "string") {
      this.onDidChangeEmitter.fire(uriOrKey);
    } else if (typeof vscode.Uri?.parse === "function") {
      try {
        this.onDidChangeEmitter.fire(vscode.Uri.parse(uriOrKey));
      } catch {
        // Ignore URI parse failure in minimal mocks.
      }
    }
  }

  /**
   * Release open document content on close into a strictly byte-bounded recent cache (Audit §18.1).
   */
  releaseDocument(uriOrKey: vscode.Uri | string): void {
    const key = typeof uriOrKey === "string" ? uriOrKey : uriOrKey.toString();
    const text = this.openContents.get(key);
    if (text === undefined) {
      return;
    }
    this.openContents.delete(key);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_CLOSED_RECENT_CACHE_BYTES) {
      recordPerfCounter("readonlyDocsEvicted", 1);
      return;
    }
    this.recentClosed.set(key, { text, bytes });
    this.recentClosedBytes += bytes;
    while (this.recentClosedBytes > MAX_CLOSED_RECENT_CACHE_BYTES && this.recentClosed.size > 0) {
      const oldestKey = this.recentClosed.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.recentClosed.get(oldestKey);
      this.recentClosed.delete(oldestKey);
      if (oldest) {
        this.recentClosedBytes = Math.max(0, this.recentClosedBytes - oldest.bytes);
      }
      recordPerfCounter("readonlyDocsEvicted", 1);
    }
  }

  getCachedDocumentCount(): number {
    return this.openContents.size + this.recentClosed.size;
  }

  getCachedBytesEstimate(): number {
    let total = this.recentClosedBytes;
    for (const v of this.openContents.values()) {
      total += Buffer.byteLength(v, "utf8");
    }
    return total;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const key = uri.toString();
    const open = this.openContents.get(key);
    if (open !== undefined) {
      return open;
    }
    const closed = this.recentClosed.get(key);
    return closed ? closed.text : "";
  }

  dispose(): void {
    this.closeSub?.dispose();
    this.openContents.clear();
    this.recentClosed.clear();
    this.recentClosedBytes = 0;
    this.onDidChangeEmitter.dispose();
  }
}

async function readExistingTextFileAsync(
  filePath: string | null | undefined
): Promise<string | null> {
  const clean = typeof filePath === "string" ? filePath.trim() : "";
  if (!clean) {
    return null;
  }
  try {
    const st = await fs.promises.stat(clean);
    if (!st.isFile()) {
      return null;
    }
    if (st.size === 0) {
      return "";
    }
    if (st.size <= MAX_READONLY_BYTES) {
      const raw = await fs.promises.readFile(clean, "utf8");
      return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    }
    const fh = await fs.promises.open(clean, "r");
    try {
      const start = Math.max(0, st.size - MAX_READONLY_BYTES);
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      return `[文件较大，仅展示末尾 1 MiB；完整路径：${clean}]\n\n${buf
        .subarray(0, bytesRead)
        .toString("utf8")}`;
    } finally {
      await fh.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function readExistingTextFile(
  filePath: string | null | undefined
): string | null {
  const clean = typeof filePath === "string" ? filePath.trim() : "";
  if (!clean) {
    return null;
  }
  try {
    const st = fs.statSync(clean);
    if (!st.isFile()) {
      return null;
    }
    if (st.size === 0) {
      return "";
    }
    if (st.size <= MAX_READONLY_BYTES) {
      const raw = fs.readFileSync(clean, "utf8");
      return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    }
    const fd = fs.openSync(clean, "r");
    try {
      const start = Math.max(0, st.size - MAX_READONLY_BYTES);
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return `[文件较大，仅展示末尾 1 MiB；完整路径：${clean}]\n\n${buf.toString("utf8")}`;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function findLinkedSessionForTask(
  task: TaskRecord,
  state: HubState
): SessionRecord | null {
  if (task.session_key && state.sessions[task.session_key]) {
    return state.sessions[task.session_key];
  }
  for (const sess of Object.values(state.sessions)) {
    if (!sess) {
      continue;
    }
    if (sess.task_id && sess.task_id === task.task_id) {
      return sess;
    }
    if (
      task.native_session_id &&
      sess.cli === task.cli &&
      sess.session_id === task.native_session_id
    ) {
      return sess;
    }
  }
  return null;
}

export function formatTaskReadOnlySummary(task: TaskRecord): string {
  const cliName = getCanonicalCliLabel(task.cli);
  const concreteModel = sanitizeSecondaryModelDisplay(task.model);
  const lines: string[] = [
    `# 后台任务：${task.title || task.task_id}`,
    "",
    `- task_id: ${task.task_id}`,
    `- status: ${task.status}`,
    `- cli: ${cliName}`,
    `- model: ${concreteModel || "-"}`,
    `- role: ${task.role || "worker"}`,
  ];
  if (task.handoff_target_key) {
    lines.push(`- handoff_target: ${task.handoff_target_key}`);
  }
  if (task.session_key) {
    lines.push(`- session_key: ${task.session_key}`);
  }
  if (task.result_path) {
    lines.push(`- result_path: ${task.result_path}`);
  }
  if (task.log_path) {
    lines.push(`- log_path: ${task.log_path}`);
  }
  if (task.error_reason) {
    lines.push("", "## 错误原因", "", task.error_reason);
  }
  if (task.last_message_excerpt) {
    lines.push("", "## 最新输出摘要", "", task.last_message_excerpt);
  } else if (!task.error_reason) {
    lines.push("", "暂无输出摘要或日志文件内容。");
  }
  return lines.join("\n") + "\n";
}

export function buildTaskReadOnlyContent(
  task: TaskRecord,
  state: HubState,
  options?: { preferResult?: boolean }
): string {
  if (options?.preferResult) {
    const resultText = readExistingTextFile(task.result_path);
    if (resultText !== null && resultText.length > 0) {
      return resultText;
    }
  }

  const logText = readExistingTextFile(task.log_path);
  if (logText !== null && logText.length > 0) {
    return logText;
  }

  const linkedSess = findLinkedSessionForTask(task, state);
  const transcriptText = readExistingTextFile(linkedSess?.transcript_path);
  if (transcriptText !== null && transcriptText.length > 0) {
    return transcriptText;
  }

  return formatTaskReadOnlySummary(task);
}

export function readTaskBriefContent(task: TaskRecord): string {
  const briefText = readExistingTextFile(task.brief_path);
  if (briefText !== null && briefText.length > 0) {
    return briefText;
  }
  if (
    typeof task.last_message_excerpt === "string" &&
    task.last_message_excerpt.length > 0
  ) {
    return task.last_message_excerpt;
  }
  return formatTaskReadOnlySummary(task);
}

async function openReadOnlyDocument(
  content: string,
  opts: {
    taskId: string;
    suffix: string;
    language: string;
    provider?: LoaReadOnlyContentProvider | null;
  }
): Promise<void> {
  const provider = opts.provider ?? null;
  if (
    provider &&
    typeof vscode.Uri?.parse === "function" &&
    typeof vscode.workspace?.registerTextDocumentContentProvider === "function"
  ) {
    const safeId = encodeURIComponent(opts.taskId || "task");
    const uri = vscode.Uri.parse(
      `${LOA_READONLY_SCHEME}://task/${safeId}/${opts.suffix}`
    );
    provider.setContent(uri, content);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
    return;
  }

  const doc = await vscode.workspace.openTextDocument({
    language: opts.language,
    content,
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

export async function buildTaskReadOnlyContentAsync(
  task: TaskRecord,
  state: HubState,
  options?: { preferResult?: boolean }
): Promise<string> {
  if (options?.preferResult) {
    const resultText = await readExistingTextFileAsync(task.result_path);
    if (resultText !== null && resultText.length > 0) {
      return resultText;
    }
  }
  const logText = await readExistingTextFileAsync(task.log_path);
  if (logText !== null && logText.length > 0) {
    return logText;
  }
  const linkedSess = findLinkedSessionForTask(task, state);
  const transcriptText = await readExistingTextFileAsync(
    linkedSess?.transcript_path
  );
  if (transcriptText !== null && transcriptText.length > 0) {
    return transcriptText;
  }
  return formatTaskReadOnlySummary(task);
}

export async function readTaskBriefContentAsync(task: TaskRecord): Promise<string> {
  const briefText = await readExistingTextFileAsync(task.brief_path);
  if (briefText !== null && briefText.length > 0) {
    return briefText;
  }
  if (
    typeof task.last_message_excerpt === "string" &&
    task.last_message_excerpt.length > 0
  ) {
    return task.last_message_excerpt;
  }
  return formatTaskReadOnlySummary(task);
}

export async function openTaskOutputReadOnly(
  task: TaskRecord,
  state: HubState,
  options?: {
    provider?: LoaReadOnlyContentProvider | null;
    preferResult?: boolean;
  }
): Promise<void> {
  const content = await buildTaskReadOnlyContentAsync(task, state, {
    preferResult: options?.preferResult,
  });
  await openReadOnlyDocument(content, {
    taskId: task.task_id,
    suffix: options?.preferResult ? "result.md" : "live.log",
    language: options?.preferResult ? "markdown" : "log",
    provider: options?.provider,
  });
}

export async function openTaskBriefReadOnly(
  task: TaskRecord,
  options?: {
    provider?: LoaReadOnlyContentProvider | null;
  }
): Promise<string> {
  const content = await readTaskBriefContentAsync(task);
  await openReadOnlyDocument(content, {
    taskId: task.task_id,
    suffix: "brief.md",
    language: "markdown",
    provider: options?.provider,
  });
  return content;
}
