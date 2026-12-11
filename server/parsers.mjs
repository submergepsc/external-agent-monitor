import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { compactText, redactText } from './redact.mjs';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ACTIVE_STALE_MS = 180_000;
const parseCache = new Map();

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath).toLowerCase();
  } catch {
    return path.resolve(targetPath).toLowerCase();
  }
}

export function discoverDefaultRoots(homeDir = os.homedir()) {
  const codexRoots = [];
  const seenCodex = new Set();

  const tryAddCodex = (dirPath) => {
    try {
      if (!fs.existsSync(dirPath)) return;
      const real = safeRealpath(dirPath);
      if (seenCodex.has(real)) return;
      seenCodex.add(real);
      codexRoots.push(dirPath);
    } catch {
      // ignore inaccessible directories
    }
  };

  if (process.env.CODEX_HOME) {
    tryAddCodex(path.join(process.env.CODEX_HOME, 'sessions'));
  }
  tryAddCodex(path.join(homeDir, '.codex', 'sessions'));

  try {
    for (const entry of fs.readdirSync(homeDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('.codex')) {
        tryAddCodex(path.join(homeDir, entry.name, 'sessions'));
      }
    }
  } catch {
    // ignore
  }

  const dshRoots = [];
  const dshPrimary = path.join(homeDir, '.dsh', 'sessions');
  if (fs.existsSync(dshPrimary)) {
    dshRoots.push(dshPrimary);
  }

  return { codexRoots, dshRoots };
}

function collectFilesRecursive(rootDir, matcher, out = [], maxDepth = 6, depth = 0) {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, matcher, out, maxDepth, depth + 1);
    } else if (entry.isFile() && matcher(entry.name)) {
      try {
        const stat = fs.statSync(fullPath);
        out.push({ path: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // file may disappear during scan
      }
    }
  }
  return out;
}

function normalizeIso(ts, fallbackMs) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs || Date.now()).toISOString();
}

function toMs(ts, fallbackMs = Date.now()) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts > 1e12 ? ts : ts * 1000;
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') parts.push(block.text);
      else if (typeof block.output_text === 'string') parts.push(block.output_text);
      else if (typeof block.input_text === 'string') parts.push(block.input_text);
    }
  }
  return parts.join('\n').trim();
}

function isBoilerplateUserMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith('# AGENTS.md') ||
    trimmed.startsWith('<INSTRUCTIONS>') ||
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<collaboration_mode>') ||
    trimmed.startsWith('<skill>') ||
    trimmed.startsWith('<turn_aborted>')
  );
}

function extractPathsFromText(text, cwd) {
  if (!text || typeof text !== 'string') return [];
  const found = new Set();
  const addPath = (raw) => {
    let cleaned = String(raw || '').trim().replace(/^["'`(]+|["'`),.;:]+$/g, '');
    if (!cleaned || cleaned.length > 260) return;
    if (/^https?:\/\//i.test(cleaned)) return;
    if (cleaned.startsWith('file:///')) {
      cleaned = cleaned.slice('file:///'.length);
    }
    if (!/[\\/]/.test(cleaned) && !/\.[a-zA-Z0-9]{1,8}$/.test(cleaned)) return;
    if (cwd && !/^[A-Za-z]:[\\/]/.test(cleaned) && !cleaned.startsWith('/')) {
      cleaned = path.resolve(cwd, cleaned);
    }
    if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('/')) {
      found.add(cleaned.replace(/\\/g, '/'));
    }
  };

  // Patch headers: *** Update File: path / *** Add File: path
  for (const m of text.matchAll(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/g)) {
    addPath(m[1]);
  }
  // Windows absolute paths
  for (const m of text.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|*?\]),]{3,220}/g)) {
    addPath(m[0]);
  }
  return Array.from(found).slice(0, 8);
}

