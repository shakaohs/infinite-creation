// D02-65 P1-2：审计输入必须读到结构化站位/动作（而不是只看画面文本）
//
// 用 stub runner 捕获真实编排器产出的 taskSnapshot，断言：
//   ① 每镜带 shot_blockings（含人物名与六要素）
//   ② 每镜带 shot_actions 与 time_slices
//   ③ 跨节拍边界状态（beatBoundaries）存在且来自数据库
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-p2-audit-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const { runChapterPipeline } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞靠到门边）；'
  + '老周（沙发右侧 · 沙发右端 · 客厅墙面 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼）';
const SUB = '0-2s 阿宁推门进来\n2-4s 「这么晚还没睡？」';

function setup() {
  const p = core.createUserProject({ name: 'p2-audit-' + Date.now() });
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
      anchors: { positions: ['阿宁：画面左', '老周：画面右'], directions: ['门在画面左'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 4, shotRange: '1', beatFunction: '钩子' }],
    },
  }, null, 2));
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01', axis_lock: { line: '阿宁在左，老周在右' } }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({ projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected });
  return { p, ch, job, ctx };
}

const shot = (over) => ({
  idx: 1, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅夜谈。', dialogue: '', narration: '', ...over,
});

test('A1 审计快照读取结构化站位、动作、时间切片（不是只看 visual）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });

  let captured = null;
  const runner = async (args) => {
    if (args.taskType === 'storyboard_audit') captured = args.taskSnapshot;
    // 合法 findings（无 blocking 问题），避免审计判 needs_repair 干扰断言
    return JSON.stringify({ findings: [] });
  };
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id, runner,
    only: ['storyboard_audit'], skipVerify: true,
  });

  assert.ok(captured, '必须真的跑到审计任务');
  const s = captured.shots.find((x) => Number(x.shot_no) === 1);
  assert.ok(s, '快照里必须有第 1 镜');
  assert.equal(s.blockings.length, 2, '审计必须看到两个人的站位行');
  const aning = s.blockings.find((b) => b.name === '阿宁');
  assert.ok(aning, '站位行必须带人物名（不能只有 character_id）');
  assert.equal(aning.position_abs, '门内左侧');
  assert.equal(aning.facing, '面向右');
  assert.match(aning.hand_state, /拎湿伞/);
  assert.ok(Array.isArray(s.actions), '动作数组必须存在（没有动作就是空数组，不能缺字段）');
  assert.equal(s.time_slices.length, 2, '审计必须看到时间切片');
  assert.equal(s.time_slices[1].kind, 'dialogue');
});

test('A2 审计快照带跨节拍边界状态（来自数据库的确定性提取）', async () => {
  const { p, ch, job, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });
  let captured = null;
  const runner = async (args) => {
    if (args.taskType === 'storyboard_audit') captured = args.taskSnapshot;
    return JSON.stringify({ findings: [] });
  };
  await runChapterPipeline({
    projectId: p.id, chapter: ch.title, jobId: job.id, runner,
    only: ['storyboard_audit'], skipVerify: true,
  });

  assert.ok(Array.isArray(captured.beatBoundaries), '必须有 beatBoundaries');
  const b1 = captured.beatBoundaries.find((b) => b.beat === 'b1');
  assert.ok(b1, '第一个节拍必须有边界状态');
  assert.equal(b1.endShotNo, 1);
  const aning = (b1.characters || []).find((c) => c.name === '阿宁');
  assert.ok(aning, '边界状态必须带人物位置（审核据此判断跨拍继承是否正确）');
  assert.equal(aning.position, '门内左侧');
});
