// D02-54 · H-07 结构化导入接管（SQLite 专项）
//
// 覆盖任务书 §三 D54-05 的 12 项：写入、六类资产、章级投影、幂等投影、资产缺失回滚、
// 场次基线缺失回滚、跨项目资产拒绝、投影失败整批回滚、追加不删既有、重复镜号拒绝、
// legacy 回归、失败不留新建资产。另加两条「本阶段不支持」的显式阻断（replace / mergeSegments）。
//
// 判定口径：所有失败用例都断言「一笔都不落库」—— story_shots / shot_assets / assets / shots /
// change_logs 五处计数与集合前后一致，而不只是"抛了错"。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d54-import-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const {
  getDb, Projects, Chapters, Assets, Shots, setStructuredSpec, listChanges,
  upsertSceneStates, importStoryboardStructured, importStoryboard, projectChapterUnits,
} = core;
const { deleteStoryShot, insertStoryShot } = await import('../lib/core/render/global-no.js');

const db = getDb();
let seq = 0;

function mkStructured({ scenes = ['病房'], script = '' } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd54-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  if (script) Chapters.update(ch.id, { novel: script });
  const sceneAssets = {};
  for (const key of scenes) {
    const a = Assets.create(p.id, { category: 'scene', name: key });
    upsertSceneStates(p.id, ch, [{ scene_key: key, scene_id: a.id }]);
    sceneAssets[key] = a;
  }
  return { p, ch, sceneAssets };
}

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const assetsOf = (pid) => db.prepare('SELECT * FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY shot_id, role').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);
const assetCount = (pid) => Number(db.prepare('SELECT COUNT(*) AS n FROM assets WHERE project_id = ?').get(pid).n);
const logCount = (pid) => listChanges(pid, { limit: 1000 }).length;

/** 一次失败尝试的前后快照：五处计数 + 全量行 id 集合 */
function snap(pid) {
  return {
    shots: rowsOf(pid).map((r) => r.id),
    bindings: assetsOf(pid).map((r) => `${r.shot_id}:${r.role}:${r.asset_id}`),
    segs: segsOf(pid).map((r) => r.id),
    assets: assetCount(pid),
    logs: logCount(pid),
  };
}

test('D54-01 三行导入：写 3 条 story_shots，镜号/全局号/场次身份全部就位', () => {
  const { p, ch, sceneAssets } = mkStructured();
  Assets.create(p.id, { category: 'character', name: '罗克珊' });
  const r = importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 她躺着 | 罗克珊：你来了 | 4 | 罗克珊 |',
    '| 2 | 病房 | 她转头 |  | 3 | 罗克珊 |',
    '| 3 | 病房 | 门开了 |  | 2 | 罗克珊 |',
  ]), { replace: false });

  const rows = rowsOf(p.id);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 3]);
  assert.deepEqual(rows.map((x) => x.global_no), [1, 2, 3]);
  assert.deepEqual(rows.map((x) => x.scene_key), ['病房', '病房', '病房']);
  assert.equal(new Set(rows.map((x) => x.scene_uid)).size, 1, '同场次的镜必须指向同一个 scene_uid');
  assert.equal(rows[0].scene_uid.length > 0, true);
  assert.equal(rows[0].scene_id, sceneAssets['病房'].id, 'scene_id 取基线关联的场景资产');
  assert.deepEqual(rows.map((x) => x.visual_content), ['她躺着', '她转头', '门开了']);
  assert.deepEqual(rows.map((x) => x.story_duration), [4, 3, 2]);
  assert.deepEqual(rows.map((x) => x.spec_source), ['manual', 'manual', 'manual'], '人写的分镜表 = manual');
  assert.equal(r.written, 3);
  // 导入只写 Stage 3 创作表；生成段是投影产物
  assert.equal(segsOf(p.id).length, 3);
});

