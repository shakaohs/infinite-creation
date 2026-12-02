// D02-65 P1-2：sub_shots → time_slices → 投影 → 提示词输入的真实链路
//
// 守的是"下一阶段真的消费了这些数据"：
//   ① 写入：sub_shots 文本 → time_slices（结构化），坏时间轴整批回滚
//   ② 投影：time_slices → legacy `shots.sub_shots` 可读文本（不是 JSON 串）
//   ③ 投影：shot_blockings → legacy `shots.blocking` 段首站位声明（不是空串）
//   ④ 局部更新：只改台词不清空时间轴与站位
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-p2-chain-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);
const tsp = await import(pathToFileURL(path.join(ROOT, 'lib/core/render/time-slices-parse.js')).href);

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞靠到门边）；'
  + '老周（沙发右侧 · 沙发右端 · 客厅墙面 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼）';
const SUB = '0-2s 阿宁推门进来，湿伞滴着水\n2-4s 「这么晚还没睡？」';

function setup() {
  const p = core.createUserProject({ name: 'p2-chain-' + Date.now() });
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
  return { p, ch, ctx };
}

const shot = (over) => ({
  idx: 1, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅夜谈，阿宁在画左，老周在画右。', dialogue: '', narration: '', ...over,
});

function storyShotOf(chId) {
  return core.getDb().prepare('SELECT * FROM story_shots WHERE chapter_id = ? ORDER BY shot_no').all(chId);
}
function segmentOf(chapterTitle, projectId) {
  return core.getDb().prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx').all(projectId, chapterTitle);
}

test('D1 sub_shots 写入 time_slices：结构化、秒制、kind 合法', async () => {
  const { ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });
  const [s] = storyShotOf(ch.id);
  const slices = JSON.parse(s.time_slices || '[]');
  assert.equal(slices.length, 2);
  assert.deepEqual(slices.map((x) => x.kind), ['action', 'dialogue']);
  assert.equal(slices[0].from, 0);
  assert.equal(slices[1].to, 4);
  assert.match(slices[0].what, /推门/);
  assert.equal(slices[1].what, '「这么晚还没睡？」', '台词必须原样保留');
  for (const x of slices) assert.ok(tsp.TIME_SLICE_KINDS.includes(x.kind));
});

test('D2 投影：段行 sub_shots 是可读时间轴（不是 JSON 串），保留镜号与时间点', async () => {
  const { p, ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });
  const [seg] = segmentOf(ch.title, p.id);
  assert.ok(seg, '必须投影出段');
  assert.ok(seg.sub_shots && seg.sub_shots.trim(), '单镜段也必须有时间轴，不能为空');
  assert.ok(!seg.sub_shots.includes('{"from"'), '不得把原始 JSON 直接拼进提示词侧：' + seg.sub_shots);
  assert.match(seg.sub_shots, /镜1｜0\.0-2\.0s｜action｜/);
  assert.match(seg.sub_shots, /2\.0-4\.0s｜dialogue｜「这么晚还没睡？」/);
});

test('D3 投影：段行 blocking 是段首站位声明（不是空串），含六要素与轴线', async () => {
  const { p, ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });
  const [seg] = segmentOf(ch.title, p.id);
  assert.ok(seg.blocking && seg.blocking.trim(), 'blocking 不能再是空串');
  assert.match(seg.blocking, /（/);
  assert.match(seg.blocking, /门内左侧/);
  assert.match(seg.blocking, /面向右，看向沙发方向/);
  assert.match(seg.blocking, /站姿，右手拎湿伞/);
  assert.match(seg.blocking, /手头：/);
  assert.match(seg.blocking, /轴线锁定：/, '场次基线有轴线时必须带上');
});

test('D4 局部更新（只改台词）不得清空时间轴与站位', async () => {
  const { ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: SUB, blocking: BLOCKING })],
  });
  const before = storyShotOf(ch.id)[0];
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ dialogue: '阿宁：还没睡？' })],
  });
  const after = storyShotOf(ch.id)[0];
  assert.equal(after.time_slices, before.time_slices, '没提交 sub_shots 就不能动 time_slices');
  const blockings = core.getDb().prepare('SELECT COUNT(*) AS n FROM shot_blockings WHERE shot_id = ?').get(before.id).n;
  assert.equal(Number(blockings), 2, '没提交 blocking 就不能清空已有站位');
});

test('D5 时间轴断档/未覆盖时长：整批回滚，镜也不写', async () => {
  const { p, ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', {
      chapter: '第1章', shots: [shot({ sub_shots: '0-2s 推门\n3-4s 坐下', blocking: BLOCKING })],
    }),
    /时间轴无法转成结构化切片|断档/,
  );
  assert.equal(storyShotOf(ch.id).length, 0);
  assert.equal(segmentOf(ch.title, p.id).length, 0);
  assert.equal(
    Number(core.getDb().prepare('SELECT COUNT(*) AS n FROM shot_blockings b JOIN story_shots s ON s.id=b.shot_id WHERE s.project_id=?').get(p.id).n),
    0,
  );
});

test('D6 时间轴解析不出：不回退成"整段当一个切片"，也不部分落库', async () => {
  const { ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', {
      chapter: '第1章', shots: [shot({ sub_shots: '阿宁推门，然后坐下', blocking: BLOCKING })],
    }),
    /没有可识别的时间区间|无法识别的时间区间|SUB_SHOTS_INVALID/,
  );
  assert.equal(storyShotOf(ch.id).length, 0);
});

test('D7 round-trip：结构化切片 → 可读文本 → 解析回来，内容与时间不丢', async () => {
  const { ch, ctx } = setup();
  // 4s 镜最多 2 个切点（既有 P1-1 密度机检），这里测"写库后 round-trip"
  const src = '0-2s 推门｜中景\n2-4s 「还没睡？」';
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot({ sub_shots: src, blocking: BLOCKING })],
  });
  const [s] = storyShotOf(ch.id);
  const original = JSON.parse(s.time_slices).map(({ from, to, kind, what }) => ({ from, to, kind, what }));

  const text = tsp.formatSlices(original);
  const back = tsp.parseFormattedSlices(text).slices.map(({ from, to, kind, what }) => ({ from, to, kind, what }));
  assert.deepEqual(back, original, 'round-trip 必须逐项一致');
});

test('D7b round-trip（纯解析）：hold 与小数秒同样不丢', () => {
  const slices = tsp.parseSubShots('0-1.5s 站定·静止\n1.5s-4.0s 转身走向沙发', { duration: 4 }).slices;
  assert.equal(slices[0].kind, 'hold', '静止类必须判 hold');
  assert.equal(slices[0].to, 1.5);
  const text = tsp.formatSlices(slices);
  const back = tsp.parseFormattedSlices(text).slices;
  assert.deepEqual(
    back.map(({ from, to, kind, what }) => ({ from, to, kind, what })),
    slices.map(({ from, to, kind, what }) => ({ from, to, kind, what })),
  );
});

test('D8 段级时间轴：多镜按镜序累加偏移，镜号保留', () => {
  const rows = [
    { shot_no: 1, story_duration: 2, time_slices: [{ from: 0, to: 2, kind: 'action', what: 'A' }] },
    { shot_no: 2, story_duration: 3, time_slices: [{ from: 0, to: 3, kind: 'hold', what: 'B' }] },
  ];
  const seg = tsp.formatSegmentTimeline(rows);
  assert.match(seg, /镜1｜0\.0-2\.0s｜action｜A/);
  assert.match(seg, /镜2｜2\.0-5\.0s｜hold｜B/);
});
