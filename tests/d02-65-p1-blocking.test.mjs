// D02-65 P1：段首站位声明（blocking）真实落库
//
// 这组用例守两件事：
//   ① `blocking` 不再被结构化写入路径丢弃 —— 必须真的进 `shot_blockings`，且字段对得上
//   ② 解析不了就报错回滚，不允许"看起来写了站位、库里一条都没有"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-p1-blocking-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);

const BLOCKING = '阿宁（门内左侧 · 入户门内侧门框边 · 身后为入户门与玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞尖靠到门边地上）；'
  + '老周（沙发右侧 · 坐在沙发右端 · 背后为客厅墙面与关闭的阳台门 · 面向左 · 坐姿，双手搭在膝上 · 手头：抬眼看向门口）；'
  + '轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧，全段禁越轴；位移仅限：阿宁原位，老周原位';

function setup() {
  const p = core.createUserProject({ name: 'p1-blocking-' + Date.now() });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: '【第1场｜夜｜客厅】\n阿宁：还没睡？\n老周：等你。' });
  core.Assets.create(p.id, { category: 'character', name: '阿宁' });
  core.Assets.create(p.id, { category: 'character', name: '老周' });
  const dir = path.join(core.projectDir(p.id), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    '第1章': {
      chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['阿宁：画面左', '老周：画面右'], directions: ['门在画面左'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 5, shotRange: '1', beatFunction: '钩子' }],
    },
  }, null, 2));
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({
    projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected,
  });
  return { p, ch, ctx };
}

const shot = (over) => ({
  idx: 1, chapter: '第1章', scene_name: 'S01', duration: 5, characters: ['阿宁', '老周'],
  visual: '客厅夜谈，阿宁在画左站着，老周在画右坐着。', dialogue: '', narration: '', ...over,
});

function blockingsOf(p, chapterId) {
  return core.getDb().prepare(
    'SELECT b.* FROM shot_blockings b JOIN story_shots s ON s.id = b.shot_id WHERE s.chapter_id = ? ORDER BY s.shot_no, b.character_id',
  ).all(chapterId);
}

test('B1 正常 blocking：两端声明各落一行，六要素字段对得上', async () => {
  const { p, ch, ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: BLOCKING })] });
  assert.match(out, /段首站位已结构化写入 shot_blockings/);

  const rows = blockingsOf(p, ch.id);
  assert.equal(rows.length, 2, '两个角色应各有一行');
  const aning = rows.find((r) => r.position_abs === '门内左侧');
  assert.ok(aning, '阿宁那行应按位置落库');
  assert.equal(aning.facing, '面向右');
  assert.equal(aning.gaze_target, '沙发方向');
  assert.equal(aning.posture, '站姿');
  assert.match(aning.hand_state, /拎湿伞/);
  assert.match(aning.current_task, /伞尖/);
  assert.equal(aning.anchor_object, '入户门内侧门框边');
  assert.equal(Number(aning.in_frame), 1);

  const laozhou = rows.find((r) => r.position_abs === '沙发右侧');
  assert.ok(laozhou);
  assert.equal(laozhou.posture, '坐姿');
  assert.match(laozhou.hand_state, /双手搭在膝上/);
});

test('B2 写后复核读的是数据库：镜数与行数必须与回执一致', async () => {
  const { p, ch, ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: BLOCKING })] });
  assert.match(out, /写后复核 1 镜共 2 条/);
  const n = core.getDb().prepare('SELECT COUNT(*) AS n FROM shot_blockings b JOIN story_shots s ON s.id=b.shot_id WHERE s.chapter_id=?').get(ch.id).n;
  assert.equal(Number(n), 2);
});

test('B3 blocking 为空不阻断，但回执必须点名（不允许假装写了站位）', async () => {
  const { ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: '' })] });
  assert.match(out, /没有提交段首站位声明/);
});

test('B4 blocking 写了但解析不出 ⇒ 抛错并回滚（不许留下有镜无站位的半成品）', async () => {
  const { p, ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: '阿宁站左边，老周坐右边' })] }),
    /无法解析成结构化站位|BLOCKING_UNPARSEABLE/,
  );
  const n = core.getDb().prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(ch.id).n;
  assert.equal(Number(n), 0, '解析失败必须整批回滚，不能只写镜不写站位');
  assert.equal(blockingsOf(p, ch.id).length, 0);
});

test('B5 角色名对不上资产：整镜拒绝（不猜 id、也不允许部分角色混过去）', async () => {
  const { p, ch, ctx } = setup();
  const text = '阿宁（门内左侧 · 门框边 · 门后 · 面向右 · 站姿 · 手头：拎伞）；路人甲（画右 · 门口 · 墙边 · 面向左 · 站姿 · 手头：无）';
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: text })] }),
    /未能解析|不在本镜角色资产里/,
  );
  assert.equal(blockingsOf(p, ch.id).length, 0, '存在未解析角色时不得写入任何站位');
  const n = core.getDb().prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(ch.id).n;
  assert.equal(Number(n), 0, '整批回滚，不留半成品');
});

test('B6 同一镜重写 blocking：整组替换，旧角色不会残留', async () => {
  const { p, ch, ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: BLOCKING })] });
  assert.equal(blockingsOf(p, ch.id).length, 2);
  const onlyAning = '阿宁（门边 · 门框 · 玄关墙 · 面向左 · 站姿 · 手头：收伞）';
  await tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [shot({ blocking: onlyAning })] });
  const rows = blockingsOf(p, ch.id);
  assert.equal(rows.length, 1, '整组替换语义：未出现的角色应被删除');
  assert.equal(rows[0].facing, '面向左');
});
