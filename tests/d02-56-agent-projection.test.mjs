// D56：Agent 整章写入后的章级投影生产接线（D02-51 F5 收口）
//
// 证明的是**生产入口**：`set_storyboard`（structured_spec=1）写镜 + 写资产绑定之后，
// 在**同一个 txProject 内**按章调用 `projectChapterUnits()` 建段；不是模块导出、不是测试专用路径。
//
// 每条用例都同时检查三件事，缺一条就说明"接线只接了一半"：
//   ① 数据面：story_shots / shot_assets / shots 三者一致（镜→段能对上，段 A 组与镜内容一致）；
//   ② 审计面：段由投影产出 ⇒ `shot` 实体**零审计增量**（若走 legacy 写入口必然有日志）；
//   ③ 事务面：任何一步失败都必须整批回滚（镜、绑定、段、审计一起退）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;
delete process.env.IC_DB;
delete process.env.DATABASE_URL;

const core = await import('../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../lib/agent/tools.js');
const { setStructuredSpec } = await import('../lib/core/structured-spec.js');
const { deleteStoryShot } = await import('../lib/core/render/global-no.js');

const { getDb, Projects, Chapters, Assets, upsertSceneStates } = core;
const db = getDb();
let seq = 0;

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(projectId) {
  const ctx = createToolRuntime({ projectId });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}

// 锁档 beats 的 shotRange 必须连续覆盖 1..本批最大镜号（机检 ④），所以按批传入 maxIdx。
const planOf = (chapter, maxIdx = 3) => ({
  chapter, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-' + maxIdx, beatFunction: '钩子' }],
});

/** 建项目：structured + 两个场次基线（S01/S02）+ 角色/道具/场景资产 */
function mk({ scenes = ['S01'] } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'D56-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const states = scenes.map((key) => ({
    scene_key: key,
    scene_id: Assets.create(p.id, { category: 'scene', name: key + '-场景-' + seq }).id,
  }));
  upsertSceneStates(p.id, ch, states);
  const hero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  const prop = Assets.create(p.id, { category: 'prop', name: '输液架-' + seq });
  // 分镜夹具默认带这个主体：项目机检要求「每镜都有具名主体」（P0-14/P0-12），
  // 没有它连写入都进不去，测不到投影。用例可显式覆盖 characters。
  currentHero = hero;
  return { p, ch, hero, prop, states };
}

const ssRows = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const segRows = (pid, chapter) => db.prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx ASC, id ASC').all(pid, chapter);
const bindings = (shotId) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ? ORDER BY role, order_no').all(shotId);
const shotLogs = (pid) => core.listChanges(pid, { entity: 'shot', limit: 200 });
const addCandidate = (pid, segId, vid) => db.prepare(
  'INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
).run(vid, pid, segId, 0, '/cand-' + vid + '.mp4', 7, 1, 1, 1);

/** 段 → 它当前归属的镜（按 global_no） */
const ownersOf = (pid, segId) => db.prepare('SELECT id, shot_no FROM story_shots WHERE project_id = ? AND segment_id = ? ORDER BY global_no').all(pid, segId);

// 机检硬规则：①每镜必须有具名主体；②相邻两镜不得「同景别 + 同机位」。
// 夹具按 idx 轮换机位档，保证任何相邻 idx 都不会撞同一句写法。
const CAM = ['中景，正面平视', '近景，侧面 45°', '全景，俯拍 30°', '中近景，斜侧 60°', '特写，平视', '中景，仰拍 20°'];
const camOf = (idx) => CAM[(Number(idx) - 1) % CAM.length];
let currentHero = null;
const shot = (idx, extra = {}) => ({
  idx, scene_name: 'S01', visual: '镜' + idx, camera: camOf(idx), duration: 4,
  characters: currentHero ? [currentHero.name] : [], ...extra,
});

