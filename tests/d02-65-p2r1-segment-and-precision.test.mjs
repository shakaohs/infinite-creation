// D02-65 P1-2 R1：多镜段内的站位变化 + 时间轴精度
//
// 守两件事：
//   ① 段内第二镜之后的位置/手部变化必须出现在提示词侧（不能被首镜状态覆盖）
//   ② 1.25s / 1.333s 这类精度不得被四舍五入成 1.3
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-r1-seg-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const tsp = await import(pathToFileURL(path.join(ROOT, 'lib/core/render/time-slices-parse.js')).href);
const blockingMod = await import(pathToFileURL(path.join(ROOT, 'lib/core/render/blocking-parse.js')).href);

const B1 = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿，右手拎湿伞 · 手头：收伞）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼）';
const B2 = '阿宁（沙发左前侧 · 沙发扶手 · 客厅墙 · 面向左 · 站姿，双手扶扶手 · 手头：俯身）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向右 · 坐姿，手放膝上 · 手头：抬头）';

function setup() {
  const p = core.createUserProject({ name: 'r1-seg-' + Date.now() });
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
      beats: [{ id: 'b1', scene_key: 'S01', emotion: '试探', type: '递进', intensity: 4, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' }],
    },
  }, null, 2));
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01', axis_lock: { line: '阿宁在左，老周在右' } }], { origin: 'test' });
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

function segmentOf(chapterTitle, projectId) {
  return core.getDb().prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx').all(projectId, chapterTitle);
}

test('E1 段内第二镜的合法站位变化必须带镜号与依据（确定性还原）', () => {
  // 说明：当前章级投影默认"一镜一段"，所以这段逻辑在默认路径下不会触发；
  // 它服务于显式多镜分段（导演工作台合并段）。这里直接验证还原逻辑本身。
  const bp = blockingMod;
  const a1 = { character_id: 'a', name: '阿宁', position_abs: '门内左侧', anchor_object: '门框边', facing: '面向右', posture: '站姿', hand_state: '拎湿伞', current_task: '收伞' };
  const a2 = { character_id: 'a', name: '阿宁', position_abs: '沙发左前侧', anchor_object: '扶手', facing: '面向左', posture: '站姿', hand_state: '扶扶手', current_task: '俯身' };
  const text = bp.formatBlockingStatementWithChanges([
    { shot_no: 1, rows: [a1], hasTimeline: true },
    { shot_no: 2, rows: [a2], hasTimeline: true },
  ], { axisLockText: '阿宁在左' });

  assert.match(text, /阿宁（门内左侧/, '首镜仍是绝对基准');
  assert.match(text, /镜2 变化：/, '第二镜变化必须带镜号');
  assert.match(text, /阿宁 位置 门内左侧→沙发左前侧/, '位置变化写清旧→新');
  assert.match(text, /阿宁 手部 拎湿伞→扶扶手/, '手部变化不得丢');
  assert.match(text, /依据：本镜时间轴/, '有 time_slices 标为有依据');
});

test('E2 第二镜没有时间轴却改了位置 ⇒ 标"待审核"，不静默当合法', () => {
  const bp = blockingMod;
  const a1 = { character_id: 'a', name: '阿宁', position_abs: '门内左侧', facing: '面向右', posture: '站姿', hand_state: '拎湿伞' };
  const a2 = { character_id: 'a', name: '阿宁', position_abs: '沙发左前侧', facing: '面向左', posture: '站姿', hand_state: '扶扶手' };
  const text = bp.formatBlockingStatementWithChanges([
    { shot_no: 1, rows: [a1], hasTimeline: true },
    { shot_no: 2, rows: [a2], hasTimeline: false },
  ], {});
  assert.match(text, /镜2 变化：/);
  assert.match(text, /无时间轴\/动作依据，待审核/);
});

test('E2b 默认投影是一镜一段：两镜各自为段首（不存在"段内变化"）', async () => {
  const { p, ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { sub_shots: '0-2s 收伞\n2-4s 「还没睡？」', blocking: B1 })],
  });
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(2, { sub_shots: '0-2s 走过去\n2-4s 俯身', blocking: B2 })],
  });
  const segs = segmentOf(ch.title, p.id);
  assert.equal(segs.length, 2, '默认分段 = 一镜一段（本批不改投影分段策略）');
  assert.match(segs[1].blocking, /阿宁（沙发左前侧/, '第二段以自己的站位为基准');
});

test('E3 段内完全没变化 ⇒ 只有段首声明，不堆冗余"变化"行', async () => {
  const { p, ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { sub_shots: '0-2s 收伞\n2-4s 「还没睡？」', blocking: B1 })],
  });
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(2, { sub_shots: '0-2s 站定\n2-4s 抬眼', blocking: B1 })],
  });
  const [seg] = segmentOf(ch.title, p.id);
  assert.doesNotMatch(seg.blocking, /镜2 变化：/);
});

test('E4 时间轴精度：1.25s / 1.333s 不得被四舍五入', () => {
  const s = tsp.parseSubShots('0-1.25s 推门\n1.25-4s 「等你」', { duration: 4 }).slices;
  const text = tsp.formatSlices(s);
  assert.match(text, /0-1\.25s/);
  assert.doesNotMatch(text, /0-1\.3s/, '不许把 1.25 变成 1.3');
  const back = tsp.parseFormattedSlices(text).slices;
  assert.equal(back[0].to, 1.25);
  assert.equal(back[1].from, 1.25);

  const s2 = tsp.parseSubShots('0-1.333s 站定\n1.333-4s 走开', { duration: 4 }).slices;
  assert.equal(s2[0].to, 1.333);
  assert.match(tsp.formatSlices(s2), /1\.333s/);
});

test('E5 段级累加偏移不改变精度', () => {
  const seg = tsp.formatSegmentTimeline([
    { shot_no: 1, story_duration: 1.25, time_slices: [{ from: 0, to: 1.25, kind: 'action', what: 'A' }] },
    { shot_no: 2, story_duration: 2.75, time_slices: [{ from: 0, to: 2.75, kind: 'action', what: 'B' }] },
  ]);
  assert.match(seg, /镜1｜0-1\.25s/);
  assert.match(seg, /镜2｜1\.25-4s/, '偏移 1.25 + 2.75 = 4，不能出现浮点尾巴');
});

test('E6 kind 分类：说话人前缀 / 无引号对白 / 旁白 / 静止 / 动作', () => {
  const cases = [
    ['阿宁：还没睡？', 'dialogue'],
    ['阿宁说：你回来了', 'dialogue'],
    ['旁白：那一年冬天', 'dialogue'],
    ['「等你。」', 'dialogue'],
    ['站定·静止', 'hold'],
    ['推门进来', 'action'],
  ];
  for (const [text, want] of cases) {
    assert.equal(tsp.classifyKind(text).kind, want, text);
  }
  // 纯静态名词：给 action 但可信度必须低，并产生 issue
  const r = tsp.parseSubShots('0-2s 一把伞\n2-4s 湿地板', { duration: 4 });
  assert.equal(r.slices[0].kindConfidence, 'low');
  assert.ok(r.issues.some((i) => i.code === 'KIND_UNCERTAIN'), '不能默认认为分类可靠');
});

test('E7 镜头栏位名不得被当成说话人（镜头：推进 ≠ 台词）', () => {
  assert.equal(tsp.classifyKind('镜头：缓慢推进').kind, 'action');
  assert.equal(tsp.classifyKind('机位：正侧').kind, 'action');
});