test('D54-02 六类资产：表里出现的类别绑到真实 asset_id，未出现的类别不绑', () => {
  const { p, ch } = mkStructured();
  const hero = Assets.create(p.id, { category: 'character', name: '罗克珊' });
  const outfit = Assets.create(p.id, { category: 'costume', name: '病号服', parent_id: hero.id });
  const age = Assets.create(p.id, { category: 'age', name: '病中', parent_id: hero.id });
  const prop = Assets.create(p.id, { category: 'prop', name: '呼吸机' });
  const voice = Assets.create(p.id, { category: 'voice', name: '低哑女声' });
  const bgm = Assets.create(p.id, { category: 'music', name: '片头曲' });

  const table = ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 | 场景 | 道具 | 服装 | 年龄 | 音频 |', '|---|---|---|---|---|---|---|---|---|---|---|',
    '| 1 | 病房 | 她躺着 | 罗克珊：嗯 | 4 | 罗克珊 | 病房 | 呼吸机 | 病号服 | 病中 | 低哑女声、片头曲 |'].join('\n');
  importStoryboardStructured(p.id, ch.title, table, { replace: false });

  const binds = assetsOf(p.id);
  const byRole = (role) => binds.filter((b) => b.role === role).map((b) => b.asset_id);
  assert.deepEqual(byRole('character'), [hero.id]);
  assert.deepEqual(byRole('scene'), [Assets.list(p.id).find((a) => a.category === 'scene').id]);
  assert.deepEqual(byRole('prop'), [prop.id]);
  assert.deepEqual(byRole('costume'), [outfit.id]);
  assert.deepEqual(byRole('age'), [age.id]);
  assert.deepEqual(byRole('voice'), [voice.id], 'audio 列里只有 voice 类进 shot_assets');
  assert.deepEqual(byRole('music'), [], 'music 不得写进 shot_assets');
  assert.equal(binds.some((b) => b.asset_id === bgm.id), false);
});

test('D54-03 导入后章级投影：段与镜一一对应，段 A 组 id 来自 shot_assets', () => {
  const { p, ch } = mkStructured();
  const hero = Assets.create(p.id, { category: 'character', name: '罗克珊' });
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 | 罗克珊：一 | 3 | 罗克珊 |',
    '| 2 | 病房 | 乙 | 罗克珊：二 | 3 | 罗克珊 |',
  ]), { replace: false });

  const rows = rowsOf(p.id);
  const segs = segsOf(p.id);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs.map((s) => s.idx), [1, 2]);
  assert.deepEqual(rows.map((r) => r.segment_id), segs.map((s) => s.id), '每镜回写自己所属段');
  assert.equal(segs[0].chapter, ch.title);
  assert.equal(segs[0].scene_name, '病房');
  assert.deepEqual(JSON.parse(segs[0].character_ids), [hero.id], '段 A 组 character_ids 来自 shot_assets');
  assert.equal(JSON.parse(segs[1].character_ids)[0], hero.id);
  assert.ok(JSON.parse(segs[0].scene_ids).length === 1, '段必须带场景参考');
});

test('D54-04 重复投影幂等：段 id/内容不变、无新增审计', () => {
  const { p, ch } = mkStructured();
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 |  | 3 |  |',
    '| 2 | 病房 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const before = segsOf(p.id).map((s) => ({ ...s }));
  const logs = logCount(p.id);
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r.created, 0);
  assert.equal(r.unchanged, 2);
  assert.deepEqual(segsOf(p.id).map((s) => ({ ...s })), before);
  assert.equal(logCount(p.id), logs, '投影本身不产内容日志');
});

test('D54-05 资产不存在（createMissing=false）⇒ 整批拒绝且零写入', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 | 幽灵角色 |']), { replace: false, createMissing: false }),
    (e) => e.code === 'IMPORT_ASSET_UNRESOLVED' && e.detail.missing.length === 1
      && e.detail.missing[0].name === '幽灵角色',
  );
  assert.deepEqual(snap(p.id), s0);
});

test('D54-06 场次基线不存在 ⇒ 整批回滚（IMPORT_SCENE_BASELINE_MISSING）', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | 病房 | 甲 |  | 3 |  |',
      '| 2 | 不存在的场次 | 乙 |  | 3 |  |',
    ]), { replace: false }),
    (e) => e.code === 'IMPORT_SCENE_BASELINE_MISSING'
      && e.detail.row === 2
      && Array.isArray(e.detail.available) && e.detail.available.includes('病房'),
  );
  assert.deepEqual(snap(p.id), s0, '第一行合法也必须一起回滚');
});

