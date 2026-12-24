# macOS Port Notes for LordOfAgent (`v0.8.1`)

This document describes the `darwin` platform scaffold implemented in `v0.8.1` and the manual verification steps required on real macOS hardware.

> **Status notice:** All macOS runtime paths were authored on Windows and tested using injected fakes (`DarwinPlatform` with mocked `exec_fn`, `proc_snapshot_fn`, `fs_exists_fn`, and POSIX paths). **Nothing in the macOS runtime path has been verified on real Apple hardware.** Every unverified macOS syscall, AppleScript, `libproc`, CoreGraphics, `pbcopy`, or POSIX launcher boundary is annotated with:
> - `# UNVERIFIED-ON-MAC: <short reason>` in Python files (`core/lordofagent/`)
> - `// UNVERIFIED-ON-MAC: <short reason>` in TypeScript files (`extension/src/`)
>
> Run `grep -rn "UNVERIFIED-ON-MAC:" core/ extension/src/` (or PowerShell `Select-String`) to list every boundary needing live Mac verification.

---

## 0.8.1 Architecture Decisions

1. **External terminal host: iTerm2 ONLY (`Terminal.app` dropped for 0.8.1)**:
   - `TERMINAL_BACKENDS` includes `("vscode", "windowsTerminal", "iterm2")`; `VALID_TERMINAL_HOSTS` includes `"iterm2"`.
   - `get_terminal_backend(host, platform=...)` enforces platform boundaries:
     - `"windowsTerminal"` on non-Windows -> falls back to `"vscode"` with one structured `fallback_warning`.
     - `"iterm2"` on non-macOS -> falls back to `"vscode"` with one structured `fallback_warning`.
     - `"iterm2"` on macOS when `/Applications/iTerm.app` / `~/Applications/iTerm.app` is confirmed missing **before launch** -> falls back to `"vscode"` with one structured `fallback_warning`.
   - `Terminal.app` is intentionally deferred because multi-tab per-card grouping requires System Events GUI scripting (Accessibility prompts) and coarse window/tab indices.

2. **`iterm_session_id` re-enumeration locator (why `select tab id` was rejected)**:
   - In iTerm2's AppleScript dictionary (`iTerm2.sdef`), `tab` exposes `current session`, `index`, and `title`, whereas **`session` owns the unique text `id`** (and one tab can contain multiple split-pane sessions). `select tab id <tid>` is invalid in iTerm2 AppleScript.
   - Note also that AppleScript in iTerm2 is officially marked deprecated in favor of the iTerm2 Python API, so all `osascript` calls are isolated behind `DarwinPlatform` methods for straightforward replacement later.
   - **Never** confuse `iterm_session_id` with any LLM CLI native `session_id` / `session_key`.
   - Terminal record schema persisted in `state["terminals"][term_id]`:
     `{backend: "iterm2", card_id, term_id, launch_id, window_id_hint, iterm_session_id, pid, process_started_at, expected_session_key}`
     (`window_id_hint` is used only as a fast-path hint).
   - **Per-card window reuse**: creating the first terminal for a card serializes window creation; subsequent launches for the same card re-enumerate live iTerm2 sessions, verify at least one open session belonging to that card is still alive, and create a new tab in its live window (otherwise opening a fresh window).
   - **Focus**: re-enumerates all live `windows -> tabs -> sessions` matching `id of s = iterm_session_id`, then calls `select w`, `select t`, `select s`, `activate`. If not found (e.g. closed or after iTerm2 restart), it returns `terminal_not_located` (`"终端未定位"`). It **never** falls back to focusing the active tab, **never** guesses by title, and **never** injects `write text` into any user session.
   - **Capabilities**: `{"prefill": False, "dispose": False, "auto_yield": False}`. Prompt copying uses `pbcopy` only on explicit user action.

