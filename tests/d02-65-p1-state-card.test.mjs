// D02-65 P1：确定性连续性状态卡
//
// 这组用例守住"状态卡不是模型编的"：
//   ① 每个字段来自 story_shots / shot_blockings / scene_states / shot_assets
//   ② 缺失字段必须标 unknown，不得留空冒充"没有这件事"
//   ③ 与上一镜实际数据一致（换镜后状态卡跟着变）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-p1-card-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞靠到门边）；'
  + '老周（沙发右侧 · 沙发右端 · 客厅墙面 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼）';

function setup(nShots = 1) {
  const p = core.createUserProject({ name: 'p1-card-' + Date.now() });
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
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 9, shotRange: '1-' + nShots, beatFunction: '钩子' }],
    },
  }, null, 2));
  sceneState.upsertSceneStates(p.id, [{
    scene_key: 'S01', axis_lock: { line: '沙发在画右、门在画左' },
    fixtures: [{ name: '沙发', zone: [0.55, 0.45, 0.95, 0.85] }],
  }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({ projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected });
  return { p, ch, ctx };
}

const shot = (idx, over) => ({
  idx, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅夜谈。', dialogue: '', narration: '', ...over,
});

test('C1 状态卡：人物位置/朝向/手部来自真实 shot_blockings，且带来源标记', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });

  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S01' });
  assert.equal(card.available, true);
  assert.equal(card.shot.shot_no, 1);
  assert.equal(card.characters.length, 2);

  const aning = card.characters.find((c) => c.name === '阿宁');
  assert.equal(aning.position_abs, '门内左侧');
  assert.equal(aning.facing, '面向右');
  assert.equal(aning.gaze_target, '沙发方向');
  assert.match(aning.hand_state, /拎湿伞/);
  assert.equal(card.source.characters, 'shot_blockings', '必须标出事实来源');
  assert.equal(card.source.scene, 'scene_states');
});

test('C2 状态卡带上场次基线与固定物（供下一拍判断家具位置）', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S01' });
  assert.equal(card.scene.scene_key, 'S01');
  assert.ok(card.scene.axis_lock, '轴线锁必须带出');
  assert.equal(card.scene.fixtures.length, 1);
});

test('C3 缺失字段标 unknown，不得留空当"没这回事"', async () => {
  const { p, ch, ctx } = setup(2);
  // 只写两个人的位置，不写朝向/手部
  const sparse = '阿宁（门内左侧）；老周（沙发右侧）';
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: sparse })] });

  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S01' });
  const aning = card.characters.find((c) => c.name === '阿宁');
  assert.equal(aning.position_abs, '门内左侧');
  assert.equal(aning.facing, null, '没写就是 null');
  assert.ok(card.unknowns.some((u) => /阿宁\.facing/.test(u)), '未知项必须点名：' + card.unknowns.join('|'));
});

test('C4 没有上一镜：明确 available=false，不返回空对象冒充状态', () => {
  const { p, ch } = setup(1);
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 1 });
  assert.equal(card.available, false);
  assert.match(card.reason, /之前没有任何已写入的镜/);
});

test('C5 状态卡跟随最后一镜：改第二镜站位后，卡里的位置随之改变', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  const moved = '阿宁（沙发左前侧 · 沙发扶手 · 客厅墙 · 面向左，看向老周 · 站姿，双手扶扶手 · 手头：俯身）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向右 · 坐姿，手放膝上 · 手头：抬头）';
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(2, { blocking: moved })] });

  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 3, targetSceneKey: 'S01' });
  assert.equal(card.shot.shot_no, 2);
  const aning = card.characters.find((c) => c.name === '阿宁');
  assert.equal(aning.position_abs, '沙发左前侧');
  assert.equal(aning.facing, '面向左');
});

test('C6 同场景：给出目标场景且与上一镜一致 ⇒ 继承人物站位（后端已比较）', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S01' });
  assert.equal(card.available, true);
  assert.equal(card.scene_verified, true);
  assert.equal(card.previous_scene_key, 'S01');
  assert.ok(card.characters.find((c) => c.name === '阿宁'));
});

test('C7 跨场景：目标场景不同 ⇒ 不继承上一场景人物空间状态', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  // 新场景要有基线（否则 unknowns 会写"目标场景没有基线"，那是另一条断言）
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S02' }], { origin: 'test' });
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S02' });

  assert.equal(card.available, false, '换场次不得给出可继承的人物状态');
  assert.equal(card.scene_changed, true);
  assert.equal(card.previous_scene_key, 'S01');
  assert.equal(card.target_scene_key, 'S02');
  assert.equal(card.characters, undefined, '不得携带上一场景的人物位置');
  assert.ok(card.target_scene, '必须附新场景基线供重建');
});

test('C8 目标场景未知：不猜、也不交出上一镜空间状态（后端硬边界）', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2 });
  assert.equal(card.available, false, '没给目标场景就不能继承');
  assert.equal(card.scene_verified, false);
  assert.match(card.reason, /未提供本节拍的目标场景/);
  // 不能通过任何字段变相泄漏上一场景的位置数据
  assert.equal(card.characters, undefined);
  assert.equal(card.actions, undefined);
  assert.equal(card.shot, undefined);
  const serialized = JSON.stringify(card);
  assert.ok(!serialized.includes('门内左侧'), '不得携带上一镜 position');
  assert.ok(!serialized.includes('站姿'), '不得携带上一镜 posture');
});

test('C9 上一镜 scene_key 为空：不得凭"空==空"认定同场景', async () => {
  const { p, ch, ctx } = setup(2);
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot(1, { blocking: BLOCKING })] });
  // 人为抹掉上一镜场次身份（模拟旧数据/异常写入）
  core.getDb().prepare('UPDATE story_shots SET scene_key = ? WHERE chapter_id = ?').run('', ch.id);
  const card = core.buildStateCardAt({ projectId: p.id, chapterId: ch.id, beforeShotNo: 2, targetSceneKey: 'S01' });
  assert.equal(card.available, false, '上一镜场景未知 ⇒ 不允许继承');
  assert.match(card.reason, /没有 scene_key/);
  assert.equal(card.characters, undefined);
  assert.equal(card.target_scene_key, 'S01');
});