test('D54-07 跨项目资产引用 ⇒ 拒绝，不得把别的项目的资产绑上来', () => {
  const a = mkStructured();
  const b = mkStructured();
  const foreign = Assets.create(b.p.id, { category: 'character', name: '别组角色' });
  const s0 = snap(a.p.id);
  assert.throws(
    () => importStoryboardStructured(a.p.id, a.ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 | 别组角色 |']), {
      replace: false, createMissing: false,
    }),
    (e) => e.code === 'IMPORT_ASSET_UNRESOLVED',
  );
  assert.deepEqual(snap(a.p.id), s0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE asset_id = ?').get(foreign.id).n, 0);
});

test('D54-08 投影阶段失败 ⇒ 镜/绑定/段整批回滚（事务边界实证）', () => {
  const { p, ch } = mkStructured();
  // 先造一个「章里有未分场镜」的状态：章级投影对未分场镜是 fail-closed（D52-04），
  // 正好用来验证「投影在导入事务内失败 ⇒ 镜与资产一起回滚」。
  insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: '病房', scene_uid: '',
    shot_no: 1, global_no: 1, visual_content: '历史未分场镜', story_duration: 3,
  });
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), { replace: false }),
    (e) => e.code === 'CHAPTER_HAS_UNSCOPED_SHOTS',
  );
  assert.deepEqual(snap(p.id), s0, '别的事务态不背锅：本次导入的镜/绑定/段一个都不许留');
});

test('D54-08b 旧段已成孤儿且有候选 ⇒ 追加导入不误伤它（换 alt 身份，候选零改写）', () => {
  const { p, ch } = mkStructured();
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 |  | 3 |  |',
    '| 2 | 病房 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const oldSeg = segsOf(p.id)[1];
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('v-d54-08b', p.id, oldSeg.id, 0, '/cand.mp4', 1, 0, 1, 1);
  // 删掉第 2 镜：旧段 0 归属但仍有候选（D50 里"已孤儿段不误伤"的边界）
  deleteStoryShot(rowsOf(p.id)[1].id);

  const r = importStoryboardStructured(p.id, ch.title, TABLE(['| 3 | 病房 | 丙 |  | 3 |  |']), { replace: false });
  assert.equal(r.written, 1);
  const still = segsOf(p.id).find((s) => s.id === oldSeg.id);
  assert.ok(still, '旧段不得被删除');
  assert.equal(still.visual, '乙', '旧段内容不得被新镜覆盖');
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get('v-d54-08b');
  assert.equal(cand.shot_id, oldSeg.id, '候选不得被改挂');
  assert.equal(Number(cand.selected), 0, '候选选中状态不得被改');
  const newSeg = rowsOf(p.id).find((x) => x.visual_content === '丙').segment_id;
  assert.notEqual(newSeg, oldSeg.id, '新镜必须拿新身份，不能复用有候选的历史段');
});

test('D54-09 replace=false 追加：不删既有镜，新镜号顺延到章末', () => {
  const { p, ch } = mkStructured();
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 |  | 3 |  |',
    '| 2 | 病房 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const r = importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 丙 |  | 3 |  |']), { replace: false });
  const rows = rowsOf(p.id);
  assert.equal(rows.length, 3, '既有镜必须保留');
  assert.deepEqual(rows.map((x) => x.visual_content), ['甲', '乙', '丙']);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 3], '表内镜号 1 与既有冲突 ⇒ 顺延到 3');
  assert.deepEqual(r.renumbered, [{ row: 1, from: 1, to: 3 }], '顺延必须显式回报，不静默');
  assert.equal(segsOf(p.id).length, 3);
});

test('D54-10 表内重复镜号 ⇒ 明确拒绝且零写入', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | 病房 | 甲 |  | 3 |  |',
      '| 1 | 病房 | 乙 |  | 3 |  |',
    ]), { replace: false }),
    (e) => e.code === 'IMPORT_DUPLICATE_SHOT_NO' && e.detail.duplicates[0].shot_no === 1,
  );
  assert.deepEqual(snap(p.id), s0);
});

