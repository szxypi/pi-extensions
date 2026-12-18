# pi-extensions

Small extensions for the [pi coding agent](https://pi.dev). One repo, one pi package; every extension lives in `extensions/<name>/index.ts` and is loaded automatically.

中文说明见 [README.zh-CN.md](README.zh-CN.md).

## Install

```bash
pi install git:github.com/szxypi/pi-extensions
```

Load only some of them with a package filter in `~/.pi/agent/settings.json`:

```json
{ "source": "git:github.com/szxypi/pi-extensions", "extensions": ["extensions/session-autoname/index.ts"] }
```

## Extensions

### session-autoname

Pi does not name sessions by itself. This extension sends the first request to a model in the background and sets a short title with `pi.setSessionName()`, so `/resume`, the footer and the terminal title show what the session is about.

- Runs once per session, in parallel with the first run. It never delays the agent.
- Never overwrites a name from `/name`, `--name` or another extension.
- Falls back to the first line of the prompt when the model call fails.
- Skips print/json mode and pi-subagents child processes.
- `/autoname` regenerates the title; `/autoname status` shows config.

Config `~/.pi/agent/session-autoname.json` (all optional):

```json
{ "enabled": true, "model": "provider/model-id", "maxLength": 40, "timeoutMs": 20000 }
```

`model` defaults to the session's current model. A small fast model keeps naming cheap. The first request (up to 2,000 characters) is sent to that model.

### terminal-status

Shows pi's run state on the terminal tab, modelled on Claude Code.

| State | Tab title | OSC 9;4 (Windows Terminal ring / taskbar) |
|---|---|---|
| working | `◐`/`◑` alternating every 960 ms | indeterminate |
| blocked (dialog waits for you) | `⏸` | warning (yellow) |
| done | `✓` until you press a key | cleared |
| error | `✗` until you press a key | error (red) |
| idle | `✳` | cleared |

The title is `<icon> <session name> · <directory>`.

Pi already reports these states with [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) on terminals that answer its support query (Ghostty and others). Windows Terminal does not support OSC 7501 yet, so this extension renders the same states with OSC 9;4 and the title.

- OSC 9;4 is on by default only where it renders: Windows Terminal (`WT_SESSION`, also forwarded into WSL), ConEmu, Ghostty ≥ 1.2, iTerm2 ≥ 3.6.6. It is skipped inside tmux/screen/zellij. If pi's own `terminal.showTerminalProgress` is on, this extension leaves OSC 9;4 to pi.
- `/terminal-status` shows what was detected.

Config `~/.pi/agent/terminal-status.json`: `{ "progress": "auto" | "on" | "off", "title": true }`. `PI_TERMINAL_STATUS=0` turns the extension off.

### image-paste

Paste a clipboard image into the prompt as `[Image #1]`, like Claude Code.

- `Ctrl+V` (`Alt+V` in a native Windows console) reads the clipboard image through pi's own code. On WSL, pi tries `wl-paste` and then PowerShell.
- The input box shows `[Image #N]` instead of a temporary file path. Backspace and the arrow keys treat the placeholder as one unit.
- Submit sends the image to the model as an attachment. The placeholder stays in the message text.
- Bash mode (`!`) keeps the temporary file path, because the text runs as a shell command.
- Numbering restarts at 1 when you clear the input.
- A placeholder recalled from history attaches no image.
- `PI_IMAGE_PASTE=0` turns the extension off.

### claude-synced-skills

Claude Code syncs claude.ai skills into `~/.claude/skills/synced/<bucket>/`, one bucket per claude.ai account. When several accounts sync, the same skill exists in several buckets with different versions. Pi scans that tree and prints a `[Skill warnings] ... collision` line for each duplicate name. It keeps the first bucket in alphabetical order, which is often the oldest version.

This extension replaces that scan. On `resources_discover` (startup and `/reload`) it reads each bucket's `manifest.json` and returns one `SKILL.md` file path per skill name. You maintain no bucket IDs, and new buckets are picked up on the next start or `/reload`.

- Newest `updatedAt` wins. A tie goes to the bucket with the larger `lastUpdated`, then to the larger bucket directory name.
- A manifest entry whose `SKILL.md` is missing is skipped, so a bucket in the middle of a sync does not hide the skill. A missing or broken manifest skips that bucket.
- Skipped by default (they need claude.ai connectors or memory tools that pi does not have): `skill-creator`, `docs`, `google-workspace`, `import-memory`, `morning`, `setup-writing-style`.

Use it together with an ignore rule. Add this line to `~/.claude/skills/.gitignore` so pi's own scan skips the tree:

```
/synced/
```

Without that line, pi still loads the whole tree and the collisions stay. Claude Code does not read this file.

Config `~/.pi/agent/claude-synced-skills.json` (optional). `skip` replaces the default skip list. An empty list loads everything. Invalid JSON or a wrong type falls back to the default list.

```json
{ "skip": ["skill-creator", "docs"] }
```

### gateway-models

Pi has no `models.json` option to discover models from a gateway. This extension registers a `refreshModels` hook for one provider. The hook reads that provider's models from `models.json`, requests `<baseUrl>/models`, and keeps only the models the gateway lists. A model that the gateway removed disappears from the model list.

- Model metadata (context window, thinking levels, per-model `api`) stays in `models.json`. An OpenAI-style `/models` response has only `id`, `created` and `owned_by`.
- A failed request, a timeout (8 s) or an unexpected response returns the `models.json` list unchanged. An empty match does the same, so a broken gateway never removes every model.
- The extension does nothing when `models.json` has no `baseUrl` or `models` for the provider.

Config `~/.pi/agent/gateway-models.json` (optional):

```json
{ "provider": "cpamc", "includeUnknown": false }
```

`provider` defaults to `cpamc`. `includeUnknown: true` adds gateway models that `models.json` does not list. They get default values (text input, 128000 context, 16384 output tokens, no reasoning). Ids for image, tts and voice models are skipped.

### tool-reliability

Stops repeated identical tool failures and helps the model recover from tool errors.

- Tracks consecutive failures by fingerprint (tool name plus a stable serialization of the arguments). For bash and powershell the fingerprint also includes the session cwd and the full command. After the same fingerprint fails twice in a row, the next identical call is blocked and the model gets a change-approach instruction instead of a third copy of the same error.
- Reset is narrow: a success clears only its own fingerprint. A successful edit or write also clears bash and powershell failures, because the code may have changed. Success of any other tool clears nothing else. Calls blocked by this extension do not add to the failure count.
- Prechecks edit and codemode arguments before execution: empty oldText, oldText identical to newText, and duplicate or overlapping oldText within one edit call are blocked with a concrete fix; codemode scripts that call `model-only` tools on `tools.*` (such as `tools.subagent`) are blocked with direct-call instructions. Runtime match failures (not found, multiple occurrences) stay with the native tool.
- Appends a short recovery hint to real tool errors without rewriting them: edit not-found / not-unique / empty oldText, ENOENT on read and search tools, codemode syntax errors and `TypeError: tools.<model-only> does not exist`, and bash exiting non-zero with no output.

### codemode-escapes

Keeps backslashes that JavaScript drops from codemode scripts.

In a JavaScript string, `\(`, `\.`, `\|` or `\d` is an identity escape: JavaScript drops the backslash. A script such as ``tools.bash({command: `rg 'foo\(' src`})`` sends `rg 'foo(' src` to bash, and rg fails with `regex parse error: unclosed group`.

- Parses the codemode script with acorn and doubles the backslash of each identity escape in string literals and untagged template literals. The shell or regex text then gets the backslash the model wrote.
- Does not change escapes that JavaScript defines (`\n`, `\t`, `\b`, `\\`, `\'`, `\"`, `\x..`, `\u..`, digits), line continuations, `\$` and `` \` `` in templates, regex literals, or tagged templates such as `String.raw`.
- Also fixes TypeScript scripts and scripts in a markdown code fence. It parses a same-length JavaScript view (Node's `stripTypeScriptTypes` strip-only mode turns types into spaces, and fence lines and prose around the fence become spaces), then inserts the backslashes into the original script, so the types and the fence stay for pi-codemode-guard. Scripts that still do not parse, for example TypeScript with `enum`, run unchanged.
- Appends one note to the codemode result that names the fixed escapes, so the model learns to write `\\` or `String.raw`.

`PI_CODEMODE_ESCAPES=0` turns the extension off.

### pi-fast

High-throughput batched search/outline/slice/edit tools and runtime context-hygiene guards for pi.

- Registers four tools: `batch_search` (up to 20 parallel text, regex, symbol, glob, or read-only `git` queries), `quick_outline` (structure outlines or signatures-only skeletons for up to 40 files), `read_slices` (targeted line ranges across up to 30 files), and `multi_edit` (atomic multi-file exact-text hunks with nearest-line hints).
- Runtime guards: blocks unbounded recursive `grep -r` / `ls -R` / `find` scans in `bash`, deduplicates repeated unchanged `read` calls (>1,500 chars within 40 turns, invalidated on `edit`, `write`, or `multi_edit`), and compacts direct `bash`/`grep`/`find` output over 14,000 chars while spilling the full text to a `0600` temp file.
- Skips read deduplication and output compaction for nested `codemode` calls (`parentToolCallId`), keeping `tools.bash()`'s `structuredContent` and `tools.read()`'s full text intact inside scripts.
- `/fast-stats` shows batch call counts and context bytes saved.

`PI_FAST=0` turns the extension off.

### stream-retry

Triggers pi's built-in auto-retry when an upstream gateway closes the stream prematurely without `finish_reason` (for example `upstream stream closed before any chunk carried finish_reason`).

- Pi's `isRetryableAssistantError` matches `ended without` for pi's own `Stream ended without finish_reason`, but misses differently worded upstream errors, leaving the failed assistant turn in place and halting the run.
- On `message_end`, when an assistant error matches a premature stream-close pattern, this extension preserves the original error text and appends `[stream ended without completion]`. Pi then runs its normal exponential backoff (`settings.retry`), UI status indicator, Escape cancellation, and `_omitRecoveryAttempt` cleanup.
- Excludes quota, billing, usage-limit, context-overflow, and deterministic client/auth/policy errors (`400`/`401`/`403`/`404`/`413`/`422`, `invalid_request_error`, `content_filter`, `TOS_VIOLATION`).
- Scope note: compaction and branch-summary summarization call `retryAssistantCall` without firing `message_end`, so this extension covers normal agent turns and subagent turns.

Config `~/.pi/agent/stream-retry.json` (optional):

```json
{ "enabled": true, "patterns": ["custom_gateway_drop"] }
```

`PI_STREAM_RETRY=0` turns the extension off.

### inline-slash

Claude Code–style inline `/` command autocomplete after text. Typing `/` at the start of a prompt opens the command menu as usual. Typing `/` after text and whitespace does not open a popup or leak `/` root directory entries on `/` alone; typing one or more characters after `/`, or pressing `Tab`, suggests matching built-in commands, prompt templates, extension commands, and skills in-place.

- Requires whitespace (or line start on multi-line input) before `/` and no second `/` inside the token, so file paths such as `/tmp/foo`, URLs, and attached slashes like `text/foo` stay file/text input.
- Accepting an inline suggestion with `Enter` or `Tab` replaces only the `/<query>` token with `/<command> `, keeps surrounding text, and stays in the editor instead of submitting the prompt.
- On submit, inline `/skill:<name>` and prompt template `/<name>` mentions outside code blocks are expanded into `<skill>` / `<prompt-template>` blocks appended below the prompt.
- Set `PI_INLINE_SLASH=0` to disable (automatically skipped in `pi-subagents` child processes).

## Develop

```bash
npm install                       # install acorn, which codemode-escapes needs
npm test                          # unit tests (node --test)
pi -e ./extensions/<name>/index.ts  # try one extension without installing
```

Pure logic sits next to each `index.ts` without pi imports, so tests run on plain Node 22.6+ with type stripping.

## License

MIT
