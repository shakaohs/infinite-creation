// D02-56-R1 · 章节改名后的 clear 候选保护（边界收口）
//
// 缺陷：候选识别曾只按 `shots.chapter = 章节标题`。章节改名后，段行仍写着**旧标题快照**
// （投影时才刷新），于是 `WHERE chapter = 新标题` 查不到任何段 ⇒ clear 在"看不见候选"的情况下
// 删掉了候选宿主的镜。修法见 db.js `chapterSegmentIds`：**章 id（稳定）∪ 标题（覆盖遗留段/legacy）**。
//
// 本文件锁六件事：
//   ① 改名后 clear 遇候选必须拒绝，且零写入（镜/段/候选/资产/审计全不动）；
//   ② 未改名时行为不变；
//   ③ 改名后**无**候选时 clear 仍能正常跑完（投影照常建段）；
//   ④ 别的章节的候选不得误判到本章（也不得被本章的 clear 牵连）；
//   ⑤ 0 归属的遗留段无法按章 id 归属 —— 记录它的真实边界：clear 不删它、候选原样；
//   ⑥ legacy 项目（没有 story_shots）仍按标题识别，行为不变。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56r1-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;
delete process.env.IC_DB;
delete process.env.DATABASE_URL;

const core = await import('../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../lib/agent/tools.js');
const { setStructuredSpec } = await import('../lib/core/structured-spec.js');
const { deleteStoryShot } = await import('../lib/core/render/global-no.js');

const { getDb, Projects, Chapters, Assets, Shots, upsertSceneStates } = core;
const db = getDb();
let seq = 0;

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(projectId) {
  const ctx = createToolRuntime({ projectId });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}

const CAM = ['中景，正面平视', '近景，侧面 45°', '全景，俯拍 30°', '中近景，斜侧 60°'];
const camOf = (idx) => CAM[(Number(idx) - 1) % CAM.length];
const planOf = (chapter, maxIdx = 1) => ({
  chapter, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-' + maxIdx, beatFunction: '钩子' }],
});

let curHero = null;
function mk(structured = true, chapters = 1) {
  seq += 1;
  const p = Projects.create({ name: 'D56R1-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const list = [Chapters.list(p.id)[0]];
  for (let i = 1; i < chapters; i += 1) list.push(Chapters.create(p.id, { title: '第' + (i + 1) + '章' }));
  for (const ch of list) {
    const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + ch.id.slice(0, 4) + '-' + seq });
    upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  }
  curHero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  return { p, chapters: list };
}

const shotOf = (idx, extra = {}) => ({
  idx, scene_name: 'S01', visual: '镜' + idx, camera: camOf(idx), duration: 4,
  characters: curHero ? [curHero.name] : [], ...extra,
});

const allSegs = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx ASC, id ASC').all(pid);
const ssRows = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const logs = (pid) => core.listChanges(pid, { limit: 500 });
let candSeq = 0;
const addCandidate = (pid, segId) => {
  candSeq += 1;
  const id = 'c-d56r1-' + candSeq;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/cand-' + id + '.mp4', 7, 1, 1, 1);
  return id;
};

/** 清空类操作的前后全量快照（不含时间戳这类自然漂移列） */
function snapshot(pid) {
  return {
    ss: ssRows(pid).map((r) => ({ ...r })),
    segs: allSegs(pid).map((r) => ({ ...r })),
    cands: db.prepare('SELECT * FROM shot_videos WHERE project_id = ? ORDER BY id').all(pid).map((r) => ({ ...r })),
    assets: db.prepare('SELECT * FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').all(pid).map((r) => ({ ...r })),
    logs: logs(pid).length,
  };
}

/** 改名（**只走 core，模拟"标题变了但段没有重投影"这条真实路径**：路由的重投影不在本栈内） */
function rename(ch, newTitle) {
  const before = { ...ch };
  Chapters.update(ch.id, { title: newTitle });
  return before;
}

async function writeShots(ctx, title, shots, extra = {}) {
  await runTool(ctx, 'set_storyboard_plan', planOf(title, Math.max(...shots.map((s) => s.idx))));
  return runTool(ctx, 'set_storyboard', { chapter: title, shots, ...extra });
}

