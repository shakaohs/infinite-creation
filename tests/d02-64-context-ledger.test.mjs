// D02-64 · P0 上下文账本
//
// 这组用例守四件事：
//   ① 真实 token 只来自 provider（usage），字符数只能进 `estimated`，两者不许混
//   ② 每次 API 调用一行、工具回执累积、compaction 带任务位置
//   ③ contextWindow 必须标来源；provider 没给就写 unavailable，不许猜
//   ④ Skill 缓存身份必须含真实文件哈希（改文件不能还用旧正文）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-ledger-'));
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const led = await import(pathToFileURL(path.join(ROOT, 'lib/agent/context-ledger.js')).href);
const pkgMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/skill-package.js')).href);

const PROJECT = 'p-d64-' + process.pid;

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l));
}

test('E1 measure：中英文分别给估算值，并带估算器版本', () => {
  const cn = led.measure('中'.repeat(100));
  assert.equal(cn.chars, 100);
  assert.equal(cn.estTokens, 100, '中文按 1 字 ≈ 1 token');
  assert.equal(cn.estimator, led.ESTIMATOR);

  const en = led.measure('a'.repeat(360));
  assert.equal(en.estTokens, 100, '英文按 3.6 字符 ≈ 1 token');

  const mix = led.measure({ a: '中文', b: 1 });
  assert.ok(mix.chars > 0 && mix.estTokens > 0);
});

test('E2 逐次 API 调用：真实 usage 原样落账，history 随轮次累积', () => {
  led.__clearLedgerRegistry();
  const l = led.openLedger({ projectId: PROJECT, jobId: 'job-e2', sessionId: 's-e2', taskType: 'storyboard_beat', taskId: 'beat_001' });
  l.apiCall({ usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 }, source: 'provider:stream-event' });
  l.toolResult({ tool: 'list_shots', text: 'x'.repeat(360) });
  const rec2 = l.apiCall({ usage: { input_tokens: 180, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });

  assert.equal(rec2.callIndex, 2);
  assert.equal(rec2.usage.input_tokens, 180);
  assert.equal(rec2.provenance.usage, 'provider:stream-event');
  // 第二轮之前的历史 = 第一轮真实 output 20 + 回执估算 100
  assert.equal(rec2.history.real_output_tokens, 20);
  assert.equal(rec2.history.tool_result_est_tokens, 100);
  assert.equal(rec2.history.est_tokens, 120);
  assert.match(rec2.history.provenance, /derived/);
});

test('E3 汇总：真实与估算分开，且明示 assistant.message.usage 不可用', () => {
  led.__clearLedgerRegistry();
  const l = led.openLedger({
    projectId: PROJECT, jobId: 'job-e3', sessionId: 's-e3', taskType: 'storyboard_plan', taskId: 'storyboard_plan',
    request: { systemOther: 'x'.repeat(120), userPrompt: 'y'.repeat(120) },
  });
  l.apiCall({ usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 } });
  l.toolResult({ tool: 'set_storyboard_plan', text: 'z'.repeat(72) });
  const s = l.close({ usage: { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 }, modelUsage: { m: { contextWindow: 128000 } } });

  assert.equal(s.totals.api_calls, 1);
  assert.equal(s.totals.input_tokens, 500);
  assert.equal(s.totals.cache_read_input_tokens, 400);
  // 估算区必须独立存在，不混进 totals
  assert.ok(s.request.parts.systemOther.estimated_tokens > 0);
  assert.equal(s.request.parts.systemOther.estimator, led.ESTIMATOR);
  assert.equal(s.totals.systemOther, undefined, '估算不得混入真实 totals');
  assert.match(s.flags.warning, /assistant\.message\.usage/);
  assert.ok(s.toolResults.byTool.set_storyboard_plan.count === 1);
});

test('E4 contextWindow：provider 给值就记来源，没给写 unavailable（不猜）', () => {
  led.__clearLedgerRegistry();
  const a = led.openLedger({ projectId: PROJECT, jobId: 'job-e4a', sessionId: 's-e4a' });
  a.result({ usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { 'model-x': { contextWindow: 128000 } } });
  assert.deepEqual(a.summary().contextWindow, { value: 128000, source: 'provider:modelUsage' });

  const b = led.openLedger({ projectId: PROJECT, jobId: 'job-e4b', sessionId: 's-e4b' });
  b.result({ usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { 'model-y': {} } });
  assert.deepEqual(b.summary().contextWindow, { value: null, source: 'unavailable' }, '缺值必须留空，不许填默认窗口');
});