function extractToolSummary(name, rawInput, cwd) {
  let detail = '';
  const files = new Set();
  const safeName = String(name || 'tool');

  if (rawInput && typeof rawInput === 'string') {
    let parsed = null;
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    }

    if (parsed && typeof parsed === 'object') {
      const candidatePath =
        parsed.path ||
        parsed.file_path ||
        parsed.filePath ||
        parsed.Path ||
        parsed.target_file ||
        parsed.targetPath;
      if (typeof candidatePath === 'string') {
        for (const p of extractPathsFromText(candidatePath, cwd)) files.add(p);
      }

      if (typeof parsed.cmd === 'string') {
        detail = parsed.cmd;
      } else if (typeof parsed.command === 'string') {
        detail = parsed.command;
      } else if (typeof parsed.CommandLine === 'string') {
        detail = parsed.CommandLine;
      } else if (typeof parsed.pattern === 'string') {
        detail = `${parsed.pattern}${candidatePath ? ` @ ${candidatePath}` : ''}`;
      } else if (typeof candidatePath === 'string') {
        detail = candidatePath;
      } else if (typeof parsed.patch === 'string') {
        for (const p of extractPathsFromText(parsed.patch, cwd)) files.add(p);
        detail = Array.from(files).join(', ') || 'apply_patch';
      } else {
        detail = trimmed;
      }
    } else {
      // Plain text input (e.g. Codex custom_tool_call exec JS script or apply_patch)
      for (const p of extractPathsFromText(trimmed, cwd)) files.add(p);
      if (safeName === 'exec' && trimmed.includes('exec_command')) {
        const cmds = [];
        for (const m of trimmed.matchAll(/cmd\s*:\s*["'`]([^"'`]{1,180})["'`]/g)) {
          cmds.push(m[1].replace(/\\n/g, ' ; '));
        }
        detail = cmds.length > 0 ? cmds.slice(0, 2).join(' | ') : trimmed;
      } else if (safeName === 'apply_patch' && files.size > 0) {
        detail = Array.from(files).join(', ');
      } else {
        detail = trimmed;
      }
    }
  } else if (rawInput && typeof rawInput === 'object') {
    detail = JSON.stringify(rawInput);
    for (const p of extractPathsFromText(detail, cwd)) files.add(p);
  }

  return {
    detail: compactText(detail, 220, true),
    files: Array.from(files),
  };
}

function detectToolOutputError(outputText) {
  if (!outputText) return false;
  if (/\[exit code:\s*[1-9]\d*\]/i.test(outputText)) return true;
  if (/Process exited with code\s+[1-9]\d*/i.test(outputText)) return true;
  if (/"exit_code"\s*:\s*[1-9]\d*/i.test(outputText)) return true;
  if (/"isError"\s*:\s*true/i.test(outputText)) return true;
  return false;
}

export function decompressMultiFrameZstd(buf) {
  const offsets = [];
  let idx = 0;
  while ((idx = buf.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  if (offsets.length === 0) {
    try {
      return zlib.zstdDecompressSync(buf).toString('utf8');
    } catch {
      return '';
    }
  }
  const chunks = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    const slice = buf.subarray(start, end);
    try {
      chunks.push(zlib.zstdDecompressSync(slice).toString('utf8'));
    } catch {
      // Tolerate truncated trailing frame while DSH is actively writing
    }
  }
  return chunks.join('');
}

export function parseCodexRollout(filePath, statInfo, nowMs = Date.now()) {
  const stat = statInfo || fs.statSync(filePath);
  const cached = parseCache.get(filePath);
  const shouldBypassCache =
    cached &&
    (cached.parsed.activeTask || cached.parsed.openTools.length > 0) &&
    nowMs - (cached.readAtMs || 0) >= 1500;
  if (cached && !shouldBypassCache && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return recomputeLiveStatus(cached.parsed, nowMs);
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const actualByteLength = Buffer.byteLength(raw, 'utf8');
  const lines = raw.split(/\r?\n/);

  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let originator = '';
  let cliVersion = '';
  let model = '';
  let effort = '';
  let branch = '';
  let startedAt = normalizeIso(null, stat.mtimeMs);
  let lastEventMs = stat.mtimeMs;
  let prompt = '';
  let lastAssistantMessage = '';
  let reasoningSteps = 0;
  let toolCallCount = 0;
  let failedToolCount = 0;
  let activeTask = false;
  let lastTerminal = null; // 'completed' | 'aborted' | null

  const tokens = {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoningOutput: 0,
    total: 0,
    contextWindow: 0,
    rateLimitPrimaryPct: null,
  };

  const openTools = new Map();
  const timeline = [];
  const touchedFilesSet = new Set();
  let seq = 0;

  const pushEvent = (evt) => {
    seq += 1;
    timeline.push({ seq, ...evt });
    if (Array.isArray(evt.files)) {
      for (const f of evt.files) touchedFilesSet.add(f);
    }
  };

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const tsIso = normalizeIso(obj.timestamp, stat.mtimeMs);
    const tsMs = toMs(obj.timestamp, stat.mtimeMs);
    if (tsMs > lastEventMs) lastEventMs = tsMs;
    const type = obj.type;
    const pl = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};

    if (type === 'session_meta') {
      sessionId = pl.session_id || pl.id || sessionId;
      cwd = pl.cwd || cwd;
      originator = pl.originator || originator;
      cliVersion = pl.cli_version || cliVersion;
      if (pl.git && pl.git.branch) branch = pl.git.branch;
      if (pl.context_window) tokens.contextWindow = Number(pl.context_window) || tokens.contextWindow;
      startedAt = normalizeIso(pl.timestamp || obj.timestamp, stat.mtimeMs);
    } else if (type === 'turn_context') {
      if (pl.model) model = pl.model;
      if (pl.effort) effort = pl.effort;
      if (pl.cwd && !cwd) cwd = pl.cwd;
    } else if (type === 'event_msg') {
      const pt = pl.type;
      if (pt === 'task_started') {
        activeTask = true;
        lastTerminal = null;
        if (pl.model_context_window) {
          tokens.contextWindow = Number(pl.model_context_window) || tokens.contextWindow;
        }
        pushEvent({
          ts: tsIso,
          kind: 'task',
          title: '开始执行任务轮次',
          detail: pl.turn_id ? `turn ${String(pl.turn_id).slice(0, 12)}` : '',
          output: '',
          status: 'info',
          durationMs: null,
          files: [],
        });
      } else if (pt === 'task_complete') {
        activeTask = false;
        lastTerminal = 'completed';
        const msg = compactText(pl.last_agent_message || '', 360, false);
        if (msg) lastAssistantMessage = msg;
        pushEvent({
          ts: tsIso,
          kind: 'complete',
          title: '任务完成',
          detail: compactText(pl.last_agent_message || '', 260, true),
          output: msg,
          status: 'done',
          durationMs: null,
          files: extractPathsFromText(pl.last_agent_message || '', cwd),
        });
      } else if (pt === 'turn_aborted') {
        activeTask = false;
        lastTerminal = 'aborted';
        pushEvent({
          ts: tsIso,
          kind: 'abort',
          title: '任务中断',
          detail: compactText(pl.reason || 'aborted', 200, true),
          output: '',
          status: 'error',
          durationMs: null,
          files: [],
        });
      } else if (pt === 'token_count') {
        const info = pl.info || {};
        const usage = info.total_token_usage || info.last_token_usage;
        if (usage && typeof usage === 'object') {
          tokens.input = Number(usage.input_tokens || 0);
          tokens.cachedInput = Number(usage.cached_input_tokens || 0);
          tokens.output = Number(usage.output_tokens || 0);
          tokens.reasoningOutput = Number(usage.reasoning_output_tokens || 0);
          tokens.total = Number(usage.total_tokens || tokens.input + tokens.output);
        }
        if (info.model_context_window) {
          tokens.contextWindow = Number(info.model_context_window) || tokens.contextWindow;
        }
        const primaryPct = pl.rate_limits?.primary?.used_percent;
        if (typeof primaryPct === 'number') {
          tokens.rateLimitPrimaryPct = Math.round(primaryPct);
        }
      }
    } else if (type === 'response_item') {
      const pt = pl.type;
      if (pt === 'message') {
        const role = pl.role;
        const text = extractTextFromContent(pl.content);
        if (role === 'user' && text && !isBoilerplateUserMessage(text)) {
          if (!prompt) prompt = compactText(text, 240, true);
          pushEvent({
            ts: tsIso,
            kind: 'user',
            title: '用户任务指令',
            detail: compactText(text, 220, true),
            output: compactText(text, 500, false),
            status: 'info',
            durationMs: null,
            files: extractPathsFromText(text, cwd),
          });
        } else if (role === 'assistant' && text) {
          lastAssistantMessage = compactText(text, 360, false);
          pushEvent({
            ts: tsIso,
            kind: 'assistant',
            title: '子代理阶段输出',
            detail: compactText(text, 220, true),
            output: compactText(text, 500, false),
            status: 'done',
            durationMs: null,
            files: extractPathsFromText(text, cwd),
          });
        }
      } else if (pt === 'reasoning' || pt === 'magpie_reasoning') {
        reasoningSteps += 1;
        const summaryArr = Array.isArray(pl.summary) ? pl.summary : [];
        const summaryText = summaryArr
          .map((s) => (typeof s === 'string' ? s : s?.text || ''))
          .filter(Boolean)
          .join(' ')
          .trim();
        if (summaryText) {
          pushEvent({
            ts: tsIso,
            kind: 'reasoning',
            title: `推理 #${reasoningSteps}`,
            detail: compactText(summaryText, 240, true),
            output: compactText(summaryText, 480, false),
            status: 'info',
            durationMs: null,
            files: [],
          });
        } else if (reasoningSteps === 1 || reasoningSteps % 5 === 0) {
          pushEvent({
            ts: tsIso,
            kind: 'reasoning',
            title: `推理步数已达 #${reasoningSteps}`,
            detail: '内部推理链（已加密）',
            output: '',
            status: 'info',
            durationMs: null,
            files: [],
          });
        }
      } else if (pt === 'custom_tool_call' || pt === 'function_call') {
        toolCallCount += 1;
        const callId = pl.call_id || pl.id || `call-${toolCallCount}`;
        const toolName = pl.name || 'tool';
        const rawInput = pt === 'custom_tool_call' ? pl.input : pl.arguments;
        const { detail, files } = extractToolSummary(toolName, rawInput, cwd);
        const evt = {
          ts: tsIso,
          kind: 'tool',
          toolName,
          callId,
          title: toolName,
          detail: detail || '(no args)',
          output: '',
          status: 'running',
          durationMs: null,
          files,
        };
        pushEvent(evt);
        openTools.set(callId, {
          evt: timeline[timeline.length - 1],
          startedMs: tsMs,
        });
      } else if (pt === 'custom_tool_call_output' || pt === 'function_call_output') {
        const callId = pl.call_id || '';
        const outText = extractTextFromContent(pl.output);
        const isErr = detectToolOutputError(outText);
        if (isErr) failedToolCount += 1;
        const open = openTools.get(callId);
        if (open) {
          open.evt.status = isErr ? 'error' : 'done';
          open.evt.durationMs = Math.max(0, tsMs - open.startedMs);
          open.evt.output = compactText(outText, 360, false);
          for (const f of extractPathsFromText(outText, cwd)) {
            if (!open.evt.files.includes(f)) open.evt.files.push(f);
            touchedFilesSet.add(f);
          }
          openTools.delete(callId);
        }
      }
    }
  }

  const openList = Array.from(openTools.values()).map((o) => ({
    name: o.evt.toolName || o.evt.title,
    detail: o.evt.detail,
  }));

  const parsed = {
    agent: 'codex',
    id: sessionId,
    filePath: filePath.replace(/\\/g, '/'),
    cwd: cwd.replace(/\\/g, '/'),
    project: cwd ? path.basename(cwd) : 'codex',
    title: prompt ? compactText(prompt, 72, true) : path.basename(filePath, '.jsonl'),
    prompt,
    model: model || 'codex',
    effort,
    provider: 'openai-codex',
    originator,
    cliVersion,
    branch,
    startedAt,
    updatedAt: new Date(lastEventMs).toISOString(),
    mtimeMs: lastEventMs,
    sizeBytes: actualByteLength,
    activeTask,
    lastTerminal,
    openTools: openList,
    toolCallCount,
    failedToolCount,
    reasoningSteps,
    tokens,
    todos: [],
    lastAssistantMessage,
    touchedFiles: Array.from(touchedFilesSet).slice(-30),
    timeline,
  };

  parseCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, readAtMs: nowMs, parsed });
  return recomputeLiveStatus(parsed, nowMs);
}

