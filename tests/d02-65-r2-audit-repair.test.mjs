// D02-65 R2 任务 D：审计 findings 结构化回传 + 有限局部修复
//
// 四条硬要求：
//   ① findings 变成服务端结构化登记（fingerprint + attemptCount + status），持久化在 Job checkpoint；
//   ② 修复会话只拿"被点名的镜 ± 邻镜"，不许顺手重写整章；
//   ③ 修完必须**重新审计**（新会话），通过才继续；
//   ④ 同一问题连续无进展 ⇒ 立刻停，出 Gate，不无限调模型；重启不清零次数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-r2-repair-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const pipeline = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);
const repairMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/audit-repair.js')).href);
const { runChapterPipeline } = pipeline;

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：收伞）';

function setup() {
  const p = core.createUserProject({ name: 'r2-repair-' + Date.now() });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: '【第1场｜夜｜客厅】\n阿宁：还没睡？' });
  core.Assets.create(p.id, { category: 'character', name: '阿宁' });
  const dir = path.join(core.projectDir(p.id), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    '第1章': {
      chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['阿宁：画面左'], directions: ['门在画面左'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 8, shotRange: '1-5', beatFunction: '钩子' }],
    },
  }, null, 2));
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({ projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected });
  return { p, ch, job, ctx };
}

const shot = (idx, over) => ({
  idx, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁'],
  visual: '客厅。', dialogue: '', narration: '', sub_shots: '0-4s 阿宁站在门边', blocking: BLOCKING, ...over,
});

const FINDING = {
  code: 'POSITION_JUMP', severity: 'blocking', shotNos: [3],
  description: '镜 3 阿宁从门边直接出现在沙发旁，没有走位过程',
  expectedFix: '补一个走位动作或在 blocking 里给出可解释的位置变化',
};
const jsonOf = (findings) => JSON.stringify({ findings });

test('R1 审计 findings 结构化登记：指纹稳定、次数与状态落 checkpoint', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3)] });

  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => (a.taskType === 'storyboard_audit' ? jsonOf([FINDING]) : 'ok'),
    only: ['storyboard_audit'],
  });
  assert.equal(out.status, 'needs_repair');
  const cp = core.Jobs.get(job.id).checkpoint;
  const reg = cp.findings || {};
  const keys = Object.keys(reg);
  assert.equal(keys.length, 1);
  assert.equal(reg[keys[0]].severity, 'blocking');
  assert.deepEqual(reg[keys[0]].shotNos, [3]);
  assert.equal(reg[keys[0]].status, 'unresolved_stopped', '停下来的项必须标清状态');
  assert.ok(cp.repair && cp.repair.stopReason === 'no-progress', '同结果重审 = 无进展');

  // 指纹只由 章节+code+镜号+severity 决定：换说法不会变成"新问题"
  const fp1 = repairMod.findingFingerprint(ch.id, FINDING);
  const fp2 = repairMod.findingFingerprint(ch.id, { ...FINDING, description: '换一种完全不同的说法描述同一处错误' });
  assert.equal(fp1, fp2, '文案变化不得改变指纹（否则永远绕得过无进展检测）');
  const fp3 = repairMod.findingFingerprint(ch.id, { ...FINDING, shotNos: [2] });
  assert.notEqual(fp1, fp3, '镜号不同就是不同问题');
});

test('R2 修复会话只拿被点名镜 ± 邻镜，并且是独立会话', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3), shot(4), shot(5)] });

  const repairCalls = [];
  let auditCalls = 0;
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => {
      if (a.taskType === 'storyboard_repair') {
        repairCalls.push({ sessionId: a.sessionId, shotNos: a.taskSnapshot.shots.map((s) => s.shot_no) });
        return '已修镜 3';
      }
      auditCalls += 1;
      return auditCalls === 1 ? jsonOf([FINDING]) : jsonOf([]);
    },
    only: ['storyboard_audit'],
  });

  assert.equal(repairCalls.length, 1, '应发起一次局部修复');
  assert.deepEqual(repairCalls[0].shotNos.sort((a, b) => a - b), [2, 3, 4], '只给镜 3 与左右邻镜');
  assert.ok(!repairCalls[0].shotNos.includes(1) && !repairCalls[0].shotNos.includes(5), '无关镜不得进修复上下文');
  assert.ok(repairCalls[0].sessionId, '修复必须是独立会话');
  assert.equal(auditCalls, 2, '修完必须重新审计');
});