// ── ① 改名后 clear 遇候选：必须拒绝，且零写入 ────────────────────────────
test('R1-01 章节改名后 clear 遇候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES（按章 id 认出来），零写入', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  assert.equal(segs.length, 2);
  const vid = addCandidate(p.id, segs[0].id);

  rename(ch, '改名后的第1章');
  // 缺陷条件必须真实存在：段行仍写着旧标题（标题是投影时才刷新的快照）
  assert.deepEqual(allSegs(p.id).map((s) => s.chapter), [oldTitle, oldTitle],
    '段行的 chapter 仍是旧标题 —— 正是"只按标题查会漏"的前提');

  const before = snapshot(p.id);
  let err = null;
  try {
    await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true });
  } catch (e) { err = e; }

  assert.ok(err, '必须拒绝，实际放行了');
  assert.equal(err.code, 'CHAPTER_HAS_RENDER_CANDIDATES');
  assert.equal(err.detail.chapter_id, ch.id);
  assert.equal(err.detail.chapter_title, '改名后的第1章');
  assert.equal(err.detail.segments.length, 1, '只应报那一个带候选的段');
  assert.equal(err.detail.segments[0].segment_id, segs[0].id);
  assert.equal(err.detail.segments[0].candidates, 1);
  assert.equal(err.detail.segments[0].matched_by, 'chapter_id',
    '改名后只能靠章 id 认出来（标题已对不上）');

  const after = snapshot(p.id);
  assert.deepEqual(after.ss, before.ss, '一条镜都不许被删/改');
  assert.deepEqual(after.segs, before.segs, '段行不得变');
  assert.deepEqual(after.cands, before.cands, '候选逐列不得变（含 shot_id / selected / input_hash）');
  assert.deepEqual(after.assets, before.assets, '资产绑定不得变');
  assert.equal(after.logs, before.logs, '不得产生任何审计');
  assert.equal(db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid).shot_id, segs[0].id,
    '候选宿主仍是原段');
});

// ── ② 未改名时的原有拒绝行为不变 ──────────────────────────────────────
test('R1-02 未改名 clear 遇候选 ⇒ 仍然拒绝（原有行为不变）', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const seg = allSegs(p.id)[0];
  addCandidate(p.id, seg.id);
  const before = snapshot(p.id);
  await assert.rejects(
    () => writeShots(ctx, ch.title, [shotOf(1, { visual: '重写' })], { clear: true }),
    (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && e.detail.segments[0].segment_id === seg.id,
  );
  assert.deepEqual(snapshot(p.id), before);
});

// ── ③ 改名后无候选：clear 必须照常跑完（含投影）────────────────────────
test('R1-03 章节改名后无候选 ⇒ clear 正常执行且投影完成', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  assert.equal(allSegs(p.id).length, 2);
  rename(ch, '改名后的第1章');

  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  assert.match(out, /清空本章旧镜 2 条/);
  assert.match(out, /章级投影已在同一事务内完成/);

  const rows = ssRows(p.id);
  assert.deepEqual(rows.map((r) => r.visual_content), ['新一']);
  const segs = allSegs(p.id);
  assert.equal(segs.length, 1, '旧段（无候选）应被清理，只剩新段');
  assert.equal(segs[0].visual, '新一');
  assert.equal(segs[0].chapter, '改名后的第1章', '新段写的是新标题');
  assert.equal(Number(segs[0].idx), 1);
  assert.equal(rows[0].segment_id, segs[0].id);
});

// ── ④ 别的章节的候选不得误判，也不得被牵连 ────────────────────────────
test('R1-04 别的章有候选：本章 clear 不受影响，另一章的段与候选也不被动', async () => {
  const { p, chapters } = mk(true, 2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg2 = allSegs(p.id).find((s) => s.visual === '二章镜');
  const vid = addCandidate(p.id, seg2.id);
  const candBefore = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) };

  // 第一章没候选 ⇒ 必须放行
  await writeShots(ctx, ch1.title, [shotOf(1, { visual: '一章重写' })], { clear: true });
  assert.equal(allSegs(p.id).filter((s) => s.chapter === ch1.title).length, 1);
  assert.equal(allSegs(p.id).find((s) => s.chapter === ch1.title).visual, '一章重写');

  // 第二章的段与候选一字不动
  assert.deepEqual({ ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) }, candBefore);
  assert.equal(allSegs(p.id).find((s) => s.id === seg2.id).visual, '二章镜');

  // 反过来：第二章 clear 必须被拒
  await assert.rejects(
    () => writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章重写' })], { clear: true }),
    (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && e.detail.chapter_id === ch2.id,
  );
});