test('D54-11 legacy 导入行为不变：写 shots，不碰 Stage 3', async () => {
  seq += 1;
  const p = Projects.create({ name: 'd54-legacy-' + seq });
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房' });
  void scene;
  const r = await importStoryboard(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 |  | 3 |  |',
    '| 2 | 病房 | 乙 |  | 3 |  |',
  ]), { replace: false });
  assert.equal(r.written, 2);
  assert.equal(Shots.list(p.id).length, 2, 'legacy 直接写生成段');
  assert.equal(rowsOf(p.id).length, 0, 'legacy 不写 story_shots');
  assert.equal(assetsOf(p.id).length, 0, 'legacy 不写 shot_assets（按本项目收口，别用全库计数）');
});

test('D54-12 导入失败不留本轮新建资产（含审计零增量）', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  const assetLogsBefore = listChanges(p.id, { entity: 'asset', limit: 200 }).length;
  // 第一行会触发「自动建资产」（createMissing 默认 true），第二行场次没有基线 ⇒ 整批失败。
  // 若资产创建在事务外，这里会留下『新角色甲』这条孤儿资产（D51 发现的 F6）。
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | 病房 | 甲 | 新角色甲：喂 | 3 | 新角色甲 |',
      '| 2 | 神秘场次 | 乙 |  | 3 |  |',
    ]), { replace: false }),
    (e) => e.code === 'IMPORT_SCENE_BASELINE_MISSING',
  );
  assert.deepEqual(snap(p.id), s0);
  assert.equal(Assets.list(p.id).some((a) => a.name === '新角色甲'), false, '不得留下孤儿资产');
  const assetLogsAfter = listChanges(p.id, { entity: 'asset', limit: 200 }).length;
  assert.equal(assetLogsAfter, assetLogsBefore, '资产审计也必须一起回滚（只允许建场次基线时那几条）');
});

test('D54-13 replace 默认 true ⇒ 结构化分支显式拒绝（不静默改成追加）', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), {}),
    (e) => e.code === 'IMPORT_REPLACE_UNSUPPORTED',
  );
  assert.deepEqual(snap(p.id), s0);
});

test('D54-14 mergeSegments ⇒ 显式拒绝（导入期不合并，段由投影决定）', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), { replace: false, mergeSegments: true }),
    (e) => e.code === 'IMPORT_MERGE_UNSUPPORTED',
  );
  assert.deepEqual(snap(p.id), s0);
});

test('D54-15 dry-run：不写库、不建资产，仍能做场次与资产预检', () => {
  const { p, ch } = mkStructured();
  const s0 = snap(p.id);
  const r = importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 | 新角色乙：喂 | 3 | 新角色乙 |',
  ]), { replace: false, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.equal(r.written, 0);
  assert.equal(r.missing.length, 1, 'dry-run 不建资产，缺的一律如实报');
  assert.deepEqual(snap(p.id), s0);

  // 场次缺失在 dry-run 也要拦（否则用户以为能导）
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 无此场次 | 甲 |  | 3 |  |']), { replace: false, dryRun: true }),
    (e) => e.code === 'IMPORT_SCENE_BASELINE_MISSING',
  );
  assert.deepEqual(snap(p.id), s0);
});

test('D54-16 场次歧义（同一场景名对应两条基线）⇒ 拒绝而不是猜', () => {
  const { p, ch } = mkStructured({ scenes: [] });
  const s1 = Assets.create(p.id, { category: 'scene', name: '病房' });
  const s2 = Assets.create(p.id, { category: 'scene', name: '病房' });
  upsertSceneStates(p.id, ch, [
    { scene_key: 'A-病房', scene_id: s1.id },
    { scene_key: 'B-病房', scene_id: s2.id },
  ]);
  const s0 = snap(p.id);
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), { replace: false }),
    (e) => e.code === 'IMPORT_SCENE_AMBIGUOUS' && e.detail.scenes.length === 2,
  );
  assert.deepEqual(snap(p.id), s0);
});
