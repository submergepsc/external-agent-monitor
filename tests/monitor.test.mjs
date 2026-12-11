import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { redactText } from '../server/redact.mjs';
import {
  decompressMultiFrameZstd,
  loadMonitorSnapshot,
  parseCodexRollout,
  parseDshSession,
} from '../server/parsers.mjs';
import { detectExternalAgent, extractTargetCwd, handlePreToolPayload } from '../hooks/pre_tool.mjs';
import { handlePostInvocationPayload } from '../hooks/post_invocation.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

test('redactText masks tokens, keys, cookies, and private keys', () => {
  const input = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
    'OPENAI_API_KEY=sk-proj-1234567890abcdef1234',
    'Cookie: session_id=supersecretcookie123',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const out = redactText(input);
  assert.ok(!out.includes('eyJhbGciOi'));
  assert.ok(!out.includes('sk-proj-1234567890'));
  assert.ok(!out.includes('supersecretcookie123'));
  assert.ok(!out.includes('MIIE...'));
  assert.ok(out.includes('[REDACTED'));
});

test('detectExternalAgent catches codex & dsh launches while ignoring benign commands', () => {
  assert.equal(detectExternalAgent('codex.exe --no-daemon exec -C C:\\repo -'), 'codex');
  assert.equal(detectExternalAgent("python -X utf8 -c \"subprocess.run(['codex.exe', '--no-daemon', 'exec'])\""), 'codex');
  assert.equal(detectExternalAgent('dsh -p "create java file"'), 'dsh');
  assert.equal(detectExternalAgent('Set-Location C:\\a; dsh.cmd --cwd C:\\a'), 'dsh');

  assert.equal(detectExternalAgent('codex --version'), null);
  assert.equal(detectExternalAgent('codex.exe plugin list'), null);
  assert.equal(detectExternalAgent('Get-Content -LiteralPath C:\\Users\\example\\.codex\\config.toml'), null);
  assert.equal(detectExternalAgent('git status'), null);
  assert.equal(extractTargetCwd('codex.exe --no-daemon exec -C C:\\code\\demo -', 'C:\\fallback'), 'C:/code/demo');
});

