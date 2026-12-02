// D02-65 P1-2：分镜门禁（缺结构化站位不得进入提示词）
//
// 两个方向都要成立：
//   ① 新链路（本章部分镜有站位）⇒ 缺的镜阻断，不许"带病"写提示词
//   ② 历史数据（全章 0 站位）⇒ 只 warning，不把老项目一刀切判死
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-p2-gate-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const { runChapterPipeline } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：拎伞）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向左 · 坐姿 · 手头：抬眼）';
const SUB = '0-2s 推门\n2-4s 「还没睡？」';

function setup() {
  const p = core.createUserProject({ name: 'p2-gate-' + Date.now() });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: '【第1场｜夜｜客厅】\n阿宁：还没睡？' });
  core.Assets.create(p.id, { category: 'character', name: '阿宁' });
  core.Assets.create(p.id, { category: 'character', name: '老周' });
  const dir = path.join(core.projectDir(p.id), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    '第1章': {
      chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['阿宁：画面左'], directions: ['门在画面左'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' }],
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
  idx, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅。', dialogue: '', narration: '', ...over,
});

test('G1 本章部分镜有站位、部分没有 ⇒ 提示词阶段直接阻断（不调模型）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { sub_shots: SUB, blocking: BLOCKING })],
  });
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(2, { sub_shots: SUB })],   // 第 2 镜没有 blocking
  });

  let called = 0;
  await assert.rejects(
    () => runChapterPipeline({
      projectId: p.id, chapter: ch.title, jobId: job.id,
      runner: async () => { called += 1; return '不应被调用'; },
      only: ['video_prompt'], skipVerify: true,
    }),
    /分镜门禁未通过|缺少结构化站位/,
  );
  assert.equal(called, 0, '门禁必须在调用模型之前拦住');
});

test('G2 真正的历史数据（创建早于本轮起点）⇒ 放行但带明确 warning', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { sub_shots: SUB })] });
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(2, { sub_shots: SUB })] });
  // 造历史：把创建/更新时间推到很早（等价于老项目的数据）
  core.getDb().prepare('UPDATE story_shots SET created_at = ?, updated_at = ? WHERE chapter_id = ?')
    .run(Date.now() - 1e9, Date.now() - 1e9, ch.id);

  const phases = [];
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async () => '提示词已写',
    only: ['video_prompt'], skipVerify: true,
    onProgress: (x) => { if (x.phase) phases.push(x.phase + ':' + (x.detail || '')); },
  });
  assert.equal(out.status, 'done', '有明确历史来源的数据不应被判死');
  assert.ok(phases.some((x) => x.startsWith('分镜门禁:') && /历史数据/.test(x)), '必须明确告知这是历史数据');
});

test('G4 本轮生成但全章 0 站位 ⇒ 阻断（不得再按历史数据放行）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { sub_shots: SUB })] });
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(2, { sub_shots: SUB })] });

  let called = 0;
  await assert.rejects(
    () => runChapterPipeline({
      projectId: p.id, chapter: ch.title, jobId: job.id,
      runner: async () => { called += 1; return '不应被调用'; },
      only: ['video_prompt'], skipVerify: true,
    }),
    /FRESH_NO_BLOCKING|本轮生成的镜没有结构化站位/,
  );
  assert.equal(called, 0);
});

test('G5 站位缺一个本镜角色 ⇒ 阻断', async () => {
  const { p, ch, job, ctx } = setup();
  // characters 有两人，但 blocking 只写了阿宁
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { sub_shots: SUB, blocking: '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：拎伞）' })],
  });
  await assert.rejects(
    () => runChapterPipeline({
      projectId: p.id, chapter: ch.title, jobId: job.id,
      runner: async () => 'x', only: ['video_prompt'], skipVerify: true,
    }),
    /CHARACTER_MISSING|缺少站位行/,
  );
});

test('G6 站位混入不属于本镜的角色 ⇒ 阻断', async () => {
  const { p, ch, job, ctx } = setup();
  // 本镜只挂阿宁；blocking 里多写一个"老周"
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(1, {
      sub_shots: SUB, characters: ['阿宁'],
      blocking: '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：拎伞）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向左 · 坐姿 · 手头：抬眼）',
    })],
  });
  await assert.rejects(
    () => runChapterPipeline({
      projectId: p.id, chapter: ch.title, jobId: job.id,
      runner: async () => 'x', only: ['video_prompt'], skipVerify: true,
    }),
    /CHARACTER_UNEXPECTED|不属于本镜/,
  );
});

test('G7 in_frame=0（画外）不算角色缺失', async () => {
  const { p, ch, job, ctx } = setup();
  const blocking = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：拎伞）；'
    + '老周（画外 · 声音来自厨房 · 无 · 无 · 无 · 手头：喊话，画外音）';
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { sub_shots: SUB, blocking })] });
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async () => 'x', only: ['video_prompt'], skipVerify: true,
  });
  assert.equal(out.status, 'done', '画外角色仍算存在，不该被当成缺失');
  const row = core.getDb().prepare("SELECT b.in_frame FROM shot_blockings b JOIN assets a ON a.id=b.character_id WHERE a.name='老周' AND a.project_id = ?").get(p.id);
  assert.equal(Number(row.in_frame), 0);
});

test('G3 全部镜都有站位 ⇒ 正常放行', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { sub_shots: SUB, blocking: BLOCKING })] });
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(2, { sub_shots: SUB, blocking: BLOCKING })] });

  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async () => '提示词已写',
    only: ['video_prompt'], skipVerify: true,
  });
  assert.equal(out.status, 'done');
});