export function parseDshSession(filePath, statInfo, nowMs = Date.now()) {
  const stat = statInfo || fs.statSync(filePath);
  const cached = parseCache.get(filePath);
  const shouldBypassCache =
    cached &&
    (cached.parsed.activeTask || cached.parsed.openTools.length > 0) &&
    nowMs - (cached.readAtMs || 0) >= 1500;
  if (cached && !shouldBypassCache && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return recomputeLiveStatus(cached.parsed, nowMs);
  }

  const buf = fs.readFileSync(filePath);
  const raw = decompressMultiFrameZstd(buf);
  const lines = raw.split(/\r?\n/);

  let sessionId = path.basename(path.dirname(filePath));
  let cwd = '';
  let title = '';
  let titleIsFallback = true;
  let prompt = '';
  let model = '';
  let provider = '';
  let contextWindow = 0;
  let delegationDepth = 0;
  let startedAt = normalizeIso(null, stat.mtimeMs);
  let lastEventMs = stat.mtimeMs;
  let lastAssistantMessage = '';
  let toolCallCount = 0;
  let failedToolCount = 0;
  let activeTask = false;
  let lastTerminal = null;
  let todos = [];

  const tokens = {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoningOutput: 0,
    total: 0,
    contextWindow: 0,
    rateLimitPrimaryPct: null,
  };

  const openTools = new Map();
  const openJobs = new Map();
  const timeline = [];
  const touchedFilesSet = new Set();
  let seq = 0;

  const pushEvent = (evt) => {
    seq += 1;
    timeline.push({ seq, ...evt });
    if (Array.isArray(evt.files)) {
      for (const f of evt.files) touchedFilesSet.add(f);
    }
  };

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const type = obj.type;
    const data = obj.data && typeof obj.data === 'object' ? obj.data : {};
    const tsMs = toMs(obj.time ?? obj.createdAt, stat.mtimeMs);
    if (tsMs > lastEventMs) lastEventMs = tsMs;
    const tsIso = normalizeIso(tsMs, stat.mtimeMs);

    if (type === 'session') {
      sessionId = obj.id || sessionId;
      cwd = obj.cwd || cwd;
      delegationDepth = Number(obj.delegationDepth || 0);
      startedAt = normalizeIso(obj.createdAt, stat.mtimeMs);
    } else if (type === 'session/title') {
      const nextTitle = compactText(data.title || '', 84, true);
      const isFallback = data.source?.kind === 'fallback';
      if (nextTitle && (!title || titleIsFallback || !isFallback)) {
        title = nextTitle;
        titleIsFallback = isFallback;
      }
    } else if (type === 'request/context') {
      if (data.model) model = data.model;
      if (data.provider) provider = data.provider;
      if (data.contextWindow) {
        contextWindow = Number(data.contextWindow) || contextWindow;
        tokens.contextWindow = contextWindow;
      }
    } else if (type === 'turn/start') {
      activeTask = true;
      lastTerminal = null;
      pushEvent({
        ts: tsIso,
        kind: 'task',
        title: `开始 Turn #${data.turn ?? '?'}`,
        detail: '',
        output: '',
        status: 'info',
        durationMs: null,
        files: [],
      });
    } else if (type === 'turn/end') {
      activeTask = false;
      const reasonKind = data.reason?.kind || 'completed';
      lastTerminal = reasonKind === 'completed' ? 'completed' : 'aborted';
      pushEvent({
        ts: tsIso,
        kind: lastTerminal === 'completed' ? 'complete' : 'abort',
        title: lastTerminal === 'completed' ? `Turn #${data.turn ?? ''} 完成` : `Turn 中断 (${reasonKind})`,
        detail: compactText(reasonKind, 120, true),
        output: '',
        status: lastTerminal === 'completed' ? 'done' : 'error',
        durationMs: null,
        files: [],
      });
    } else if (type === 'user/message') {
      const text = extractTextFromContent(data.content);
      if (text) {
        if (!prompt) prompt = compactText(text, 240, true);
        pushEvent({
          ts: tsIso,
          kind: 'user',
          title: '用户任务指令',
          detail: compactText(text, 220, true),
          output: compactText(text, 500, false),
          status: 'info',
          durationMs: null,
          files: extractPathsFromText(text, cwd),
        });
      }
    } else if (type === 'assistant/message') {
      const content = data.message?.content;
      const textParts = [];
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
            textParts.push(item.text.trim());
          }
        }
      }
      const text = textParts.join('\n').trim();
      if (text) {
        lastAssistantMessage = compactText(text, 360, false);
        pushEvent({
          ts: tsIso,
          kind: 'assistant',
          title: 'DSH 阶段说明',
          detail: compactText(text, 220, true),
          output: compactText(text, 500, false),
          status: 'done',
          durationMs: null,
          files: extractPathsFromText(text, cwd),
        });
      }
      const usage = data.usage || data.message?.usage;
      if (usage && typeof usage === 'object') {
        tokens.input += Number(usage.inputTokens || usage.input_tokens || 0);
        tokens.output += Number(usage.outputTokens || usage.output_tokens || 0);
        tokens.total = tokens.input + tokens.output;
      }
    } else if (type === 'tool/call') {
      toolCallCount += 1;
      const callId = data.callId || `dsh-call-${toolCallCount}`;
      const toolName = data.name || 'tool';
      const { detail, files } = extractToolSummary(toolName, data.arguments, cwd);
      const evt = {
        ts: tsIso,
        kind: 'tool',
        toolName,
        callId,
        title: toolName,
        detail: detail || '(no args)',
        output: '',
        status: 'running',
        durationMs: null,
        files,
      };
      pushEvent(evt);
      openTools.set(callId, {
        evt: timeline[timeline.length - 1],
        startedMs: tsMs,
      });
    } else if (type === 'tool/result') {
      const msg = data.message || {};
      const callId = msg.toolCallId || msg.source?.callId || '';
      const outText = extractTextFromContent(msg.content);
      const isErr = Boolean(msg.isError) || detectToolOutputError(outText);
      if (isErr) failedToolCount += 1;
      const open = openTools.get(callId);
      if (open) {
        open.evt.status = isErr ? 'error' : 'done';
        open.evt.durationMs = Math.max(0, tsMs - open.startedMs);
        open.evt.output = compactText(outText, 360, false);
        for (const f of extractPathsFromText(outText, cwd)) {
          if (!open.evt.files.includes(f)) open.evt.files.push(f);
          touchedFilesSet.add(f);
        }
        openTools.delete(callId);
      }
    } else if (type === 'job/registered') {
      const jobId = data.jobId || `job-${seq}`;
      const kind = data.kind || 'shell';
      const label = compactText(data.label || '', 220, true);
      const evt = {
        ts: tsIso,
        kind: 'tool',
        toolName: `job:${kind}`,
        callId: jobId,
        title: `shell (${kind})`,
        detail: label || jobId,
        output: '',
        status: 'running',
        durationMs: null,
        files: extractPathsFromText(data.label || '', cwd),
      };
      pushEvent(evt);
      openJobs.set(jobId, {
        evt: timeline[timeline.length - 1],
        startedMs: tsMs,
      });
    } else if (type === 'job/settled') {
      const jobId = data.jobId || '';
      const open = openJobs.get(jobId);
      if (open) {
        open.evt.status = data.error ? 'error' : 'done';
        open.evt.durationMs = Math.max(0, tsMs - open.startedMs);
        openJobs.delete(jobId);
      }
    } else if (type === 'todo/write') {
      if (Array.isArray(data.todos)) {
        todos = data.todos.slice(0, 30).map((t) => ({
          content: compactText(t.content || t.title || '', 160, true),
          status: String(t.status || 'pending'),
        }));
      }
    }
  }

  const openList = [
    ...Array.from(openTools.values()).map((o) => ({
      name: o.evt.toolName || o.evt.title,
      detail: o.evt.detail,
    })),
    ...Array.from(openJobs.values()).map((o) => ({
      name: o.evt.toolName || o.evt.title,
      detail: o.evt.detail,
    })),
  ];

  const parsed = {
    agent: 'dsh',
    id: sessionId,
    filePath: filePath.replace(/\\/g, '/'),
    cwd: cwd.replace(/\\/g, '/'),
    project: cwd ? path.basename(cwd) : 'dsh',
    title: title || (prompt ? compactText(prompt, 72, true) : sessionId),
    prompt,
    model: model || 'dsh',
    effort: '',
    provider: provider || 'deepseek-harness',
    originator: delegationDepth > 0 ? `subagent(depth=${delegationDepth})` : 'dsh',
    cliVersion: 'v4',
    branch: '',
    startedAt,
    updatedAt: new Date(lastEventMs).toISOString(),
    mtimeMs: lastEventMs,
    sizeBytes: buf.length,
    activeTask,
    lastTerminal,
    openTools: openList,
    toolCallCount,
    failedToolCount,
    reasoningSteps: 0,
    tokens,
    todos,
    lastAssistantMessage,
    touchedFiles: Array.from(touchedFilesSet).slice(-30),
    timeline,
  };

  parseCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, readAtMs: nowMs, parsed });
  return recomputeLiveStatus(parsed, nowMs);
}

