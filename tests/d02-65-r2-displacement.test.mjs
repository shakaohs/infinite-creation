// D02-65 R2 任务 C：位移限制成为真正的门禁
//
// 只"记进 checkpoint"不算门禁。必须：
//   ① 拦在提示词阶段之前，且只拦受影响的镜（其余镜照常跑）；
//   ② 模型不听话、仍给被拦镜写了提示词 ⇒ 事后核对抓出来并停止；
//   ③ Job 恢复/重跑后记录仍在（没被清掉、也没被当成已完成）；
//   ④ 重写该镜且不再声明位移限制 ⇒ 自动解除（有依据）；
//   ⑤ 渲染入口也拦（generate_shot_video）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-r2-disp-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const pipeline = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);
const { runChapterPipeline } = pipeline;

const BASE = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：收伞）';
const WITH_MOVE = BASE + '；轴线锁定：阿宁在画左；位移仅限：阿宁仅原位，不得走向沙发';
const NO_MOVE = BASE;

function setup() {
  const p = core.createUserProject({ name: 'r2-disp-' + Date.now() });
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
  idx, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁'],
  visual: '客厅。', dialogue: '', narration: '', sub_shots: '0-4s 阿宁站在门边', ...over,
});

async function seed({ move }) {
  const s = setup();
  await tools.runTool(s.ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: move ? WITH_MOVE : NO_MOVE })] });
  await tools.runTool(s.ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(2, { blocking: NO_MOVE })] });
  return s;
}

test('C1 位移限制写入 checkpoint：带 shot_id/chapter_id/未闭合状态', async () => {
  const { job } = await seed({ move: true });
  const cp = core.Jobs.get(job.id).checkpoint || {};
  const list = cp.pendingDisplacements || [];
  assert.equal(list.length, 1, '一条位移限制 = 一条记录');
  assert.equal(list[0].status, 'unresolved_blocking');
  assert.ok(list[0].shot_id, '必须能定位到具体镜（否则门禁只能冻结整章）');
  assert.ok(list[0].chapter_id);
  assert.match(list[0].text, /不得走向沙发/);
});

test('C2 提示词阶段：只拦受影响镜，其余镜照常执行（不冻结整章）', async () => {
  const { p, ch, job } = await seed({ move: true });
  let seenInput = '';
  const phases = [];
  const out = await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => { seenInput = a.taskInput; return '提示词已写'; },
    only: ['video_prompt'], skipVerify: true,
    onProgress: (x) => { if (x.phase) phases.push(x.phase + ':' + (x.detail || '')); },
  });
  assert.equal(out.status, 'done', '不该因为一条位移限制冻结整章');
  assert.match(seenInput, /位移门禁/, '必须先告诉模型哪些镜不许写');
  assert.match(seenInput, /镜 1/, '要具体到镜号');
  assert.ok(phases.some((x) => x.startsWith('位移门禁:') && /未闭合/.test(x)));
});

test('C3 模型仍给被拦镜写了提示词 ⇒ 事后核对抓出并停止', async () => {
  const { p, ch, job } = await seed({ move: true });
  await assert.rejects(
    () => runChapterPipeline({
      projectId: p.id, chapter: ch.title, jobId: job.id,
      runner: async () => {
        // 模拟模型无视硬约束：给被拦镜所在的**生成段**写提示词（video_prompt 在 legacy shots 上）
        const row = core.getDb().prepare(
          'SELECT s.segment_id FROM story_shots s WHERE s.chapter_id = ? AND s.shot_no = 1',
        ).get(ch.id);
        core.getDb().prepare('UPDATE shots SET video_prompt = ? WHERE id = ?')
          .run('无视门禁写出来的提示词', row.segment_id);
        return '已写';
      },
      only: ['video_prompt'], skipVerify: true,
    }),
    (e) => e.code === 'DISPLACEMENT_GATE_VIOLATION' && /镜 1/.test(e.message),
  );
});

test('C4 记录跨重跑仍在：不会因为任务重跑就把未闭合项弄丢', async () => {
  const { p, ch, job } = await seed({ move: true });
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async () => '提示词已写', only: ['video_prompt'], skipVerify: true,
  });
  // 模拟"服务重启/任务重跑"：把提示词子任务置回 pending
  pipeline.mergeTask(job.id, 'video_prompt', { status: 'pending', inputHash: '' });
  let second = '';
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => { second = a.taskInput; return 'again'; },
    only: ['video_prompt'], skipVerify: true,
  });
  assert.match(second, /位移门禁/, '重跑后仍必须拦');
  const list = (core.Jobs.get(job.id).checkpoint || {}).pendingDisplacements || [];
  assert.equal(list.filter((x) => x.status === 'unresolved_blocking').length, 1, '未闭合项不得消失');
});

test('C5 重写该镜且不再声明位移限制 ⇒ 自动解除（有依据）', async () => {
  const { p, ch, job, ctx } = await seed({ move: true });
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { blocking: NO_MOVE })],
  });
  const list = (core.Jobs.get(job.id).checkpoint || {}).pendingDisplacements || [];
  const rec = list.find((x) => Number(x.shot_no) === 1);
  assert.equal(rec.status, 'resolved');
  assert.equal(rec.resolvedBy, 'blocking-rewritten-without-movement');

  let input = '';
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id,
    runner: async (a) => { input = a.taskInput; return 'ok'; },
    only: ['video_prompt'], skipVerify: true,
  });
  assert.ok(!/位移门禁/.test(input), '解除后不得再拦');
});

test('C6 渲染入口也拦：未闭合位移的镜不得生成视频', async () => {
  const { p, job, ctx } = await seed({ move: true });
  const shotId = core.getDb().prepare('SELECT id FROM story_shots WHERE project_id = ? AND shot_no = 1').get(p.id).id;
  await assert.rejects(
    () => tools.runTool(ctx, 'generate_shot_video', { shot_id: shotId }),
    /未闭合的位移限制/,
  );
});