test('R3 修复后复审通过 ⇒ 解除阻断、继续走完（不重复整章）', async () => {
  const { p, ch, job, ctx } = setup();
  // 5 镜才满足锁档 shotRange 1-5（全章校验要求覆盖完整，不能为了测试放宽校验）
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3), shot(4), shot(5)] });
  let auditCalls = 0;
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => {
      if (a.taskType === 'storyboard_repair') return '修好了';
      auditCalls += 1;
      return auditCalls === 1 ? jsonOf([FINDING]) : jsonOf([]);
    },
    only: ['storyboard_audit'],
  });
  assert.equal(out.status, 'done');
  const cp = core.Jobs.get(job.id).checkpoint;
  const items = Object.values(cp.findings || {});
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'resolved', '修好的问题要标 resolved（有依据）');
  assert.equal(items[0].attemptCount, 1);
  assert.equal((cp.repair || {}).rounds, 1);
  // 已通过的节拍/镜不得被重做：镜号与内容保持原样
  const rows = core.getDb().prepare('SELECT shot_no FROM story_shots WHERE chapter_id = ? ORDER BY shot_no').all(ch.id);
  assert.deepEqual(rows.map((r) => r.shot_no), [1, 2, 3, 4, 5]);
});

test('R4 连续无进展 ⇒ 立刻停止自动修复并出 Gate（不无限调用模型）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3)] });
  let repairCalls = 0;
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => {
      if (a.taskType === 'storyboard_repair') { repairCalls += 1; return '什么也没改'; }
      return jsonOf([FINDING]);
    },
    only: ['storyboard_audit'],
  });
  assert.equal(out.status, 'needs_repair');
  assert.equal(repairCalls, 1, '第一轮没进展就停，不跑第二轮');
  assert.equal(out.repair.stopReason, 'no-progress');
  assert.equal(out.gates.length, 1);
  assert.equal(out.gates[0].kind, 'needs_repair');
  assert.deepEqual(out.gates[0].affectedShotNos, [3]);
  const cp = core.Jobs.get(job.id).checkpoint;
  assert.equal(Object.values(cp.findings)[0].attemptCount, 1);
});

test('R5 重启后再跑：累计修复次数不清零（换 Job 也一样按 checkpoint 计数）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3)] });
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => (a.taskType === 'storyboard_repair' ? '没改' : jsonOf([FINDING])),
    only: ['storyboard_audit'],
  });
  const before = Object.values(core.Jobs.get(job.id).checkpoint.findings)[0].attemptCount;
  assert.equal(before, 1);

  // 模拟"服务重启后同一条问题再次被审计到"：重新登记不得把次数抹掉
  repairMod.registerFindings(job.id, ch.id, [FINDING], { parsed: true });
  repairMod.bumpAttempts(job.id, [repairMod.findingFingerprint(ch.id, FINDING)]);
  const after = Object.values(core.Jobs.get(job.id).checkpoint.findings)[0];
  assert.equal(after.attemptCount, 2, '次数必须累加而不是重置');
  assert.equal(after.status, 'open', '重新出现的问题回到 open，但计数保留');
});

test('R6 审计输出不是合法 JSON ⇒ 不 PASS、不启动修复', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1), shot(2), shot(3)] });
  let repairCalls = 0;
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => {
      if (a.taskType === 'storyboard_repair') { repairCalls += 1; return 'x'; }
      return '看起来没问题，PASS。';
    },
    only: ['storyboard_audit'],
  });
  assert.equal(out.status, 'needs_repair');
  assert.equal(repairCalls, 0, '审计没给出结构化结果时不能盲目进修复');
  assert.equal((core.Jobs.get(job.id).checkpoint.findingsMeta || {}).parsed, false);
});