test('PreToolUse and PostInvocation hooks follow one-shot non-looping contract', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eam-hook-'));
  const triggerPath = path.join(tmpDir, 'trigger.json');

  const pre1 = handlePreToolPayload(
    {
      conversationId: 'conv-1',
      cwd: 'C:\\repo',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'codex.exe --no-daemon exec -C C:\\repo -' },
      },
    },
    triggerPath,
  );
  assert.equal(pre1.decision, 'allow');
  assert.ok(fs.existsSync(triggerPath));

  // First PostInvocation injects reminder and forces continue
  const post1 = handlePostInvocationPayload({ conversationId: 'conv-1', cwd: 'C:\\repo' }, triggerPath);
  assert.equal(post1.terminationBehavior, 'force_continue');
  assert.equal(post1.injectSteps.length, 1);
  assert.ok(post1.injectSteps[0].systemMessage.systemMessage.includes('open_agent_monitor'));

  // Second PostInvocation must NOT loop
  const post2 = handlePostInvocationPayload({ conversationId: 'conv-1', cwd: 'C:\\repo' }, triggerPath);
  assert.deepEqual(post2, {});

  // If open_agent_monitor runs before PostInvocation, PostInvocation is skipped
  handlePreToolPayload(
    {
      conversationId: 'conv-2',
      cwd: 'C:\\repo',
      toolCall: { name: 'run_command', args: { CommandLine: 'dsh run task' } },
    },
    triggerPath,
  );
  const preMonitor = handlePreToolPayload(
    {
      conversationId: 'conv-2',
      toolCall: { name: 'external-agent-monitor_monitor_open_agent_monitor', args: {} },
    },
    triggerPath,
  );
  assert.equal(preMonitor.decision, 'allow');
  const post3 = handlePostInvocationPayload({ conversationId: 'conv-2' }, triggerPath);
  assert.deepEqual(post3, {});

  // Subprocess smoke test
  const env = { ...process.env, PLUGIN_ROOT, PLUGIN_DATA: tmpDir };
  const stdout = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'hooks', 'pre_tool.mjs')], {
    input: JSON.stringify({
      conversationId: 'conv-cli',
      cwd: 'C:\\demo',
      toolCall: { name: 'run_command', args: { CommandLine: 'dsh "hello"' } },
    }),
    env,
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(stdout), { decision: 'allow' });
  const postStdout = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'hooks', 'post_invocation.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-cli', cwd: 'C:\\demo' }),
    env,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(postStdout).terminationBehavior, 'force_continue');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('parseCodexRollout and parseDshSession decode live + multi-frame zstd fixtures', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eam-parse-'));
  const codexRoot = path.join(tmpDir, 'codex');
  const dshRoot = path.join(tmpDir, 'dsh', 'session-abc');
  fs.mkdirSync(codexRoot, { recursive: true });
  fs.mkdirSync(dshRoot, { recursive: true });

  const now = Date.now();
  const codexFile = path.join(codexRoot, 'rollout-2026-12-11T15-00-00-test-id.jsonl');
  const codexLines = [
    {
      timestamp: new Date(now - 5000).toISOString(),
      type: 'session_meta',
      payload: { session_id: 'codex-live-1', cwd: 'C:\\code\\demo', model_provider: 'openai', git: { branch: 'main' } },
    },
    {
      timestamp: new Date(now - 4900).toISOString(),
      type: 'turn_context',
      payload: { model: 'gpt-6.2-sol', effort: 'high' },
    },
    {
      timestamp: new Date(now - 4800).toISOString(),
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 't1', model_context_window: 256000 },
    },
    {
      timestamp: new Date(now - 4700).toISOString(),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\nignored' }] },
    },
    {
      timestamp: new Date(now - 4600).toISOString(),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Implement Phase 2 router in C:\\code\\demo\\src\\router.mjs' }] },
    },
    {
      timestamp: new Date(now - 3000).toISOString(),
      type: 'response_item',
      payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'node --test' },
    },
    {
      timestamp: new Date(now - 1000).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 12000, cached_input_tokens: 4000, output_tokens: 800, total_tokens: 12800 } } },
    },
  ];
  fs.writeFileSync(codexFile, codexLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const parsedCodex = parseCodexRollout(codexFile, null, now);
  assert.equal(parsedCodex.id, 'codex-live-1');
  assert.equal(parsedCodex.status, 'tool');
  assert.equal(parsedCodex.activeTool?.name, 'exec');
  assert.equal(parsedCodex.tokens.total, 12800);
  assert.ok(parsedCodex.prompt.includes('Phase 2 router'));
  assert.ok(parsedCodex.touchedFiles.some((f) => f.includes('router.mjs')));

  // Multi-frame Zstandard DSH fixture
  const dshEvents = [
    { type: 'session', version: 4, id: 'dsh-test-1', createdAt: now - 8000, cwd: 'C:\\Users\\example\\a', delegationDepth: 0 },
    { type: 'request/context', time: now - 7900, data: { provider: 'magpie-responses', model: 'codex/gpt-6.2-sol', contextWindow: 500000 } },
    { type: 'session/title', time: now - 7800, data: { title: 'Test DSH Session', source: { kind: 'llm' } } },
    { type: 'turn/start', time: now - 7700, data: { turn: 1 } },
    { type: 'todo/write', time: now - 7600, data: { todos: [{ content: 'Check JDK', status: 'completed' }, { content: 'Run Hello', status: 'in_progress' }] } },
    { type: 'tool/call', time: now - 7000, data: { turn: 1, step: 1, callId: 'dc1', name: 'read_file', arguments: '{"path":"C:\\\\Users\\\\example\\\\a\\\\Hello.java"}' } },
    { type: 'tool/result', time: now - 6500, data: { turn: 1, step: 1, message: { toolCallId: 'dc1', content: [{ type: 'text', text: 'public class Hello {}' }] } } },
    { type: 'turn/end', time: now - 6000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const frames = dshEvents.map((ev) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(ev) + '\n', 'utf8')));
  const dshFile = path.join(dshRoot, 'session.v4.jsonl.zstd');
  fs.writeFileSync(dshFile, Buffer.concat(frames));

  const decodedText = decompressMultiFrameZstd(fs.readFileSync(dshFile));
  assert.equal(decodedText.trim().split('\n').length, dshEvents.length);

  const parsedDsh = parseDshSession(dshFile, null, now);
  assert.equal(parsedDsh.id, 'dsh-test-1');
  assert.equal(parsedDsh.status, 'completed');
  assert.equal(parsedDsh.todos.length, 2);
  assert.equal(parsedDsh.toolCallCount, 1);

  const snap = loadMonitorSnapshot({ codexRoots: [codexRoot], dshRoots: [path.join(tmpDir, 'dsh')], nowMs: now });
  assert.equal(snap.counts.total, 2);
  assert.equal(snap.counts.active, 1);
  assert.equal(snap.selectedSession.id, 'codex-live-1');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MCP stdio server registers MCP App resource, aux_pane/global entrypoints, and app-only poll tool', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'eam-mcp-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PLUGIN_ROOT, 'server', 'index.mjs'), `--data-dir=${tmpData}`],
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

  await client.connect(transport);
  try {
    const toolsRes = await client.listTools();
    const openTool = toolsRes.tools.find((t) => t.name === 'open_agent_monitor');
    const pollTool = toolsRes.tools.find((t) => t.name === 'poll_agent_sessions');
    assert.ok(openTool, 'open_agent_monitor registered');
    assert.ok(pollTool, 'poll_agent_sessions registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://external-agent-monitor/app.html');
    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      entrypoints.map((e) => e.type).sort(),
      ['aux_pane', 'global'],
    );
    assert.deepEqual(pollTool._meta?.ui?.visibility, ['app']);

    const resList = await client.listResources();
    const appRes = resList.resources.find((r) => r.uri === 'ui://external-agent-monitor/app.html');
    assert.ok(appRes, 'ui:// resource listed');
    assert.equal(appRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: 'ui://external-agent-monitor/app.html' });
    const html = readRes.contents[0]?.text || '';
    assert.ok(html.includes('<!doctype html>'));
    assert.ok(!html.includes('__INLINE_BUNDLE__'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 1_000_000);

    const openCall = await client.callTool({ name: 'open_agent_monitor', arguments: {} });
    assert.ok(Array.isArray(openCall.content));
    assert.ok(openCall.structuredContent);
    const payloadBytes = Buffer.byteLength(JSON.stringify(openCall), 'utf8');
    assert.ok(payloadBytes < 500_000, `CallToolResult too large: ${payloadBytes}`);

    const pollCall = await client.callTool({ name: 'poll_agent_sessions', arguments: { agent: 'all' } });
    assert.ok(pollCall.structuredContent?.sessions);
  } finally {
    await client.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
