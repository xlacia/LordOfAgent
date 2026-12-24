# LordOfAgent

[English](README.md) | 简体中文

**LordOfAgent（LoA）** 是一个本地优先的 VS Code 扩展与零第三方依赖 Python 运行时，用于在同一工作区内协调 **Claude Code**、**Codex CLI** 与 **Antigravity（`agy`）** 的交互对话、只读交接、后台委派和多方圆桌讨论。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Docs/images/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="Docs/images/hero-light.png">
    <img src="Docs/images/hero-dark.png" alt="LordOfAgent 侧栏与监视窗并排视图" width="850">
  </picture>
  <br>
  <sub>默认「总谱」风格下的侧栏与监视窗。图中卡片、对话、任务与额度均为虚构示例数据。</sub>
</p>

**当前状态**：公开预览版（`0.9.3`），以 Windows 为主（macOS 为实验性支持）。扩展界面目前为中文，命令行、文档与日志为英文。

## 解决什么问题

同时开多个编程 CLI 时，常见问题是在终端之间来回粘贴回答、手动请一个代理复核另一个的结果，以及后台任务一多就分不清归属和超时状态。LoA 保留各 CLI 原生终端界面，在 VS Code 集成终端之上加一层轻量协调能力：

- **任务卡片**：把同一事项相关的多端对话、后台任务、Commander 与圆桌归在一处。
- **待附交接**：把一个对话里的最近问答以只读上下文暂存到另一对话的下一条输入中，不向终端直接注入按键。
- **后台委派**：启动脱离终端的 Codex 或 `agy` worker 与 Commander（支持 `--isolate` 独立工作区副本），跟踪超时、追问与运行中留言。
- **多方圆桌**：由主持人组织盲审首轮、交叉复核与命题表决，最终沉淀一致结论或明确记录保留意见。

已安装任意子集即可直接使用，即使机器上只有一个受支持的 CLI 也能正常运行。

## 核心界面与功能

### 侧栏、卡片 `＋` 菜单与拖拽交接

侧栏按卡片列出所有活跃对话、派出的 Commander 与 worker、近期交接回执以及底部的自由 CLI 快捷入口。点卡片右上角 `＋` 可新建终端、加入已有对话、发起委派或创建圆桌；把一条对话拖到另一条对话或顶部投放区即可暂存最近一轮问答（也可按 `Ctrl+Alt+H` 挑选轮次并附带文件）。

<p align="center">
  <img src="Docs/images/sidebar.png" alt="LordOfAgent 侧栏视图" width="340">
  <br>
  <sub>侧栏视图：两张示例卡片、对话状态、Commander/worker 任务树与近期交接回执（虚构示例数据）。</sub>
</p>

<table align="center">
  <tr>
    <td align="center" valign="top">
      <img src="Docs/images/card-menu.png" alt="卡片加号菜单" width="350">
      <br><sub>卡片 <code>＋</code> 菜单：新建各 CLI 终端、加入已有对话、委派任务或发起圆桌（虚构示例数据）。</sub>
    </td>
    <td align="center" valign="top">
      <img src="Docs/images/drag-handover.png" alt="侧栏拖拽交接" width="350">
      <br><sub>拖拽对话时自动高亮可投放目标，松手即暂存最新一轮问答（虚构示例数据）。</sub>
    </td>
  </tr>
</table>

### 共用时间轴监视窗

运行 `LordOfAgent: 打开监视窗` 可将所有对话、Commander、worker 与圆桌放到同一条时间轴（3 / 8 / 24 小时）上，同屏查看用量曲线、套餐额度进度、超时提醒和置顶待处理项。设置中也可切换为单列 **紧凑** 风格。

<p align="center">
  <img src="Docs/images/monitor.png" alt="LordOfAgent 监视窗" width="680">
  <br>
  <sub>监视窗：置顶待处理提醒、7 天/5 小时额度条、用量曲线、Commander 与 worker 时间块及圆桌行（虚构示例数据）。</sub>
</p>

### 原地查看说了什么

单击任意对话、后台任务或圆桌即可原地展开最近提问、回复摘要、待决问题或进展日志。摘要由固定规则从本地记录提取，不发起额外模型调用；双击对话可直接跳到对应终端窗口。

<p align="center">
  <img src="Docs/images/detail-reply.png" alt="展开对话查看最新回复与待决问题" width="680">
  <br>
  <sub>单击展开对话：显示待决问题、本轮问答与上一轮记录，均按本地规则提取（虚构示例数据）。</sub>
</p>

### 多方圆桌讨论

`hub roundtable` 支持主持人与多位评审者进行盲审首轮和逐轮复核。展开圆桌可同轴查看三个 CLI 的用量曲线、各轮立场及最终结论与保留意见；实验产物保存在密封文件中，按路径、SHA-256 与简短摘要引用进入轮次材料。

