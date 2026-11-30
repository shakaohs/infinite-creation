// D53-05：Agent 结构化创作链的 A3 生产接线
//
// 证明的不是"模块能被调用"，而是三条真实入口：
//   ① `set_storyboard`（structured_spec=1）按 role 写 shot_assets；
//   ② `update_shot` 的六个 *_ids 落 shot_assets（按 role 增量，不误删其他 role）；
//   ③ `get_shot` 读侧返回库里真实的绑定。
// 以及两条边界：资产校验失败 ⇒ 镜内容与资产一起回滚；legacy 项目不受影响。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d53-agent-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../lib/agent/tools.js');
const { setStructuredSpec } = await import('../lib/core/structured-spec.js');

const { getDb, Projects, Chapters, Assets, Shots, createStructuredShot, upsertSceneStates } = core;
const db = getDb();
let seq = 0;

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(projectId) {
  const ctx = createToolRuntime({ projectId });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}

const plan = (chapter) => ({
  chapter, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' }],
});

function mk(structured = true) {
  seq += 1;
  const p = Projects.create({ name: 'D53-agent-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  const heroA = Assets.create(p.id, { category: 'character', name: '甲-' + seq });
  const heroB = Assets.create(p.id, { category: 'character', name: '乙-' + seq });
  const prop = Assets.create(p.id, { category: 'prop', name: '输液架-' + seq });
  const voice = Assets.create(p.id, { category: 'voice', name: '低沉-' + seq });
  return { p, ch, scene, heroA, heroB, prop, voice };
}

const bindings = (shotId) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ? ORDER BY role, order_no').all(shotId);
const has = (shotId, role, assetId) => bindings(shotId).some((b) => b.role === role && b.asset_id === assetId);
const roleCount = (shotId, role) => bindings(shotId).filter((b) => b.role === role).length;

test('D53-AG-01 set_storyboard：角色/道具/场景按 role 写入 shot_assets', async () => {
  const { p, ch, scene, heroA, prop } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', plan('第1章'));
  const out = await runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [{
      idx: 1, scene_name: 'S01', visual: '病房冷光', camera: '中景，正面平视', duration: 4,
      characters: [heroA.name], props: [prop.name], scenes: [scene.name],
    }],
  });
  assert.match(out, /资产引用按 role 增量写入/);
  const ss = db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no').get(p.id);
  assert.ok(has(ss.id, 'character', heroA.id));
  assert.ok(has(ss.id, 'prop', prop.id));
  assert.ok(has(ss.id, 'scene', scene.id));
  // D56-01 起镜写完即投影：这里必然有 1 段（1 镜 1 段），但它是**投影**产出的 ——
  // 判据不是"有没有行"，而是"有没有走 legacy 写入口"：`shot` 审计零增量。
  assert.equal(Shots.list(p.id).length, 1, '1 镜 1 段，由章级投影建立');
  assert.deepEqual(core.listChanges(p.id, { entity: 'shot', limit: 50 }), [],
    '段不得由 legacy 写入口产生（否则必有 shot 审计）');
});

test('D53-AG-02 set_storyboard 二次提交只带角色：道具绑定不被清掉', async () => {
  const { p, heroA, heroB, prop } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', plan('第1章'));
  const base = { idx: 1, scene_name: 'S01', visual: 'v', camera: '中景', duration: 4 };
  await runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [{ ...base, characters: [heroA.name], props: [prop.name] }] });
  let ss = db.prepare('SELECT * FROM story_shots WHERE project_id = ?').get(p.id);
  assert.ok(has(ss.id, 'prop', prop.id));

  // 只提交角色（换成乙）——道具必须保留
  await runTool(ctx, 'set_storyboard', { chapter: '第1章', shots: [{ ...base, characters: [heroB.name] }] });
  ss = db.prepare('SELECT * FROM story_shots WHERE project_id = ?').get(p.id);
  assert.ok(has(ss.id, 'prop', prop.id), '未提交的 role 不得被清空');
  assert.ok(has(ss.id, 'character', heroB.id));
  assert.equal(has(ss.id, 'character', heroA.id), false, '同一 role 是集合更新');
  assert.equal(roleCount(ss.id, 'character'), 1);
});

test('D53-AG-03 update_shot：六个 *_ids 落 shot_assets；只带 voice 时角色不被删', async () => {
  const { p, ch, heroA, voice } = mk();
  const r = createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: ch.title, sceneKey: 'S01', sceneUid: 'scn-ag3',
    patch: { visual: '原始', duration: 4, character_ids: [heroA.id] },
  });
  assert.ok(has(r.story_shot_id, 'character', heroA.id), '复合入口写入角色（既有能力）');

  const ctx = ctxOf(p.id);
  await runTool(ctx, 'update_shot', { shot_id: r.segment_id, story_shot_id: r.story_shot_id, audio_ids: [voice.id] });
  assert.ok(has(r.story_shot_id, 'character', heroA.id), '只提交 voice，角色必须保留');
  assert.ok(has(r.story_shot_id, 'voice', voice.id));
});

test('D53-AG-04 update_shot：显式空数组清空该 role', async () => {
  const { p, ch, heroA } = mk();
  const r = createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: ch.title, sceneKey: 'S01', sceneUid: 'scn-ag4',
    patch: { visual: 'v', duration: 4, character_ids: [heroA.id] },
  });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'update_shot', { shot_id: r.segment_id, story_shot_id: r.story_shot_id, character_ids: [] });
  assert.equal(roleCount(r.story_shot_id, 'character'), 0);
});

test('D53-AG-05 get_shot 读侧返回真实绑定', async () => {
  const { p, ch, heroA } = mk();
  const r = createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: ch.title, sceneKey: 'S01', sceneUid: 'scn-ag5',
    patch: { visual: 'v', duration: 4, character_ids: [heroA.id] },
  });
  const raw = await runTool(ctxOf(p.id), 'get_shot', { shot_id: r.segment_id });
  const out = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const assets = out.story_shots[0].assets;
  assert.ok(assets.some((a) => a.role === 'character' && a.asset_id === heroA.id), '读侧必须反映 shot_assets');
});

test('D53-AG-06 资产非法 ⇒ 镜内容与绑定一起回滚（不半成功）', async () => {
  const { p, ch, heroA } = mk();
  const r = createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: ch.title, sceneKey: 'S01', sceneUid: 'scn-ag6',
    patch: { visual: '原始', duration: 4, character_ids: [heroA.id] },
  });
  const ctx = ctxOf(p.id);
  await assert.rejects(
    () => runTool(ctx, 'update_shot', {
      shot_id: r.segment_id, story_shot_id: r.story_shot_id,
      visual: '改后', character_ids: ['no-such-asset'],
    }),
    (e) => e.code === 'ASSET_NOT_FOUND',
  );
  const ss = db.prepare('SELECT visual_content FROM story_shots WHERE id = ?').get(r.story_shot_id);
  assert.equal(ss.visual_content, '原始', '镜内容必须随资产失败一起回滚');
  assert.ok(has(r.story_shot_id, 'character', heroA.id), '原绑定保持不变');
});

test('D53-AG-07 legacy 项目：update_shot 不碰 shot_assets', async () => {
  const { p, ch } = mk(false);
  const s = Shots.create(p.id, { chapter: ch.title, visual: 'v', duration: 4 }, { writer: 'creative' });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'update_shot', { shot_id: s.id, visual: '改后' });
  assert.equal(Shots.get(s.id).visual, '改后');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ?').get(p.id).n), 0, 'legacy 不产生 Stage 3 镜');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id = ?').get(s.id).n), 0, 'legacy 段不写 shot_assets');
});