test('E5 compaction：记时间与任务位置', () => {
  led.__clearLedgerRegistry();
  const l = led.openLedger({ projectId: PROJECT, jobId: 'job-e5', sessionId: 's-e5', taskType: 'storyboard_beat', taskId: 'beat_007' });
  l.apiCall({ usage: { input_tokens: 10, output_tokens: 1 } });
  l.compaction({ reason: 'sdk:compact_boundary', before: { preserved: false } });
  const s = l.close();
  assert.equal(s.compactionCount, 1);
  assert.equal(s.compactions[0].position.taskType, 'storyboard_beat');
  assert.equal(s.compactions[0].position.taskId, 'beat_007');
  assert.equal(s.compactions[0].position.callIndex, 2);
});

test('E6 明细落盘：JSONL 含 request/api_call/tool_result/summary 四类事件', () => {
  led.__clearLedgerRegistry();
  const l = led.openLedger({
    projectId: PROJECT, jobId: 'job-e6', sessionId: 's-e6', taskType: 'video_prompt', taskId: 'video_prompt',
    request: { skill: '中'.repeat(50) }, runtime: { autoCompactDisabled: true, partialMessages: true },
  });
  l.apiCall({ usage: { input_tokens: 7, output_tokens: 3 } });
  l.toolResult({ tool: 'list_shots', text: 'ok' });
  l.close();

  const events = readJsonl(l.file);
  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ['request', 'api_call', 'tool_result', 'summary']);
  const head = events[0];
  assert.equal(head.runtime.autoCompactDisabled, true);
  assert.equal(head.parts.skill.chars, 50);
  assert.ok(head.parts.skill.estimated_tokens > 0);
});

test('E7 无 usage 时不产生任何 token 数字（禁止用字符数顶替）', () => {
  led.__clearLedgerRegistry();
  const l = led.openLedger({ projectId: PROJECT, jobId: 'job-e7', sessionId: 's-e7' });
  assert.equal(l.apiCall({ usage: null }), null);
  assert.equal(l.apiCall({}), null);
  const s = l.close();
  assert.equal(s.totals.api_calls, 0);
  assert.equal(s.totals.input_tokens, 0);
  assert.equal(s.result, null);
  assert.equal(s.granularity, 'query', '无逐轮数据时只能声明为 query 级');
});

test('E8 Skill 签名：内容变则签名变，同名不同内容不会被当成同一份', () => {
  const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat' });
  const sig1 = pkgMod.skillSignature(pkg);
  assert.ok(sig1.length > 20);

  // 同一份包重复算签名必须稳定（缓存前缀才有可能命中）
  assert.equal(pkgMod.skillSignature(pkg), sig1);

  // 模拟"规则文件内容变了"：只改 skillVersion 里的一个哈希
  const changed = { ...pkg, skillVersion: { ...pkg.skillVersion } };
  const first = Object.keys(changed.skillVersion)[0];
  changed.skillVersion[first] = 'deadbeefdeadbeef';
  assert.notEqual(pkgMod.skillSignature(changed), sig1);
});

test('E9 源码守卫：Skill 文件缓存必须感知 mtime，pkgMemo 必须用签名做 key', () => {
  const skillSrc = fs.readFileSync(path.join(ROOT, 'lib/agent/skill-package.js'), 'utf8');
  assert.match(skillSrc, /mtimeMs/, 'readRepoFile 必须校验 mtimeMs，否则改了规则还是旧正文');
  assert.match(skillSrc, /export function skillSignature/, '签名函数必须可被缓存层复用');

  const pipeSrc = fs.readFileSync(path.join(ROOT, 'lib/agent/chapter-pipeline.js'), 'utf8');
  assert.match(pipeSrc, /skillSignature\(loaded\)/, 'pkgMemo 的 key 必须含真实文件哈希');
  assert.doesNotMatch(pipeSrc, /const memoKey = project\.video_model \+ '\|' \+ taskType;/, '旧的 model|taskType 缓存身份不得回退');
});
