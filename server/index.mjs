import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { clearTriggerPending, loadMonitorSnapshot } from './parsers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://external-agent-monitor/app.html';

function parseCliArgs(argv) {
  let dataDir = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    }
  }
  return { dataDir };
}

function resolveAppHtmlPath() {
  if (process.env.MONITOR_APP_HTML && fs.existsSync(process.env.MONITOR_APP_HTML)) {
    return process.env.MONITOR_APP_HTML;
  }
  return path.join(PLUGIN_ROOT, 'dist', 'app.html');
}

function buildTextSummary(snapshot) {
  const { counts, selectedSession } = snapshot;
  const lines = [
    `已打开 Codex / DSH 实时监视器（共 ${counts.total} 个近期会话，运行中 ${counts.active} 个：Codex ${counts.codex}，DSH ${counts.dsh}）。`,
  ];
  if (selectedSession) {
    const statusLabel =
      selectedSession.status === 'tool'
        ? `执行工具中 (${selectedSession.activeTool?.name || 'tool'})`
        : selectedSession.status === 'running'
          ? '运行中'
          : selectedSession.status === 'completed'
            ? '已完成'
            : selectedSession.status === 'aborted'
              ? '已中断'
              : '空闲';
    lines.push(
      `当前聚焦：[${selectedSession.agent.toUpperCase()}] ${selectedSession.project} · ${statusLabel} · 模型 ${selectedSession.model} · 工具调用 ${selectedSession.toolCallCount} 次`,
    );
    if (selectedSession.activeTool?.detail) {
      lines.push(`当前工具：${selectedSession.activeTool.name} — ${selectedSession.activeTool.detail}`);
    }
  } else {
    lines.push('当前未发现 Codex 或 DSH 会话记录，面板会在新任务启动后自动刷新。');
  }
  return lines.join('\n');
}

export function createMonitorServer(options = {}) {
  const dataDir = options.dataDir || process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
  const parserOverrides = {
    codexRoots: options.codexRoots,
    dshRoots: options.dshRoots,
  };

  const server = new McpServer(
    {
      name: 'external-agent-monitor',
      version: '1.0.0',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  registerAppResource(
    server,
    'Codex / DSH 实时监视器界面',
    APP_URI,
    {
      description: 'Antigravity 内嵌 Codex 与 DeepSeek Harness (DSH) 实时执行流程监视器',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = resolveAppHtmlPath();
      const html = fs.existsSync(htmlPath)
        ? fs.readFileSync(htmlPath, 'utf8')
        : '<!doctype html><html><body><p>Monitor UI bundle not built yet. Run npm run build:ui.</p></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    'open_agent_monitor',
    {
      title: 'Codex / DSH 监视器',
      description:
        '在 Antigravity 侧边栏或全局视图中打开 Codex 与 DeepSeek Harness (DSH) 子代理实时执行流程监视器。运行 codex 或 dsh 命令时应调用此工具以实时展示工具调用、推理步数、Token、待办清单与改动文件。',
      inputSchema: {
        agent: z
          .enum(['all', 'codex', 'dsh'])
          .optional()
          .describe('筛选外部代理类型，默认 all'),
        cwd: z
          .string()
          .optional()
          .describe('优先聚焦的目标工作目录路径（可选）'),
        sessionId: z
          .string()
          .optional()
          .describe('优先聚焦的指定会话 ID（可选）'),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Codex / DSH 监视器' },
            { type: 'global', title: 'Codex / DSH 监视器' },
          ],
        },
      },
    },
    async (args = {}) => {
      clearTriggerPending(dataDir);
      const snapshot = loadMonitorSnapshot({
        agent: args.agent || 'all',
        cwd: args.cwd || '',
        sessionId: args.sessionId || '',
        limit: 16,
        timelineLimit: 60,
        dataDir,
        ...parserOverrides,
      });

      return {
        content: [{ type: 'text', text: buildTextSummary(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  registerAppTool(
    server,
    'poll_agent_sessions',
    {
      title: '轮询外部代理会话状态',
      description: '供内嵌监视器界面轮询最新 Codex 与 DSH 执行流程与时间线。',
      inputSchema: {
        agent: z.enum(['all', 'codex', 'dsh']).optional(),
        cwd: z.string().optional(),
        sessionId: z.string().optional(),
        limit: z.number().int().min(1).max(40).optional(),
        timelineLimit: z.number().int().min(10).max(200).optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args = {}) => {
      const snapshot = loadMonitorSnapshot({
        agent: args.agent || 'all',
        cwd: args.cwd || '',
        sessionId: args.sessionId || '',
        limit: args.limit || 20,
        timelineLimit: args.timelineLimit || 140,
        dataDir,
        ...parserOverrides,
      });

      return {
        content: [{ type: 'text', text: `ok (${snapshot.counts.active} active / ${snapshot.counts.total} total)` }],
        structuredContent: snapshot,
      };
    },
  );

  return server;
}

async function main() {
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  const server = createMonitorServer({ dataDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write(`[external-agent-monitor] fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