// ── 1. 单章多镜新增：三张表同时建立，镜→段映射正确 ─────────────────────
test('D56-01 单章两镜：story_shots / shot_assets / shots 全部建立且映射正确', async () => {
  const { p, ch, hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  const out = await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { characters: [hero.name] }), shot(2, { characters: [hero.name] })],
  });

  assert.match(out, /章级投影已在同一事务内完成/);
  assert.match(out, /新建段 2/);
  assert.doesNotMatch(out, /未生成段|不可出片|等阶段 ?C 投影/);

  const rows = ssRows(p.id);
  assert.deepEqual(rows.map((r) => r.shot_no), [1, 2]);
  const segs = segRows(p.id, ch.title);
  assert.equal(segs.length, 2, '两镜两段（未合并）');
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2], '章内段序连续');
  assert.deepEqual(segs.map((s) => s.visual), ['镜1', '镜2'], '段 A 组内容来自镜');
  assert.deepEqual(rows.map((r) => r.segment_id), segs.map((s) => s.id),
    '每镜必须指向自己的段（顺序也一致）');
  assert.equal(bindings(rows[0].id).filter((b) => b.role === 'character').length, 1, '资产绑定与镜同批写入');
  assert.deepEqual(shotLogs(p.id), [], '段由投影产出 ⇒ shot 实体零审计增量');
});

// ── 2. 单章更新已有镜：投影字段同步、段 id 稳定 ─────────────────────────
test('D56-02 更新已有镜：段内容跟着变、段 id 不变（同一逻辑段）', async () => {
  const { p, ch } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1)] });
  const before = segRows(p.id, ch.title);
  assert.equal(before.length, 1);

  const out = await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { visual: '改后画面', camera: '近景，侧面 45°' })],
  });
  assert.match(out, /更新 1/);

  const after = segRows(p.id, ch.title);
  assert.equal(after.length, 1, '不得多出段');
  assert.equal(after[0].id, before[0].id, '同一逻辑段身份必须稳定');
  assert.equal(after[0].visual, '改后画面', 'A 组随镜更新');
  assert.equal(after[0].camera, '近景，侧面 45°', '段 camera 列随镜的 cam_note 更新');
  assert.deepEqual(shotLogs(p.id), [], '投影更新段不产生 shot 审计（A6）');
});

// ── 3. 多章节同批：每章都投影，互不污染 ────────────────────────────────
test('D56-03 两章同批：两章各自建段，段落章节归属正确', async () => {
  const { p, ch, hero } = mk();
  const ch2 = Chapters.create(p.id, { title: '第2章' });
  upsertSceneStates(p.id, ch2, [{ scene_key: 'S01', scene_id: Assets.create(p.id, { category: 'scene', name: '二章场景' }).id }]);
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard_plan', planOf(ch2.title));

  const out = await runTool(ctx, 'set_storyboard', {
    shots: [
      shot(1, { chapter: ch.title, characters: [hero.name] }),
      shot(2, { chapter: ch.title }),
      shot(1, { chapter: ch2.title, visual: '二章镜一' }),
    ],
  });
  assert.match(out, /2 章/);
  assert.match(out, /新建段 3/);

  const s1 = segRows(p.id, ch.title);
  const s2 = segRows(p.id, ch2.title);
  assert.deepEqual(s1.map((s) => s.visual), ['镜1', '镜2'], '第一章两段');
  assert.deepEqual(s2.map((s) => s.visual), ['二章镜一'], '第二章一段（不得被漏投）');
  assert.deepEqual(s1.map((s) => Number(s.idx)), [1, 2], '章内序号各自独立');
  assert.deepEqual(s2.map((s) => Number(s.idx)), [1]);
  assert.notEqual(s1[0].id, s2[0].id, '两章的段不得是同一行');
});

// ── 4. 同批混合新增与更新 ──────────────────────────────────────────────
test('D56-04 同批混合：改第 1 镜 + 加第 3 镜 ⇒ 两段且映射正确', async () => {
  const { p, ch } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1), shot(2)] });
  const beforeIds = segRows(p.id, ch.title).map((s) => s.id);

  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { visual: '镜1改' }), shot(3, { visual: '镜3' })],
  });

  const rows = ssRows(p.id);
  assert.deepEqual(rows.map((r) => r.shot_no), [1, 2, 3], '第 2 镜没被碰');
  const segs = segRows(p.id, ch.title);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs.map((s) => s.visual), ['镜1改', '镜2', '镜3']);
  assert.equal(segs[0].id, beforeIds[0], '第 1 镜段身份稳定');
  assert.deepEqual(rows.map((r) => r.segment_id), segs.map((s) => s.id));
});

