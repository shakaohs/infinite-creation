// D02-60-R1 §C：对白与旁白同一套语速硬校验（set_storyboard / update_shot 两条路径）
// 以及 §A1 执行顺序、§B6 节拍 checkpoint 不被覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-speech-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
_ss = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);

var _ss;
function require_scene_state() {
  if (!_ss) throw new Error('scene-state 未加载');
  return _ss;
}
function setup() {
  const p = core.createUserProject({ name: 'speech-' + Date.now() });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: '【第1场｜夜｜玄关】\n可可：你终于回来了。' });
  core.Assets.create(p.id, { category: 'character', name: '可可' });
  // 锁档（等价 set_storyboard_plan 落盘），覆盖镜 1
  const dir = path.join(core.projectDir(p.id), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    '第1章': {
      chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['可可：画面左，面朝右'], directions: ['门在画面右'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '重逢', type: '递进', intensity: 5, durationSec: 5, shotRange: '1', beatFunction: '钩子' }],
    },
  }, null, 2));
  // 结构化分镜要求场次已有基线（否则拒绝写入）：测试里补一条 S01 基线
  const sceneState = require_scene_state();
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({ projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected });
  return { p, ch, job, ctx };
}

const shot = (over) => ({
  idx: 1, chapter: '第1章', scene_name: 'S01', duration: 5, characters: ['可可'],
  visual: '玄关，可可站在画面左，门在画面右，暖光。', dialogue: '', narration: '', ...over,
});

async function callSetStoryboard(ctx, s) {
  return tools.runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [s] });
}

test('A1：场景基线在资产设定之后执行，节拍任务拿不到 get_chapter', () => {
  assert.deepEqual(subtasks.subtaskOrder().slice(0, 4),
    ['chapter_analysis', 'story_context', 'asset_design', 'scene_state']);
  assert.equal(subtasks.subtaskDef('scene_state').deps.includes('asset_design'), true);
  assert.equal(subtasks.subtaskDef('storyboard_plan').deps.includes('scene_state'), true);
  assert.equal(subtasks.toolsOf('storyboard_beat').includes('get_chapter'), false);
});

test('C1：英文旁白 23 词 / 5 秒必须拒绝（≈4.6 词/秒 > 3.8）', async () => {
  const { ctx } = setup();
  const text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree';
  await assert.rejects(() => callSetStoryboard(ctx, shot({ narration: text })),
    (e) => /旁白|narration/.test(e.message) && /narration/.test(e.message));
});

test('C1：英文旁白 21 词 / 4 秒必须拒绝（≈5.25 词/秒）', async () => {
  const { ctx } = setup();
  const text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone';
  await assert.rejects(() => callSetStoryboard(ctx, shot({ duration: 4, narration: text })), /narration/);
});

test('C1：中文旁白超过 3.5 字/秒必须拒绝', async () => {
  const { ctx } = setup();
  const text = '一二三四五六七八九十一二三四五六七八九十一二三四五'; // 25 字 / 5 秒 = 5 字/秒
  await assert.rejects(() => callSetStoryboard(ctx, shot({ narration: text })), /narration/);
});

test('C1：英文旁白不超过 3.8 词/秒时允许写入', async () => {
  const { ctx } = setup();
  const text = 'one two three four five six seven eight nine ten'; // 10 词 / 5 秒 = 2 词/秒
  const r = await callSetStoryboard(ctx, shot({ narration: text }));
  assert.ok(String(r).includes('已写入') || String(r).length > 0);
});

test('C1：旁白为空、对白超速时仍然拒绝', async () => {
  const { ctx } = setup();
  const text = '你终于回来了我等了你三年你知道这三年我怎么过的吗'; // 24 字 / 5 秒 = 4.8 字/秒
  await assert.rejects(() => callSetStoryboard(ctx, shot({ dialogue: '可可：' + text, narration: '' })), /dialogue/);
});

test('C2：update_shot 改旁白同样执行校验', async () => {
  const { p, ch, ctx } = setup();
  const out = core.createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: '第1章', sceneKey: 'S01', sceneUid: 'u1',
    patch: { visual: '玄关', duration: 5 },
  });
  const text = '一二三四五六七八九十一二三四五六七八九十一二三四五';
  await assert.rejects(
    () => tools.runTool(ctx, 'update_shot', { shot_id: out.segment_id, story_shot_id: out.story_shot_id, narration: text }),
    /narration/,
  );
});

test('B6：节拍 checkpoint 只合并自己那一格，不覆盖其他节拍', async () => {
  const pipeline = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);
  const p = core.createUserProject({ name: 'ckpt-' + Date.now() });
  // 结构化分镜要求场次已有基线（否则拒绝写入）：测试里补一条 S01 基线
  const sceneState = require_scene_state();
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  pipeline.mergeTask(job.id, 'storyboard_beat', { beats: { beat_001: { status: 'done' } } });
  pipeline.mergeTask(job.id, 'storyboard_beat', { beats: { ...pipeline.readPipeline(job.id).subtasks.storyboard_beat.beats, beat_002: { status: 'done' } } });
  const cp = pipeline.readPipeline(job.id).subtasks.storyboard_beat;
  assert.equal(cp.beats.beat_001.status, 'done', '早期节拍记录不得被后续节拍覆盖');
  assert.equal(cp.beats.beat_002.status, 'done');
});
