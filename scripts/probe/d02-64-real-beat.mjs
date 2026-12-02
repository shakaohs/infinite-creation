// D02-64 · P0 真实节拍取证脚本
//
// 目的：用**真实 provider** 跑一个节拍，证明账本能拿到 provider 真实 usage，
// 并回答"一次节拍多少 token、工具回执占多少、节拍内部是否持续增长"。
//
// 硬隔离：自己造临时 IC_DATA_DIR，绝不碰 data/ic.db（生产库）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d64-real-'));
process.env.IC_DATA_DIR = DATA;
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../../lib/core/index.js');
const { runChapterPipeline } = await import('../../lib/agent/chapter-pipeline.js');
const { runAgent } = await import('../../lib/agent/agent-runtime.js');

const p = core.createUserProject({
  name: 'D02-64 账本取证', type: 'agent', video_model: 'h3', video_aspect_ratio: '9:16',
  style: '写实都市', enable_bgm: false,
});
console.log('project', p.id, 'DATA', DATA);

const SCRIPT = `第1场 夜 客厅
阿宁推门进来，把湿透的伞靠在门边，抬头看见老周正坐在沙发上看她。
阿宁：这么晚还没睡？
老周：等你。伞别放那儿，地板要泡了。
阿宁走过去把伞拎到阳台，回来站在沙发侧面。
老周：明天的事，想好了吗？
阿宁没有坐下，手搭在沙发靠背上。
阿宁：想好了。我去。`;

const ch = core.Chapters.create(p.id, { title: '第1章 · 客厅夜谈', script: SCRIPT });
const scene = core.Assets.create(p.id, { category: 'scene', name: '客厅' });
const a1 = core.Assets.create(p.id, { category: 'character', name: '阿宁' });
const a2 = core.Assets.create(p.id, { category: 'character', name: '老周' });
core.upsertSceneStates(p.id, [{
  scene_key: '客厅', scene_id: scene.id, axis_lock: { line: '沙发在画右，门在画左' },
  fixtures: [{ name: '沙发', zone: [0.55, 0.45, 0.95, 0.85] }, { name: '阳台门', zone: [0.0, 0.2, 0.2, 0.9] }],
}]);
console.log('chapter', ch.id, 'assets', scene.id, a1.id, a2.id);

// 锁档：2 个节拍，覆盖镜 1-2 / 3-4
const plan = {
  [ch.title]: {
    mode: 'Ref2VA', aspect: '9:16', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
    anchors: { furniture: ['沙发', '阳台门'], positions: ['阿宁：门左侧，面向右', '老周：沙发右侧，面向左'], directions: ['门在画左，沙发在画右'], doors: '阳台门关闭' },
    beats: [
      { id: 'b1', shotRange: '1-2', emotion: '试探', type: '紧张上升', intensity: 4, durationSec: 8, beatFunction: '钩子', seam: 'hard_cut' },
    ],
  },
};
const ctxDir = path.join(core.projectDir(p.id), 'context');
fs.mkdirSync(ctxDir, { recursive: true });
fs.writeFileSync(path.join(ctxDir, 'storyboard-plan.json'), JSON.stringify(plan, null, 2));

const job = core.Jobs.create({ projectId: p.id, type: 'create', checkpoint: { chapter: ch.title, subject: ch.title } });

let r = null;
let err = null;
try {
  r = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: runAgent, renderDisabled: true,
    only: ['storyboard_beat'], skipVerify: true,
    onProgress: (x) => { if (x.phase) process.stderr.write('[进度] ' + x.phase + ' ' + (x.detail || '') + '\n'); },
  });
} catch (e) {
  err = e;
  process.stderr.write('[失败] ' + e.message + '\n');
}

// ── 第二步：同项目跑一次连续性审计，量出「全章快照」在审计任务里占多少 ──
const job2 = core.Jobs.create({ projectId: p.id, type: 'create', checkpoint: { chapter: ch.title, subject: ch.title } });
let r2 = null; let err2 = null;
try {
  r2 = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job2.id,
    runner: runAgent, renderDisabled: true,
    only: ['storyboard_audit'], skipVerify: true,
    onProgress: (x) => { if (x.phase) process.stderr.write('[审计] ' + x.phase + ' ' + (x.detail || '') + String.fromCharCode(10)); },
  });
} catch (e) { err2 = e; process.stderr.write('[审计失败] ' + e.message + String.fromCharCode(10)); }

const out = {
  dataDir: DATA, projectId: p.id, chapterId: ch.id, jobId: job.id,
  status: r ? r.status : 'threw',
  error: err ? { message: err.message, code: err.code || '' } : null,
  metrics: r ? r.metrics : [],
  audit: { status: r2 ? r2.status : (err2 ? 'threw' : 'skipped'), error: err2 ? err2.message : null, metrics: r2 ? r2.metrics : [] },
  auditJobId: job2.id,
};
out.checkpoint = core.Jobs.get(job.id)?.checkpoint || {};
const ledgerDir = path.join(core.projectDir(p.id), 'logs', 'context-ledger');
out.ledgerFiles = fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir) : [];

console.log('===== RESULT =====');
console.log(JSON.stringify(out, null, 2));

// 打印每个账本的关键行（不打印全量）
for (const f of out.ledgerFiles) {
  const lines = fs.readFileSync(path.join(ledgerDir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  console.log('===== LEDGER ' + f + ' (' + lines.length + ' 事件) =====');
  for (const e of lines) {
    if (e.kind === 'request') console.log('request parts=' + JSON.stringify(e.parts));
    else if (e.kind === 'api_call') console.log('api#' + e.callIndex + ' ' + JSON.stringify(e.usage) + ' historyEst=' + e.history.est_tokens);
    else if (e.kind === 'tool_result') console.log('tool ' + e.tool + ' chars=' + e.chars + ' est=' + e.estimated.tokens);
    else if (e.kind === 'summary') console.log('summary totals=' + JSON.stringify(e.summary.totals) + ' cw=' + JSON.stringify(e.summary.contextWindow) + ' tools=' + JSON.stringify(e.summary.toolResults.byTool));
  }
}
