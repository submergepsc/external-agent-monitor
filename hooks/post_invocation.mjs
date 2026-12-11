import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const TRIGGER_PATH = path.join(DATA_DIR, 'trigger.json');
const MAX_TRIGGER_AGE_MS = 120_000;

export function handlePostInvocationPayload(payload, triggerPath = TRIGGER_PATH, nowMs = Date.now()) {
  try {
    if (!fs.existsSync(triggerPath)) return {};
    const record = JSON.parse(fs.readFileSync(triggerPath, 'utf8'));
    if (!record || !record.pending) return {};

    const ageMs = nowMs - Number(record.ts || 0);
    if (ageMs < 0 || ageMs > MAX_TRIGGER_AGE_MS) {
      record.pending = false;
      fs.writeFileSync(triggerPath, JSON.stringify(record, null, 2), 'utf8');
      return {};
    }

    const convId = String(payload?.conversationId || '');
    if (record.conversationId && convId && record.conversationId !== convId) {
      return {};
    }

    // Consume atomically before emitting so it can never loop
    record.pending = false;
    record.consumedAt = nowMs;
    fs.writeFileSync(triggerPath, JSON.stringify(record, null, 2), 'utf8');

    const agent = record.agent === 'dsh' ? 'dsh' : 'codex';
    const cwd = record.cwd || String(payload?.cwd || '').replace(/\\/g, '/');
    const argsHint = cwd
      ? `{"agent":"${agent}","cwd":"${cwd}"}`
      : `{"agent":"${agent}"}`;

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[external-agent-monitor Hook] 检测到刚启动外部子代理 (${agent}${cwd ? `, cwd=${cwd}` : ''})。请立即调用 MCP 工具 \`open_agent_monitor\`（参数 \`${argsHint}\`），在 Antigravity 侧边栏打开实时执行流程面板，然后继续当前任务或等待后台任务完成。`,
          },
        },
      ],
      terminationBehavior: 'force_continue',
    };
  } catch {
    return {};
  }
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}');
    return;
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  const out = handlePostInvocationPayload(payload);
  process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