// ── ⑤ 0 归属遗留段的真实边界 ──────────────────────────────────────────
test('R1-05 0 归属遗留段（改名后连标题也对不上）：clear 不删它、候选原样，它在投影里以 blocked 呈现', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  // 删掉第 1 镜 ⇒ segs[0] 变 0 归属（还没有候选保护问题：它只是失去镜）
  deleteStoryShot(ssRows(p.id).find((r) => r.shot_no === 1).id);
  rename(ch, '改名后的第1章');

  // 此时 segs[0]：0 个 story_shots 指向它、chapter 仍是旧标题 ⇒ **无法按任何稳定关系归属到本章**
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE segment_id = ?').get(segs[0].id).n, 0);
  assert.equal(db.prepare('SELECT chapter FROM shots WHERE id = ?').get(segs[0].id).chapter, oldTitle);

  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  // 它能放行，是因为"清空本章"根本不会删到它（没有镜指向它）——
  // 这不是"漏判"，而是这类段不属于本章可安全识别的范围：它的候选宿主不会被本次操作破坏。
  assert.match(out, /章级投影已在同一事务内完成/);
  const still = db.prepare('SELECT * FROM shots WHERE id = ?').get(segs[0].id);
  assert.ok(still, '遗留段不得被删除');
  assert.equal(still.visual, '镜1', '遗留段内容不得被新镜覆盖');
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid);
  assert.ok(cand && cand.shot_id === segs[0].id, '候选宿主不得被迁移');
  assert.equal(Number(cand.selected), 1);
  // 投影会把它报成 blocked（有候选、0 归属），而不是静默丢弃
  assert.match(out, /仍挂生成候选/, '返回值必须提示存在保留的旧段');
});

// ── ⑥ legacy 项目：行为不变（删章照旧连候选一起删）+ 标题通道本身仍可用 ──────
test('R1-06 legacy 项目行为不变：删章照旧级联删候选；候选识别仍能按标题命中', () => {
  const { p, chapters: [ch] } = mk(false);
  const s = Shots.create(p.id, { chapter: ch.title, visual: '旧链路段', duration: 3 }, { writer: 'creative' });
  addCandidate(p.id, s.id);

  // (a) 识别通道：标题关联对 legacy 仍然有效（本函数不被 legacy 删章调用，
  //     这里单独验证"按标题认"这条路没被本次改动改坏）。
  let probe = null;
  try { core.assertNoRenderCandidates(db, p.id, ch); } catch (e) { probe = e; }
  assert.ok(probe, '按标题应能命中 legacy 段上的候选');
  assert.equal(probe.code, 'CHAPTER_HAS_RENDER_CANDIDATES');
  assert.equal(probe.detail.segments[0].segment_id, s.id);
  assert.equal(probe.detail.segments[0].matched_by, 'title');

  // (b) 生产行为：legacy 删章**保持历史语义** —— 不做候选保护，连段与候选一起删。
  //     这是 D53-01 明确保留的分叉，本轮不得改变（改了就是"顺手扩大保护范围"）。
  assert.equal(Chapters.remove(ch.id), true);
  assert.equal(Shots.get(s.id), null, 'legacy 删章照旧删段');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE shot_id = ?').get(s.id).n, 0,
    'legacy 删章照旧级联删候选（历史行为，未改）');
});

// ── ⑦ 段被两个章节的镜同时引用（脏数据）：按章 id 仍能识别 ─────────────
test('R1-07 段被两章镜共享（脏数据）：清其中一章仍被候选挡住（章 id 关联不靠标题）', async () => {
  const { p, chapters } = mk(true, 2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg1 = allSegs(p.id).find((s) => s.visual === '镜1');
  // 人为制造脏数据：让第二章的镜也指向第一章的段
  db.prepare('UPDATE story_shots SET segment_id = ? WHERE project_id = ? AND chapter_id = ?')
    .run(seg1.id, p.id, ch2.id);
  addCandidate(p.id, seg1.id);

  await assert.rejects(
    () => writeShots(ctx, ch1.title, [shotOf(1, { visual: '重写' })], { clear: true }),
    (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && e.detail.segments[0].segment_id === seg1.id,
  );
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 占用中 */ } });
