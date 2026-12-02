// D02-64 · P0 探测脚本（一次性，不参与生产）
// 目的：用真实 provider 跑一个最小 query，确认 openclaude SDK 到底在哪一层给出 usage，
// 以及 compaction 在流里长什么样。不改任何生产代码，只打印消息结构。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const { query } = await import(pathToFileURL(path.join(root, 'vendor/openclaude/dist/sdk.mjs')).href);

const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
process.env.CLAUDE_CODE_USE_OPENAI = '1';
process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
process.env.OPENAI_API_KEY = cfg.llm.apiKey;
process.env.ANTHROPIC_API_KEY = 'openai-shim-placeholder';
process.env.OPENAI_BASE_URL = String(cfg.llm.baseUrl || '').replace(/\/+$/, '');
process.env.OPENAI_MODEL = cfg.llm.model;
process.env.OPENCLAUDE_LOG_TOKEN_USAGE = '1';

const log = (m) => process.stderr.write('[probe] ' + m + '\n');

const keysOf = (o) => {
  if (!o || typeof o !== 'object') return typeof o;
  return Object.keys(o).join(',');
};

log('creating query… baseUrl=' + process.env.OPENAI_BASE_URL + ' model=' + process.env.OPENAI_MODEL);
const q = query({
  prompt: '只回复两个字：收到。',
  options: {
    cwd: root,
    model: cfg.llm.model,
    maxTurns: 1,
    includePartialMessages: true,
    permissionMode: 'fullAccess',
    allowDangerouslySkipPermissions: true,
    systemPrompt: { type: 'custom', content: '你是探测客户端，只回复用户要求的内容。' },
  },
});
log('query created, awaiting messages…');

let n = 0;
for await (const msg of q) {
  n += 1;
  const line = {
    i: n,
    type: msg.type,
    subtype: msg.subtype || '',
    keys: keysOf(msg),
    msgKeys: msg.message ? keysOf(msg.message) : '',
  };
  if (msg.message && msg.message.usage) line.msgUsage = msg.message.usage;
  if (msg.usage) line.usage = msg.usage;
  if (msg.modelUsage) line.modelUsage = msg.modelUsage;
  if (msg.total_cost_usd != null) line.cost = msg.total_cost_usd;
  if (msg.duration_ms != null) line.duration_ms = msg.duration_ms;
  if (msg.num_turns != null) line.num_turns = msg.num_turns;
  if (msg.type === 'system') line.system = JSON.stringify(msg).slice(0, 400);
  if (msg.type === 'stream_event') {
    const ev = msg.event || {};
    line.streamEvent = ev.type || '';
    if (ev.type === 'message_start') line.streamUsage = ev.message && ev.message.usage;
    if (ev.type === 'message_delta') line.streamUsage = ev.usage;
    line.eventKeys = keysOf(ev);
  }
  if (msg.type === 'result') line.result = String(msg.result || '').slice(0, 120);
  console.log(JSON.stringify(line));
  if (n > 40) { console.log('// 截断'); break; }
}

// SDK 迭代结束后仍持有后台句柄，探测脚本主动退出
process.exit(0);