function recomputeLiveStatus(parsed, nowMs) {
  const ageMs = Math.max(0, nowMs - parsed.mtimeMs);
  const isFresh = ageMs < ACTIVE_STALE_MS;
  let status = 'idle';
  if (parsed.openTools.length > 0 && isFresh) {
    status = 'tool';
  } else if (parsed.activeTask && isFresh) {
    status = 'running';
  } else if (parsed.lastTerminal === 'completed') {
    status = 'completed';
  } else if (parsed.lastTerminal === 'aborted') {
    status = 'aborted';
  } else if (parsed.activeTask) {
    status = 'idle';
  }

  return {
    ...parsed,
    status,
    ageSeconds: Math.round(ageMs / 1000),
    activeTool: parsed.openTools[0] || null,
  };
}

export function readTriggerInfo(dataDir) {
  if (!dataDir) return null;
  const triggerPath = path.join(dataDir, 'trigger.json');
  try {
    if (!fs.existsSync(triggerPath)) return null;
    const raw = fs.readFileSync(triggerPath, 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    return {
      agent: obj.agent || '',
      cwd: obj.cwd ? String(obj.cwd).replace(/\\/g, '/') : '',
      command: compactText(obj.command || '', 180, true),
      ts: obj.ts || 0,
      ageSeconds: obj.ts ? Math.max(0, Math.round((Date.now() - obj.ts) / 1000)) : null,
      pending: Boolean(obj.pending),
    };
  } catch {
    return null;
  }
}

export function clearTriggerPending(dataDir) {
  if (!dataDir) return;
  const triggerPath = path.join(dataDir, 'trigger.json');
  try {
    if (!fs.existsSync(triggerPath)) return;
    const obj = JSON.parse(fs.readFileSync(triggerPath, 'utf8'));
    if (obj && obj.pending) {
      obj.pending = false;
      fs.writeFileSync(triggerPath, JSON.stringify(obj, null, 2), 'utf8');
    }
  } catch {
    // ignore
  }
}

function summarizeSession(session) {
  return {
    agent: session.agent,
    id: session.id,
    cwd: session.cwd,
    project: session.project,
    title: session.title,
    prompt: compactText(session.prompt, 160, true),
    model: session.model,
    effort: session.effort,
    provider: session.provider,
    originator: session.originator,
    branch: session.branch,
    status: session.status,
    ageSeconds: session.ageSeconds,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    activeTool: session.activeTool,
    toolCallCount: session.toolCallCount,
    failedToolCount: session.failedToolCount,
    reasoningSteps: session.reasoningSteps,
    tokens: session.tokens,
    todoSummary: {
      total: session.todos.length,
      done: session.todos.filter((t) => t.status === 'completed' || t.status === 'done').length,
      inProgress: session.todos.filter((t) => t.status === 'in_progress').length,
    },
    timelineCount: session.timeline.length,
  };
}

export function loadMonitorSnapshot(options = {}) {
  const {
    agent = 'all',
    cwd = '',
    sessionId = '',
    limit = 20,
    timelineLimit = 120,
    dataDir = '',
    codexRoots,
    dshRoots,
    nowMs = Date.now(),
  } = options;

  const discovered =
    codexRoots || dshRoots
      ? { codexRoots: codexRoots || [], dshRoots: dshRoots || [] }
      : discoverDefaultRoots();

  const candidates = [];

  if (agent === 'all' || agent === 'codex') {
    const codexFiles = [];
    for (const r of discovered.codexRoots) {
      collectFilesRecursive(r, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'), codexFiles);
    }
    codexFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of codexFiles.slice(0, Math.max(limit, 24))) {
      try {
        candidates.push(parseCodexRollout(f.path, f, nowMs));
      } catch {
        // skip unreadable file
      }
    }
  }

  if (agent === 'all' || agent === 'dsh') {
    const dshFiles = [];
    for (const r of discovered.dshRoots) {
      collectFilesRecursive(r, (name) => name === 'session.v4.jsonl.zstd', dshFiles);
    }
    dshFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of dshFiles.slice(0, Math.max(limit, 18))) {
      try {
        candidates.push(parseDshSession(f.path, f, nowMs));
      } catch {
        // skip unreadable file
      }
    }
  }

  const normalizedCwd = cwd ? cwd.replace(/\\/g, '/').toLowerCase() : '';
  const trigger = readTriggerInfo(dataDir);

  // Sort: live (tool/running) first, then cwd match, then newest mtime
  candidates.sort((a, b) => {
    const aLive = a.status === 'tool' || a.status === 'running' ? 1 : 0;
    const bLive = b.status === 'tool' || b.status === 'running' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return b.mtimeMs - a.mtimeMs;
  });

  const sliced = candidates.slice(0, limit);
  const summaries = sliced.map(summarizeSession);

  // Choose selected session
  let selected = null;
  if (sessionId) {
    selected = sliced.find((s) => s.id === sessionId) || null;
  }
  if (!selected && normalizedCwd) {
    selected =
      sliced.find((s) => (s.status === 'tool' || s.status === 'running') && s.cwd.toLowerCase().includes(normalizedCwd)) ||
      sliced.find((s) => s.cwd.toLowerCase().includes(normalizedCwd)) ||
      null;
  }
  if (!selected && trigger && trigger.ageSeconds !== null && trigger.ageSeconds < 180) {
    const trigCwd = trigger.cwd.toLowerCase();
    selected =
      sliced.find((s) => (!trigger.agent || s.agent === trigger.agent) && (!trigCwd || s.cwd.toLowerCase().includes(trigCwd))) ||
      null;
  }
  if (!selected) {
    selected = sliced[0] || null;
  }

  const activeCount = sliced.filter((s) => s.status === 'tool' || s.status === 'running').length;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    filter: {
      agent: agent || 'all',
      cwd: cwd || '',
      requestedSessionId: sessionId || '',
    },
    counts: {
      total: sliced.length,
      active: activeCount,
      codex: sliced.filter((s) => s.agent === 'codex').length,
      dsh: sliced.filter((s) => s.agent === 'dsh').length,
    },
    trigger,
    sessions: summaries,
    selectedSession: selected
      ? {
          ...summarizeSession(selected),
          filePath: selected.filePath,
          cliVersion: selected.cliVersion,
          todos: selected.todos,
          touchedFiles: selected.touchedFiles,
          lastAssistantMessage: selected.lastAssistantMessage,
          timeline: selected.timeline.slice(-timelineLimit),
          timelineTruncated: selected.timeline.length > timelineLimit,
        }
      : null,
  };
}
