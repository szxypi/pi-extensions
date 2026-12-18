# pi-extensions

[pi coding agent](https://pi.dev) 的小扩展合集。一个仓库就是一个 pi 包，每个扩展放在 `extensions/<名称>/index.ts`，安装后自动加载。

## 安装

```bash
pi install git:github.com/szxypi/pi-extensions
```

只加载其中几个，可以在 `~/.pi/agent/settings.json` 里用过滤写法：

```json
{ "source": "git:github.com/szxypi/pi-extensions", "extensions": ["extensions/session-autoname/index.ts"] }
```

## 扩展

### session-autoname 会话自动命名

pi 默认不会给会话起名。这个扩展在后台把第一条请求发给模型，生成短标题后调用 `pi.setSessionName()`，`/resume` 列表、状态栏和终端标题都会显示它。

- 每个会话只跑一次，和第一轮对话并行，不拖慢主流程。
- 不覆盖 `/name`、`--name` 或其他扩展设置的名称。
- 模型调用失败时，用请求的第一行做标题。
- print/json 模式和 pi-subagents 子进程里不运行。
- `/autoname` 重新生成标题，`/autoname status` 查看配置。

配置文件 `~/.pi/agent/session-autoname.json`（都可省略）：

```json
{ "enabled": true, "model": "provider/model-id", "maxLength": 40, "timeoutMs": 20000 }
```

`model` 默认用当前会话的模型，换成小而快的模型更省。第一条请求（最多 2000 字）会发给这个模型。

### terminal-status 终端状态

参考 Claude Code，把 pi 的运行状态显示在终端标签页上。

| 状态 | 标签标题 | OSC 9;4（Windows Terminal 标签进度环和任务栏） |
|---|---|---|
| 运行中 | `◐`/`◑` 每 960 ms 切换 | 不定进度 |
| 等你确认（对话框） | `⏸` | 警告（黄） |
| 完成 | `✓`，按任意键后恢复 | 清除 |
| 出错 | `✗`，按任意键后恢复 | 错误（红） |
| 空闲 | `✳` | 清除 |

标题格式是 `<图标> <会话名> · <目录名>`。

pi 本身已经支持 [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)，终端回应支持查询后（Ghostty 等）就会上报这些状态。Windows Terminal 目前还不支持 OSC 7501，所以这个扩展用 OSC 9;4 和标题把同样的状态显示出来。

- OSC 9;4 默认只在能显示的终端上开启：Windows Terminal（`WT_SESSION`，WSL 里也有）、ConEmu、Ghostty ≥ 1.2、iTerm2 ≥ 3.6.6；tmux/screen/zellij 里跳过。如果开了 pi 自带的 `terminal.showTerminalProgress`，OSC 9;4 交给 pi，扩展不重复写。
- `/terminal-status` 查看检测结果。

配置文件 `~/.pi/agent/terminal-status.json`：`{ "progress": "auto" | "on" | "off", "title": true }`。设置 `PI_TERMINAL_STATUS=0` 关闭扩展。

### image-paste 粘贴图片占位符

粘贴剪贴板图片时，输入框显示 `[Image #1]`，效果与 Claude Code 相同。

- 用 `Ctrl+V` 读取剪贴板（Windows 原生终端为 `Alt+V`）。读取沿用 pi 自带的实现，WSL 下依次尝试 wl-paste 和 PowerShell。
- 输入框不再显示临时文件路径，改显示 `[Image #N]`。退格和方向键把占位符当成一个整体处理。
- 提交时，图片作为附件发给模型，占位符保留在消息文本里。
- bash 模式（`!` 开头）保留临时文件路径，因为文本会作为 shell 命令执行。
- 清空输入后，编号从 1 重新开始。
- 从历史记录召回的占位符不再带图。
- 设置 `PI_IMAGE_PASTE=0` 关闭扩展。

### claude-synced-skills Claude 同步技能去重

Claude Code 把 claude.ai 的技能同步到 `~/.claude/skills/synced/<桶ID>/`，每个 claude.ai 账号一个桶。多个账号同时同步时，同一个技能会出现在多个桶里，版本各不相同。pi 会扫描整棵目录，对每个重名技能打印一行 `[Skill warnings] ... collision`，并按桶目录的字母序取第一个，常常是旧版本。

这个扩展替换了这次扫描。它在 `resources_discover`（启动和 `/reload`）时读取每个桶的 `manifest.json`，每个技能名只返回一个 `SKILL.md` 文件路径。不需要人工维护桶 ID，新桶在下次启动或 `/reload` 时自动生效。

- 选 `updatedAt` 最新的一份。相同时，选桶 `lastUpdated` 大的；再相同时，选桶目录名大的。
- manifest 列出但 `SKILL.md` 不存在的条目会跳过，所以正在同步的桶不会遮住技能。manifest 缺失或损坏的桶整体跳过。
- 默认跳过的技能（它们依赖 pi 没有的 claude.ai 连接器或记忆工具）：`skill-creator`、`docs`、`google-workspace`、`import-memory`、`morning`、`setup-writing-style`。

必须配合忽略规则使用。在 `~/.claude/skills/.gitignore` 里加一行，让 pi 自己的扫描跳过这棵目录：

```
/synced/
```

没有这一行，pi 仍会加载整棵目录，碰撞告警不会消失。Claude Code 不读这个文件。

配置文件 `~/.pi/agent/claude-synced-skills.json`（可省略）。`skip` 会替换默认跳过列表，空数组表示全部加载。JSON 损坏或类型错误时，使用默认列表。

```json
{ "skip": ["skill-creator", "docs"] }
```

### gateway-models 网关模型过滤

pi 的 `models.json` 没有从网关自动发现模型的选项。这个扩展为一个 provider 注册 `refreshModels` hook。hook 从 `models.json` 读取该 provider 的模型，请求 `<baseUrl>/models`，只保留网关仍列出的模型。网关下线的模型会从模型列表中消失。

- 模型元数据（上下文窗口、思考等级、模型级 `api`）仍保存在 `models.json`。OpenAI 风格的 `/models` 响应只有 `id`、`created` 和 `owned_by`。
- 请求失败、超时（8 秒）或响应格式异常时，返回 `models.json` 的原列表。过滤后为空时也返回原列表，所以网关故障不会删光所有模型。
- 如果 `models.json` 中该 provider 没有 `baseUrl` 或 `models`，扩展不做任何事。

配置文件 `~/.pi/agent/gateway-models.json`（可省略）：

```json
{ "provider": "cpamc", "includeUnknown": false }
```

`provider` 默认是 `cpamc`。`includeUnknown: true` 会把 `models.json` 未列出的网关模型加进来，并使用默认值（文本输入、128000 上下文、16384 输出 token、不开思考）。image、tts、voice 类模型的 id 会跳过。

### tool-reliability 工具可靠性

拦截重复且参数相同的工具失败，并帮助模型从工具错误中恢复。

- 按指纹跟踪连续失败（工具名加参数的稳定序列化）。bash 和 powershell 的指纹还包含会话 cwd 和完整命令。同一指纹连续失败 2 次后，后续相同调用被阻断，模型收到换方法的提示，而不是第三份同样的错误。
- 重置范围窄：一次成功只清自身的指纹。成功的 edit 或 write 会额外清 bash 和 powershell 的失败记录，因为代码可能已改变。其他工具的成功不会清空别人的记录。被本扩展阻断的调用不计入失败次数。
- 在执行前预检 edit 和 codemode 参数：空 oldText、oldText 与 newText 相同、同一批 oldText 重复或互相包含，都会带具体修复说明被阻断；codemode 脚本里通过 `tools.*` 调用 `model-only` 工具（如 `tools.subagent`）也会被阻断并提示改用顶层直接调用。运行期的匹配失败（找不到、多处匹配）仍交给原生工具处理。
- 给真实工具错误追加简短恢复提示，不改写原文：edit 不匹配 / 不唯一 / 空 oldText，read 和搜索工具的 ENOENT，codemode 语法错误与 `TypeError: tools.<model-only> does not exist`，bash 无输出非零退出。

### codemode-escapes codemode 转义保留

保留 JavaScript 从 codemode 脚本中丢掉的反斜杠。

在 JavaScript 字符串里，`\(`、`\.`、`\|`、`\d` 是恒等转义，JavaScript 会丢掉反斜杠。脚本 ``tools.bash({command: `rg 'foo\(' src`})`` 交给 bash 的命令是 `rg 'foo(' src`，rg 报 `regex parse error: unclosed group`。

- 用 acorn 解析 codemode 脚本，把字符串字面量和无标签模板字面量中每个恒等转义的反斜杠补成两个。shell 和正则文本因此收到模型写的反斜杠。
- 不改 JavaScript 定义的转义（`\n`、`\t`、`\b`、`\\`、`\'`、`\"`、`\x..`、`\u..`、数字）、续行、模板里的 `\$` 和 `` \` ``、正则字面量，以及 `String.raw` 等带标签模板。
- TypeScript 脚本和包在 markdown 代码块里的脚本也会修正。扩展先生成等长的 JavaScript 视图（Node 的 `stripTypeScriptTypes` 只剥离模式把类型替换成空格，围栏行和围栏外的文字也替换成空格），再把反斜杠插回原脚本。类型和围栏保留给 pi-codemode-guard 处理。仍然不能解析的脚本（例如含 `enum` 的 TypeScript）原样执行。
- 在 codemode 结果末尾追加一条说明，列出补过的转义，让模型改写成 `\\` 或 `String.raw`。

`PI_CODEMODE_ESCAPES=0` 关闭本扩展。

### pi-fast 批量读写与上下文瘦身

为 pi 提供高吞吐的批量检索、纲要提取、切片读取、多文件原子编辑工具，以及运行期上下文瘦身守卫。

- 注册 4 个工具：`batch_search`（单次并发执行最多 20 条 text/regex/symbol/glob/只读 `git` 查询）、`quick_outline`（批量提取最多 40 个文件的结构纲要或纯签名骨架）、`read_slices`（批量读取最多 30 个文件的指定行段）、`multi_edit`（跨文件原子精确替换，失配时附最近行号提示）。
- 运行期守卫：拦截 `bash` 中无界递归 `grep -r` / `ls -R` / `find`；对 40 轮内未变化的重复 `read`（>1,500 字符）去重并在 `edit` / `write` / `multi_edit` 后自动失效；对超过 14,000 字符的直接 `bash` / `grep` / `find` 输出压缩首尾并把全文落盘到 `0600` 临时文件。
- 跳过来自 `codemode` 的嵌套调用（`parentToolCallId`），避免剥离 `tools.bash()` 的 `structuredContent` 或截断 `tools.read()` 的文件内容。
- `/fast-stats` 查看批量调用次数与节省的上下文大小。

`PI_FAST=0` 关闭本扩展。

### stream-retry 上游断流自动重试

当上游或网关在未返回 `finish_reason` 时提前断开流（例如 `upstream stream closed before any chunk carried finish_reason`），触发 pi 原生自动重试。

- pi 内置的 `isRetryableAssistantError` 通过 `ended without` 识别自身的 `Stream ended without finish_reason`，但漏掉了换用其他措辞的上游错误，导致失败的半截 assistant 消息留在上下文中并中断代理循环。
- 在 `message_end` 阶段，扩展匹配到未覆盖的提前断流错误后，保留原错误信息并追加 `[stream ended without completion]`，让 pi 按原生 `settings.retry` 配置执行退避重试、状态栏提示、Escape 取消和 `_omitRecoveryAttempt` 清理。
- 安全排除：额度/计费/用量上限、上下文溢出以及明确的客户端/鉴权/策略错误（`400`/`401`/`403`/`404`/`413`/`422`、`invalid_request_error`、`content_filter`、`TOS_VIOLATION`）不会触发重试。
- 适用边界：压缩（compaction）和分支摘要直接调用 `retryAssistantCall` 而不触发 `message_end`，因此本扩展作用于常规对话轮次与子代理轮次。

配置文件 `~/.pi/agent/stream-retry.json`（可省略）：

```json
{ "enabled": true, "patterns": ["custom_gateway_drop"] }
```

设置 `PI_STREAM_RETRY=0` 关闭本扩展。

### inline-slash 行内斜杠命令补全

参考 Claude Code，让输入框在文字后面输入 `/` 也能触发斜杠命令与技能补全。句首输入 `/` 仍按 pi 原生行为展开；文字后加空白再输入 `/` 时，单独 `/` 不会弹窗（也不会误触发 `/` 根目录文件补全），继续输入至少 1 个字符或按 `Tab` 时，只针对该 `/<query>` 片段弹出匹配列表。

- 要求 `/` 前面是空白（或多行输入的行首）且词内不包含第二个 `/`，因此 `/tmp/foo`、URL 和直接紧贴文字的 `你好/s` 保持正常路径或普通文本。
- 在行内候选列表中按 `Enter` 或 `Tab`，仅把 `/<query>` 替换为 `/<命令> ` 并保留前后文字，光标留在空格后面，不会提前直接提交整条消息。
- 提交时，代码块之外独立出现的行内 `/skill:<名称>` 与提示词模板 `/<名称>` 会自动展开为 `<skill>` / `<prompt-template>` 块附在提示词末尾，句首 `/` 和 `!` bash 命令按原样保留。
- 设置 `PI_INLINE_SLASH=0` 关闭扩展（`pi-subagents` 子进程中自动跳过）。

## 开发

```bash
npm install                         # 安装测试需要的依赖（acorn）
npm test                            # 单元测试（node --test）
pi -e ./extensions/<名称>/index.ts   # 不安装，单次试用某个扩展
```

每个扩展的纯逻辑放在 `index.ts` 旁边，不引用 pi，测试直接用 Node 22.6+ 的类型剥离运行。

## 许可

MIT
