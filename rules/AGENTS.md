# Codex / DSH 实时监视器自动联动规则

当通过 `run_command` 启动外部编码代理 `codex` / `codex.exe` 或 DeepSeek Harness (`dsh` / `deepseek-harness`) 执行开发、分析或后台任务时（排除纯 `--version` / `--help` / 插件管理检查）：

1. 在发起该 `run_command` 的同一轮或紧接其后，立即调用 MCP 工具 `open_agent_monitor`（可传入 `{"agent": "codex" | "dsh", "cwd": "<目标工作目录>"}`），使 Antigravity 右侧边栏自动展开实时执行流程面板。
2. 面板开启后会通过应用内轮询自动跟踪工具调用、思维步数、Token、DSH 待办清单与改动文件，无需在聊天里反复轮询日志。
3. 当用户要求查看正在运行或最近完成的 Codex / DSH 流程时，直接调用 `open_agent_monitor` 在 Antigravity 内部呈现，而不是启动外部浏览器网页。