// ── 5. A3 role 增量（与投影同批）──────────────────────────────────────
test('D56-05 资产按 role 增量：第二批只给角色 ⇒ 道具绑定保留，段仍更新', async () => {
  const { p, ch, hero, prop } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1, { characters: [hero.name], props: [prop.name] })] });
  assert.ok(bindings(ssRows(p.id)[0].id).some((b) => b.role === 'prop'));

  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1, { visual: '只改角色', characters: [hero.name] })] });
  const b = bindings(ssRows(p.id)[0].id);
  assert.ok(b.some((x) => x.role === 'prop' && x.asset_id === prop.id), '未提交的 role 必须保留');
  assert.ok(b.some((x) => x.role === 'character' && x.asset_id === hero.id));
  assert.equal(segRows(p.id, ch.title).length, 1);
  assert.equal(segRows(p.id, ch.title)[0].visual, '只改角色');
});

// ── 6. 资产解析失败 ⇒ 镜/绑定/段/审计整批回滚 ───────────────────────────
test('D56-06 资产名不存在 ⇒ 整批拒绝，镜、绑定、段、审计一个都不落', async () => {
  const { p, ch } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await assert.rejects(
    () => runTool(ctx, 'set_storyboard', {
      chapter: ch.title,
      shots: [shot(1), shot(2, { characters: ['不存在的角色'] })],
    }),
    (e) => e.code === 'ASSET_NOT_FOUND' || /没有 .* 名为/.test(String(e && e.message)),
  );
  assert.deepEqual(ssRows(p.id), [], '第一镜也必须回滚');
  assert.deepEqual(segRows(p.id, ch.title), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').get(p.id).n, 0);
  assert.deepEqual(core.listChanges(p.id, { entity: 'story_shot', limit: 100 }), [], '审计也要回滚');
});

// ── 7. 第二章节投影失败 ⇒ 第一章的镜/资产/段一并回滚 ────────────────────
test('D56-07 第二章投影失败（有未分场镜）⇒ 第一章已写完的镜、绑定、段全部回滚', async () => {
  const { p, ch, hero } = mk();
  const ch2 = Chapters.create(p.id, { title: '第2章' });
  // 第二章里预先放一个「无场次归属」的镜（scene_uid 为空）：章级投影对它 fail-closed
  // （CHAPTER_HAS_UNSCOPED_SHOTS）。正规入口 insertStoryShot 要求 scene_key 非空，
  // 所以这里直插 —— 造的是"历史脏数据"，不是要走生产写入路径。
  db.prepare('INSERT INTO story_shots (id, project_id, chapter_id, scene_key, scene_uid, shot_no,'
    + ' global_no, visual_content, story_duration, spec_source, segment_id, created_at, updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss-d56-unscoped', p.id, ch2.id, 'S01', '', 1, 1, '历史未分场镜', 3, 'manual', '', 1, 1);
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard_plan', planOf(ch2.title));

  const logsBefore = core.listChanges(p.id, { limit: 500 }).length;
  await assert.rejects(
    () => runTool(ctx, 'set_storyboard', {
      shots: [
        shot(1, { chapter: ch.title, characters: [hero.name] }),
        shot(2, { chapter: ch.title }),
        shot(2, { chapter: ch2.title }),     // 章内镜号 2（避开预置的 1 号）
      ],
    }),
    (e) => e.code === 'CHAPTER_HAS_UNSCOPED_SHOTS' || /未分场|unscoped/i.test(String(e && e.message)),
  );

  assert.deepEqual(ssRows(p.id).map((r) => r.chapter_id), [ch2.id], '只剩预置的那一条，本章镜全回滚');
  assert.deepEqual(segRows(p.id, ch.title), [], '第一章的段不得残留');
  assert.equal(core.listChanges(p.id, { limit: 500 }).length, logsBefore, '审计条数不变');
});

// ── 8. 投影中途失败（候选冲突）⇒ 整批回滚，候选零改写 ──────────────────
test('D56-08 有候选的段被改内容 ⇒ UNIT_SEGMENT_CANDIDATE_CONFLICT，整批回滚', async () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { scene_name: 'S01', visual: '甲' }), shot(2, { scene_name: 'S02', visual: '乙' })],
  });
  const segs = segRows(p.id, ch.title);
  assert.equal(segs.length, 2);
  const segB = segs.find((s) => s.visual === '乙');
  addCandidate(p.id, segB.id, 'v-d56-08');
  const candBefore = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get('v-d56-08') };
  const ssBefore = ssRows(p.id).map((r) => ({ ...r }));

  await assert.rejects(
    () => runTool(ctx, 'set_storyboard', {
      chapter: ch.title,
      shots: [shot(1, { scene_name: 'S01', visual: '甲改' }), shot(2, { scene_name: 'S02', visual: '乙改' })],
    }),
    (e) => e.code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT',
  );

  assert.deepEqual(ssRows(p.id).map((r) => ({ ...r })), ssBefore, '镜内容必须整批回滚（甲改也不许留下）');
  assert.deepEqual({ ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get('v-d56-08') }, candBefore, '候选逐列不变');
});