3. **Fixed `on run argv` AppleScript + one-time `launch_id` -> POSIX thin launcher (why `pwsh` was rejected for 0.8.1)**:
   - `executors/invoke_codex.ps1` and `executors/invoke_agy.ps1` rely heavily on Windows `kernel32`, NTFS junctions, Windows argument quoting, and `powershell.exe` process chains. Requiring PowerShell 7 (`pwsh`) on macOS would not make background delegation safe or verified without proving registration, single-writer checks, and sandboxing on real macOS hardware.
   - **Interactive sessions** (both VS Code integrated terminal and iTerm2) share the stdlib/POSIX thin launcher `<state_dir>/bin/term_wrapper_<sha8>.sh` (`#!/bin/sh`, `chmod 0o755`), requiring **zero** `pwsh` and **zero** `jq`:
     - AppleScript runs a **fixed** `on run argv` script (`osascript -e ... -- <argv...>`) — arbitrary user commands, titles, and paths are **never** interpolated into AppleScript source.
     - `osascript` passes only the controlled launcher script path + one-time `launch_id` (plus controlled `--state-dir` / `--spec` / `--python`).
     - The POSIX launcher reads `argv`, `cwd`, and `env_overrides` from `<state_dir>/launches/<launch_id>.json` via `"$PYTHON_EXE" -S -c ...`, strips `LORDOFAGENT_UI_AUTH_*`, exports `CLI_HUB_TERM_ID`, `LORDOFAGENT_STATE_DIR`, `LORDOFAGENT_LAUNCH_ID`, prints OSC 0 title, keeps the wrapper alive (`wrapper_pid = $$`), spawns `"$@" & CLI_PID=$!`, registers `--wrapper-pid $$ --cli-pid $CLI_PID` + start timestamps, `wait "$CLI_PID"`, and runs `hub bind close-terminal --expected-shell-pid $$` + `rm -f "$SPEC_PATH"` on exit.
   - **Timeout / unclear launch receipt guard**: if `osascript` times out or returns unparseable/unclear output after launch started, `ITerm2TerminalBackend.launch` inspects `launch_id` in Hub state **before** any retry or fallback and refuses both retry and `vscode` fallback so a second writer can never spawn.
   - **Automation permission denial (`-1743`)**: detected in `osascript` output (`-1743` / `errAEEventNotPermitted` / `Not authorized to send Apple events`), returning structured `automation_permission_denied` naming the requesting app and `System Settings -> Privacy & Security -> Automation` with zero retry loops.
   - **Background delegation on macOS**: `delegate_task` for launchable targets (`codex`, `agy`) explicitly returns `unsupported_platform` on `darwin` until a dedicated macOS executor and sandbox/writer gate are verified on real hardware. (Passive `note_only` / `copy_for_user` notes remain available.)

4. **Platform seams & paths (`core/lordofagent/platform/darwin.py`)**:
   - **Paths**: `~/Library/Application Support/LordOfAgent/{state,runtime,config}`; `default_runtime_dir(lexical=True)` avoids `resolve()`, `exists()`, and `stat()`.
   - **Process liveness (`inspect_process_liveness`)**: `libproc` (`proc_pidinfo(..., PROC_PIDTBSDINFO, ...)`) via lazy `ctypes` with `SZOMB` zombie -> `PROCESS_EXITED`, `ESRCH` -> `PROCESS_EXITED`, `EPERM` -> `PROCESS_UNKNOWN`, `> 1000 ms` start-time drift -> `PROCESS_EXITED`, and BSD `ps -p <pid> -o pid=,ppid=,stat=,lstart=,comm=` fallback (`LC_ALL=C`).
   - **Process map & ancestry**: `ps -axo pid=,ppid=,comm=` recognizing macOS host names (`electron`, `code`, `code helper`, `code helper (plugin)`, `code - insiders`) and POSIX CLI names (`claude`, `codex`, `agy`).
   - **Window attention**: `flash_hwnd_taskbar` returns `False` honestly (macOS does not support per-window taskbar button flashing; Dock bounce is bundle-scoped, ignored when frontmost, and never allowed to steal focus).

---

## First Hour on a Real Mac (给 Mac 贡献者的第一小时)

Run all commands in a clean test environment with `LORDOFAGENT_TEST_MODE=1` and isolated temp directories (`LORDOFAGENT_STATE_DIR`, `LORDOFAGENT_CONFIG_DIR`, `LORDOFAGENT_RUNTIME_DIR`). Never point tests at live user directories or live CLI sessions.