<p align="center">
  <img src="Docs/images/roundtable.png" alt="展开圆桌显示三端用量曲线与结论" width="680">
  <br>
  <sub>展开圆桌：叠加显示 Claude、Codex 与 agy 三条用量曲线、各轮立场及含 1 项保留意见的结论列表（虚构示例数据）。</sub>
</p>

## 安装步骤

运行环境需要 **Windows 10 / 11**（macOS 实验性支持）、**VS Code `^1.90.0`**、**Python `>= 3.11`**（仅使用标准库，零 `pip` 依赖）以及至少一个受支持的 CLI；使用后台 Codex 委派时另需 **Node.js `>= 18`**。

1. 前往 [GitHub Releases](https://github.com/xlacia/LordOfAgent/releases) 下载 `lordofagent-0.9.3.vsix`。
2. 在 VS Code 中打开 **扩展 (Extensions)** 视图 → 点击右上角 `...` → **从 VSIX 安装… (Install from VSIX...)** → 选择下载的 VSIX 文件。
3. 首次激活时，LoA 会校验 Python `>= 3.11` 并将内置运行时部署到 `%LOCALAPPDATA%\LordOfAgent\runtime\`（macOS 为 `~/Library/Application Support/LordOfAgent/runtime/`）。

如需从源码打包（需 `Node.js >= 22`），见 [参考手册 · 从源码构建](Docs/REFERENCE.md#build-from-source)。

## 首次使用

1. **查看就绪状态**：创建首张卡片前，空侧栏会列出 Python/核心状态、检测到的 CLI 及快捷入口。若初始缺少 Python `>= 3.11`，在 `lordOfAgent.pythonPath` 配置正确路径后会自动完成部署并上线，无需重载窗口。
2. **运行环境诊断**：在命令面板执行 `LordOfAgent: 环境与版本诊断 (doctor)`，检查交互终端、Hooks、后台委派与用量统计的就绪情况。
3. **预览并应用 Hooks**：执行 `LordOfAgent: 应用 Hooks（备份后写入）`（或在 **设置 → Hooks 与诊断** 中操作），确认完整 diff 后再写入；原有配置会自动备份并保留第三方 Hooks。Codex 用户需在交互式 Codex 终端中运行一次 `/hooks` 信任已安装项。
4. **按需安装技能模板**：运行 `LordOfAgent: 安装通用技能模板 (skills)` 可向 `~/.agents/skills` 补充缺失模板（`commander`、`delegate-to-others`、`read-conversation`、`roundtable`），不覆盖已有本地文件。

## 账号、隐私与边界

- **仅使用官方接口**：LoA 只通过各 CLI 官方终端、Hooks、本地会话文件与自身命令行交互，不代理或转发模型流量，也不复用或发送登录凭证。
- **绝不自动启动 Claude Code**：后台委派配置中 `claude` 默认为 `note_only`（`neverLaunch: true`），LoA 只跟踪你主动打开的 Claude 终端。
- **默认本地存放**：配置、状态、运行时与任务日志均保存在 git 仓库外的 `%LOCALAPPDATA%\LordOfAgent\`。全新安装默认仅记录受管会话、`telemetry = false`，且不在 CLI 会话目录下做大范围递归扫描。
- **极简联网范围**：除你使用的官方 CLI 外，唯一可选外联是在开启 `pricing.autoFetchLiteLLM` 时按需拉取公开的 LiteLLM 模型价格表。
- **独立开源项目**：LordOfAgent 与 Anthropic、OpenAI 或 Google 均无隶属或合作关系。

完整权限矩阵、读写文件清单、保留策略与逐文件校验清理方式见 [Docs/REFERENCE.md](Docs/REFERENCE.md)。

## 当前限制

- **公开预览，Windows 优先**：macOS 仍属实验阶段（交互终端、卡片、Hooks、交接、监视窗与清理可用；`0.9.3` 暂不支持 macOS 后台委派、外部终端宿主与进程树检查）。
- **界面为中文**：侧栏、监视窗与设置项界面目前为中文，命令行参数、文档与日志为英文。
- **仅限 VS Code 集成终端**：`0.9.3` 只创建 VS Code 集成终端，不再启动外部 Windows Terminal 或 iTerm2。
- **同用户信任边界**：`config/policy.json` 用于约束 Hub 通道上的跨代理调用；各代理共享当前操作系统用户权限，运行不可信代码时请使用独立系统账户、容器或虚拟机。

## 相关文档与协议

- [详细参考手册（权限、隐私、存储、清理与限制）](Docs/REFERENCE.md) · [扩展使用说明](extension/README.md) · [状态结构说明](Docs/STATE_SCHEMA.md) · [更新日志](CHANGELOG.md)
- 基于 [MIT License](LICENSE) 发布。