// ── 9. 有候选段存在，但本次不碰它 ⇒ 正常成功，候选不动 ──────────────────
test('D56-09 候选在别的段上时不误伤：更新另一场次的镜照常成功', async () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { scene_name: 'S01', visual: '甲' }), shot(2, { scene_name: 'S02', visual: '乙' })],
  });
  const segB = segRows(p.id, ch.title).find((s) => s.visual === '乙');
  addCandidate(p.id, segB.id, 'v-d56-09');
  const out = await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { scene_name: 'S01', visual: '甲改' })],
  });
  assert.match(out, /更新 1/);
  assert.equal(segRows(p.id, ch.title).find((s) => s.id === segB.id).visual, '乙', '带候选的那段内容不得被改');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE id = ?').get('v-d56-09').n, 1);
});

// ── 10. clear=true 且有候选 ⇒ 拒绝且零写入（D56-02）────────────────────
test('D56-10 clear 遇到候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES，镜/绑定/段/候选/审计全不动', async () => {
  const { p, ch } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1), shot(2)] });
  const seg = segRows(p.id, ch.title)[0];
  addCandidate(p.id, seg.id, 'v-d56-10');
  const candBefore = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get('v-d56-10') };
  const ssBefore = ssRows(p.id).map((r) => ({ ...r }));
  const segBefore = segRows(p.id, ch.title).map((r) => ({ ...r }));
  const logsBefore = core.listChanges(p.id, { limit: 500 }).length;

  await assert.rejects(
    () => runTool(ctx, 'set_storyboard', { chapter: ch.title, clear: true, shots: [shot(1, { visual: '重写' })] }),
    (e) => {
      assert.equal(e.code, 'CHAPTER_HAS_RENDER_CANDIDATES');
      assert.ok(Array.isArray(e.detail && e.detail.segments) && e.detail.segments.length >= 1,
        'detail 必须列出受影响的段，便于用户处置候选');
      return true;
    },
  );

  assert.deepEqual(ssRows(p.id).map((r) => ({ ...r })), ssBefore, '一条镜都不许被删');
  assert.deepEqual(segRows(p.id, ch.title).map((r) => ({ ...r })), segBefore, '段不得变');
  assert.deepEqual({ ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get('v-d56-10') }, candBefore, '候选不得删/迁移');
  assert.equal(core.listChanges(p.id, { limit: 500 }).length, logsBefore, '不得产生任何审计');
});

// ── 11. clear=true 无候选 ⇒ 正常执行，投影完整 ─────────────────────────
test('D56-11 clear 无候选 ⇒ 旧镜清空、旧段被清理、新段建立', async () => {
  const { p, ch } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(1), shot(2)] });
  const out = await runTool(ctx, 'set_storyboard', {
    chapter: ch.title, clear: true, shots: [shot(1, { visual: '新一' })],
  });
  assert.match(out, /清空本章旧镜 2 条/);
  assert.deepEqual(ssRows(p.id).map((r) => r.visual_content), ['新一']);
  const segs = segRows(p.id, ch.title);
  assert.equal(segs.length, 1, '旧段（无候选）应被清理，只剩新段');
  assert.equal(segs[0].visual, '新一');
  assert.equal(Number(segs[0].idx), 1);
  assert.equal(ssRows(p.id)[0].segment_id, segs[0].id);
  assert.deepEqual(shotLogs(p.id), []);
});