| 顺序 | 操作步骤 | 期望看到 | 不符合时先查 |
|---|---|---|---|
| **1. 版本与词典检查** | 记录 `sw_vers`、CPU 架构 (`uname -m`)、iTerm2 版本、VS Code 版本、`python3 --version`；打开 `/Applications/iTerm.app/Contents/Resources/iTerm2.sdef` 确认脚本词典；运行 `python3 -S core/hub.py doctor --json`。 | 词典中能找到 `window`、`tab`、`session`（含文本 `id`）及 `select`；`hub doctor` 识别 `darwin` 路径（`~/Library/Application Support/LordOfAgent/`）且 `iTerm.app` / `osascript` 检测正常。 | iTerm2 版本过旧或安装位置不在 `/Applications/iTerm.app`；`core/lordofagent/platform/darwin.py` 中的 `find_external_terminal_exe` 与 `doctor` 路径分支。 |
| **2. 含空格与中文目录启动** | 在路径含空格和中文的临时目录，用**无模型假 CLI 脚本**在卡片 A 连续启动两个 iTerm2 会话，并在卡片 B 启动一个会话（注入合法 UI token）。 | 生成 2 个窗口（卡 A 共用 1 窗 2 标签，卡 B 另开 1 窗 1 标签）、3 个独立 `iterm_session_id`、3 个独立 `launch_id`；每次只启动 1 个进程，环境变量含 `CLI_HUB_TERM_ID` 且不含 `LORDOFAGENT_UI_AUTH_*`。 | `osascript`  stdout 返回格式（`\t` 分隔 `wid\ttidx\tsid`）、`term_wrapper_*.sh` 参数与 `cd "$WORK_DIR"`、`register-terminal` 时序与 `struct proc_bsdinfo` 偏移量。 |
| **3. 重排 / 分屏 / 拖窗 / 重启后定位** | 在卡 A 内拖动重排标签、拆出分屏 pane、将标签拖进另一窗口后分别点击定位；然后完全退出并重启 iTerm2，再点击旧会话定位。 | 拖动/分屏/跨窗后均能精确命中原 pane 并 `activate`（无多余新建会话）；重启 iTerm2 后旧 `iterm_session_id` 失效，返回 `terminal_not_located` / `"终端未定位"`，不切到当前标签也不执行 `write text`。 | `_ITERM2_ENUM_SCRIPT` 与 `_ITERM2_FOCUS_SESSION_SCRIPT` 中的 `id of s` 比较、重启后旧 `pid`/`process_started_at` 漂移清理。 |
| **4. 拒权 / 缺失 / 超时三类错误** | 分别测试：(a) 系统设置里关闭 VS Code/Terminal 对 iTerm2 的自动化权限；(b) 将 iTerm2 路径临时改名/传入不存在路径启动；(c) 模拟 `osascript` 超时（如阻塞脚本）。 | 三类错误清晰可区分：(a) 返回 `-1743` + `System Settings -> Privacy & Security -> Automation` 且不循环重试；(b) 仅启动前确认缺失时警告一次并降级 `vscode`；(c) 超时先查 `launch_id` 登记状态，禁止重跑或降级产生第二个写者。 | `parse_applescript_error` 对本机 `osascript` 语言/stderr 匹配、`find_external_terminal_exe` 预检查、`check_launch_id_registered` 逻辑。 |
| **5. 假 Hook 回放、回收与单写者** | 用假 CLI `.sh` 触发 `UserPromptSubmit` / `Stop` hook、校验 `CLI_HUB_TERM_ID` 绑定、测试 `EPERM` 不可见进程回收、关闭终端触发 `close-terminal` 及待恢复会话核对。 | 错误会话不领取 staged batch；`EPERM` (`PROCESS_UNKNOWN`) 进程不被 `reap_dead_terminals` 误回收；退出后 `spec` 文件删除、终端标记 `closed`、`cli_exited_in_terminal` 与 `request_handover` (`manual_exit_required=True`) 状态一致。 | `binding.py` / `tasks.py` / `hook_runtime.py` 中非 Windows liveness 分支、`libproc` 与 `ps -p` 回退解析精度。 |
| **6. 提交脱敏验证报告** | 汇总全部测试结果并脱敏提交（去除本机用户名、个人路径、真实邮箱及真实会话内容）。 | 逐项标明 通过 / 失败 / 未测；附 macOS/iTerm2/Python 版本、最小复现 `argv`、期望与实际输出。**后台委派（`delegate`）在角色/沙箱/单写者未于实机证明前继续保持 `unsupported`。** | 运行 `grep -rn "UNVERIFIED-ON-MAC:" core/ extension/src/` 核对仍未覆盖的边界清单。 |
