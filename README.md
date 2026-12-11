# external-agent-monitor (Codex / DSH 实时监视器)

Native **Google Antigravity** plugin that renders live **OpenAI Codex CLI** and **DeepSeek Harness (DSH)** subagent execution flows directly inside Antigravity (`aux_pane` side pane + `global` full-page sidebar view) — powered by MCP Apps (`@modelcontextprotocol/ext-apps`), Lifecycle Hooks, and an always-on Plugin Rule.

原生 **Antigravity** 插件：在 Antigravity 内部（右侧边栏与左侧全局视图）实时展示 **Codex** 与 **DeepSeek Harness (DSH)** 外部子代理的执行流程、工具调用、推理步数、Token 用量、待办清单与改动文件。

## Features / 核心功能

- **Dual-Engine Live Parsers (`server/parsers.mjs`)**
  - **Codex**: Scans `~/.codex/sessions` (and deduplicates sibling `.codex*` session roots automatically), parses `rollout-*.jsonl` incrementally with mtime/size caching.
  - **DeepSeek Harness (DSH)**: Splits and decompresses multi-frame Zstandard (`session.v4.jsonl.zstd`) natively via Node.js `zlib.zstdDecompressSync`, tracking `tool/call`, `tool/result`, shell jobs (`job/registered` / `job/settled`), and live checklists (`todo/write`).
  - **Secret Redaction (`server/redact.mjs`)**: Masks API keys, Bearer tokens, cookies, and private keys before rendering.
- **Embedded Antigravity MCP App (`server/index.mjs` + `ui/app.mjs`)**
  - `open_agent_monitor`: Bound to `ui://external-agent-monitor/app.html` with `aux_pane` and `global` entrypoints so Antigravity opens it automatically in the side pane or via the `+` / sidebar menu.
  - `poll_agent_sessions`: App-only tool (`visibility: ["app"]`) polled every 2–4s inside the UI without consuming conversation context.
  - Adapts to Antigravity light/dark CSS theme variables, supports clicking touched files to open them via `com.google.antigravity/toggle-aux-pane`, and attaching progress summaries via `updateModelContext`.
- **Automatic Trigger Hooks + Rule (`hooks.json` + `rules/AGENTS.md`)**
  - `PreToolUse` on `run_command`: Detects launching `codex` / `codex.exe` / `dsh` / `deepseek-harness` (excluding benign `--version`, `plugin`, or passive file reads), records trigger context, and always returns `{"decision": "allow"}`.
  - `PreToolUse` on `.*open_agent_monitor.*`: Clears pending trigger flag to prevent duplicate nudges.
  - `PostInvocation`: One-shot `force_continue` reminder to open the monitor pane if the agent launched an external subagent without opening it yet.

## Requirements / 环境要求

- Node.js 24+ (uses built-in `zlib.zstdDecompressSync`)
- Google Antigravity 2.x

## Installation / 安装方式

Clone directly into your Antigravity plugins directory and run `npm install` (`postinstall` automatically bundles `dist/app.html`):

```bash
git clone https://github.com/submergepsc/external-agent-monitor.git ~/.gemini/config/plugins/external-agent-monitor
cd ~/.gemini/config/plugins/external-agent-monitor
npm install
```

On Windows PowerShell:

```powershell
git clone https://github.com/submergepsc/external-agent-monitor.git "$HOME\.gemini\config\plugins\external-agent-monitor"
Set-Location "$HOME\.gemini\config\plugins\external-agent-monitor"
npm install
```

Antigravity automatically discovers plugins placed under `~/.gemini/config/plugins/`. Open **Codex / DSH 监视器** anytime from the side pane `+` menu, the left sidebar, or automatically when launching `codex` / `dsh`.

## Development & Testing / 开发与测试

```bash
npm run build:ui
npm test
```

## License

[MIT](LICENSE)