// ── 12. 重复提交相同输入 ⇒ 幂等 ────────────────────────────────────────
test('D56-12 同批重复提交：镜与段都幂等，不产生无意义审计', async () => {
  const { p, ch, hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  const payload = { chapter: ch.title, shots: [shot(1, { characters: [hero.name] }), shot(2)] };
  await runTool(ctx, 'set_storyboard', payload);
  const ssIds = ssRows(p.id).map((r) => r.id);
  const segIds = segRows(p.id, ch.title).map((r) => r.id);
  const logsBefore = core.listChanges(p.id, { limit: 500 }).length;

  const out = await runTool(ctx, 'set_storyboard', payload);
  assert.match(out, /未变化段 2/);
  assert.deepEqual(ssRows(p.id).map((r) => r.id), ssIds, '镜身份不变（走的是 update）');
  assert.deepEqual(segRows(p.id, ch.title).map((r) => r.id), segIds, '段身份不变');
  assert.equal(core.listChanges(p.id, { limit: 500 }).length, logsBefore, '不得产生新的审计');
});

// ── 13. 场次被清空后重新投影：D55-R1 遗留段序规则仍成立 ─────────────────
test('D56-13 某场次镜被删空后再写入：遗留段让出 idx，章内序号唯一', async () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [shot(1, { scene_name: 'S01', visual: '甲' }), shot(2, { scene_name: 'S02', visual: '乙' })],
  });
  const segA = segRows(p.id, ch.title).find((s) => s.visual === '甲');

  // 直接删掉 S01 的镜（模拟"该场次被清空"），再写一次 S02 的镜触发章级投影
  deleteStoryShot(ssRows(p.id).find((r) => r.visual_content === '甲').id);
  await runTool(ctx, 'set_storyboard', { chapter: ch.title, shots: [shot(2, { scene_name: 'S02', visual: '乙改' })] });

  const segs = segRows(p.id, ch.title);
  const idxs = segs.map((s) => Number(s.idx));
  assert.equal(new Set(idxs).size, idxs.length, '章内 idx 必须唯一，实际=' + idxs.join(','));
  const leftover = segs.find((s) => s.id === segA.id);
  assert.ok(leftover, '0 镜场次旧段保留（不静默删）');
  assert.ok(Number(leftover.idx) > Math.max(...segs.filter((s) => s.id !== segA.id).map((s) => Number(s.idx))),
    '遗留段排在有效段之后');
  assert.equal(segs.find((s) => s.visual === '乙改').idx, 1, '有效段仍从 1 开始按叙事顺序');
});

// ── 14. 成功返回后：所有 segment_id 指向存在的段 + 段序与镜序一致 ────────
test('D56-14 返回成功即无悬空段指针，且段序 === 镜序', async () => {
  const { p, ch, hero, prop } = mk({ scenes: ['S01', 'S02'] });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [
      shot(1, { scene_name: 'S01', visual: '一', characters: [hero.name], props: [prop.name] }),
      shot(2, { scene_name: 'S01', visual: '二' }),
      shot(3, { scene_name: 'S02', visual: '三' }),
    ],
  });
  const rows = ssRows(p.id);
  for (const r of rows) {
    assert.ok(r.segment_id, '每镜都必须有段');
    const seg = db.prepare('SELECT * FROM shots WHERE id = ?').get(r.segment_id);
    assert.ok(seg, '段必须真实存在：' + r.segment_id);
    assert.equal(seg.project_id, p.id);
    assert.equal(seg.chapter, ch.title);
  }
  const segs = segRows(p.id, ch.title);
  assert.deepEqual(segs.map((s) => s.visual), ['一', '二', '三'], '段序（idx）必须等于镜的叙事顺序');
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2, 3]);
  assert.deepEqual(rows.map((r) => r.segment_id), segs.map((s) => s.id), '镜序与段序一一对应');
});

// ── 15. 多章批次：每章 idx 独立且唯一 ──────────────────────────────────
test('D56-15 两章各自 3 / 2 镜：每章 idx 都是 1..n，不跨章累加', async () => {
  const { p, ch } = mk();
  const ch2 = Chapters.create(p.id, { title: '第2章' });
  upsertSceneStates(p.id, ch2, [{ scene_key: 'S01', scene_id: Assets.create(p.id, { category: 'scene', name: '二章场景2' }).id }]);
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title));
  await runTool(ctx, 'set_storyboard_plan', planOf(ch2.title));
  await runTool(ctx, 'set_storyboard', {
    shots: [
      shot(1, { chapter: ch.title }), shot(2, { chapter: ch.title }), shot(3, { chapter: ch.title }),
      shot(1, { chapter: ch2.title, visual: '二1' }), shot(2, { chapter: ch2.title, visual: '二2' }),
    ],
  });
  assert.deepEqual(segRows(p.id, ch.title).map((s) => Number(s.idx)), [1, 2, 3]);
  assert.deepEqual(segRows(p.id, ch2.title).map((s) => Number(s.idx)), [1, 2], '第二章从 1 重新数');
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 占用中 */ } });
