import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactText } from '../server/redact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const TRIGGER_PATH = path.join(DATA_DIR, 'trigger.json');

export function detectExternalAgent(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return null;
  const cmd = commandLine.trim();
  if (!cmd) return null;

  // Ignore simple passive inspections targeting .codex / .dsh directories only
  const codexRe = /(?:^|[;\r\n|&(\[,]\s*|\bStart-Process\s+['"]?|\bsubprocess\.\w+\([^)]*?['"]?)(?:[A-Za-z]:[\\/][^\s'"\],]*[\\/]|[^\s'"\],]*[\\/])?codex(?:\.exe|\.cmd)?(?=['"\s\],]|$)/i;
  const codexBenignRe = /\bcodex(?:\.exe|\.cmd)?\s+(?:--version|-V|--help|-h|plugin\b|marketplace\b|login\b|logout\b)/i;

  const dshRe = /(?:^|[;\r\n|&(\[,]\s*|\bStart-Process\s+['"]?|\bsubprocess\.\w+\([^)]*?['"]?)(?:[A-Za-z]:[\\/][^\s'"\],]*[\\/]|[^\s'"\],]*[\\/])?(?:dsh|deepseek-harness)(?:\.exe|\.cmd|\.ps1)?(?=['"\s\],]|$)/i;
  const dshBenignRe = /\b(?:dsh|deepseek-harness)(?:\.exe|\.cmd|\.ps1)?\s+(?:--version|-V|--help|-h)\b/i;

  if (codexRe.test(cmd) && !codexBenignRe.test(cmd)) {
    return 'codex';
  }
  if (dshRe.test(cmd) && !dshBenignRe.test(cmd)) {
    return 'dsh';
  }
  return null;
}

export function extractTargetCwd(commandLine, fallbackCwd = '') {
  if (typeof commandLine === 'string') {
    // Match -C "path" or -C path or cwd=r'path'
    const cFlag = commandLine.match(/(?:^|\s)-C\s+(?:["']([^"']+)["']|([^\s"';&|]+))/);
    if (cFlag) return (cFlag[1] || cFlag[2] || '').replace(/\\/g, '/');

    const pyCwd = commandLine.match(/\bcwd\s*=\s*r?["']([^"']+)["']/);
    if (pyCwd) return pyCwd[1].replace(/\\/g, '/');

    const setLoc = commandLine.match(/\b(?:Set-Location|cd)\s+(?:-LiteralPath\s+)?["']?([A-Za-z]:[\\/][^"';\r\n]+)["']?/i);
    if (setLoc) return setLoc[1].trim().replace(/\\/g, '/');
  }
  return String(fallbackCwd || '').replace(/\\/g, '/');
}

export function handlePreToolPayload(payload, triggerPath = TRIGGER_PATH) {
  const toolName = String(payload?.toolCall?.name || '');
  const dataDir = path.dirname(triggerPath);

  if (toolName.includes('open_agent_monitor')) {
    try {
      if (fs.existsSync(triggerPath)) {
        const current = JSON.parse(fs.readFileSync(triggerPath, 'utf8'));
        if (current && current.pending) {
          current.pending = false;
          fs.writeFileSync(triggerPath, JSON.stringify(current, null, 2), 'utf8');
        }
      }
    } catch {
      // fail open
    }
    return { decision: 'allow' };
  }

  if (toolName === 'run_command') {
    const args = payload?.toolCall?.args || {};
    const cmd = args.CommandLine || args.command || args.commandLine || '';
    const agent = detectExternalAgent(cmd);
    if (agent) {
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        const record = {
          conversationId: String(payload?.conversationId || ''),
          agent,
          cwd: extractTargetCwd(cmd, payload?.cwd || ''),
          command: compactText(cmd, 180, true),
          ts: Date.now(),
          pending: true,
        };
        fs.writeFileSync(triggerPath, JSON.stringify(record, null, 2), 'utf8');
      } catch {
        // fail open
      }
    }
  }

  return { decision: 'allow' };
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    return;
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  const out = handlePreToolPayload(payload);
  process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
