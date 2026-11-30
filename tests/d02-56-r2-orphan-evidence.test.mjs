// D02-56-R2-B1 · 孤儿段候选的「历史归属证据」调查（SQLite）
//
// 本轮不是「把候选查询命中更多段」，而是回答：**一个已经失去当前章节关联的候选段，能否被
// 准确、可验证地判定属于哪个章节**。每条用例都标注数据来源（B1-07 要求逐项区分）：
//   孤儿段形成路径  = 由哪条真实业务路径留下（删镜 / 改名 / 投影 …），或"人为直插"
//   候选构造方式    = `shot_videos` 由真实视频生成流程产生，还是测试辅助 `addCandidate()` 直插
//   真实业务函数    = 本用例实际调用的 lib 导出（set_storyboard / deleteStoryShot / …）
//   测试辅助插入    = 测试自己写库的行（段行、候选、合成日志）
//   人为构造损坏    = 为证明"系统面对异常输入的行为"而刻意造的脏数据
//
// 结论先行（详见报告 §八）：A2 审计**不能**完整还原段归属 —— 投影改 `story_shots.segment_id`
// 走裸 SQL（`project-units.js:217`）、且该列是 VOLATILE，因此"指针变化"没有日志。
// 本文件用 R2-04 把这条不完整性**实测**出来，而不是靠读代码断言。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56r2-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;
delete process.env.IC_DB;
delete process.env.DATABASE_URL;

const core = await import('../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../lib/agent/tools.js');
const { setStructuredSpec } = await import('../lib/core/structured-spec.js');
const { deleteStoryShot, insertStoryShot, updateStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../lib/core/render/project-units.js');
const { snapshotProject, pageAllLogs, compareLogCovers, diffSnapshots, writeSnapshotDocument } = await import('./helpers/project-snapshot.mjs');
const { installAuditInsertFault } = await import('./helpers/fault-inject.mjs');

const { getDb, Projects, Chapters, Assets, Shots, listChanges, assertNoRenderCandidates, upsertSceneStates } = core;
const db = getDb();
let seq = 0;

// 证据快照落盘目录：只有显式给了这个环境变量才写文件，避免常规 `npm test` 弄脏仓库。
// 本轮取证命令见报告 §十一（IC_D56R2_SNAPSHOT_DIR=docs/D02/evidence/D02-56-r2-snapshots）。
const SNAP_DIR = process.env.IC_D56R2_SNAPSHOT_DIR || '';
const emitSnap = (name, snap, meta) => {
  if (!SNAP_DIR) return null;
  const out = writeSnapshotDocument(SNAP_DIR, name, snap, { db: 'sqlite', ...meta });
  console.log(`[SNAPSHOT] ${name}  bytes=${out.bytes}  sha256=${out.sha256}`);
  return out;
};

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(projectId) {
  const ctx = createToolRuntime({ projectId });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}
const CAM = ['中景，正面平视', '近景，侧面 45°', '全景，俯拍 30°'];
const camOf = (idx) => CAM[(Number(idx) - 1) % CAM.length];
const planOf = (chapter, maxIdx = 1) => ({
  chapter, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-' + maxIdx, beatFunction: '钩子' }],
});

let curHero = null;
function mk(structured = true, chapters = 1) {
  seq += 1;
  const p = Projects.create({ name: 'D56R2-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const list = [Chapters.list(p.id)[0]];
  for (let i = 1; i < chapters; i += 1) list.push(Chapters.create(p.id, { title: '第' + (i + 1) + '章' }));
  for (const ch of list) {
    const a = Assets.create(p.id, { category: 'scene', name: '病房-' + ch.id.slice(0, 4) + '-' + seq });
    upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: a.id }]);
  }
  curHero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  return { p, chapters: list };
}
const shotOf = (idx, extra = {}) => ({
  idx, scene_name: 'S01', visual: '镜' + idx, camera: camOf(idx), duration: 4,
  characters: curHero ? [curHero.name] : [], ...extra,
});
async function writeShots(ctx, title, shots, extra = {}) {
  await runTool(ctx, 'set_storyboard_plan', planOf(title, Math.max(...shots.map((s) => s.idx))));
  return runTool(ctx, 'set_storyboard', { chapter: title, shots, ...extra });
}
const allSegs = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx ASC, id ASC').all(pid);
const ssRows = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const ssIds = (pid) => ssRows(pid).map((r) => String(r.id));
let candSeq = 0;
// 候选一律**直插**（`shot_videos`），不是视频生成流程产出 —— 报告 §十三 逐项标注。
const addCandidate = (pid, segId) => {
  candSeq += 1;
  const id = 'c-d56r2-' + candSeq;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/cand-' + id + '.mp4', 7, 1, 1, 1);
  return id;
};
/** 某镜的 A2 日志（按 ts,id 稳定排序） */
const shotLogs = (pid, shotId) => db.prepare(
  "SELECT * FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND entity_id = ? ORDER BY ts ASC, id ASC",
).all(pid, shotId).map((r) => ({ ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null }));

/** 忙等一小会儿，确保下一毫秒真的到来（`now()` 是毫秒整数，同毫秒内 updated_at 不会变） */
function nextMs(prev) {
  const t0 = Date.now();
  while (Date.now() <= Number(prev) && Date.now() - t0 < 100) { /* spin */ }
}

/**
 * 完整快照（含完整 change_logs 直读 + 条数校验），并**逐条内容**校验分页接口覆盖一致。
 * D02-56-R2-B1 变更：原来的 `paged.rows === total` 只比数量；现在比记录内容（B1-04）。
 */
function snap(pid, shotIds) {
  const s = snapshotProject(db, pid, { shotIds });
  const paged = pageAllLogs(listChanges, pid, 200);
  const cover = compareLogCovers(paged, s.logs.rows);
  assert.equal(s.logs.complete, true, '直读条数必须等于表内条数');
  assert.equal(paged.count, s.logs.total, '分页接口必须能读全量（不允许漏页）');
  assert.equal(cover.ok, true, '分页读取的记录必须与直读逐字段一致，实际：' + JSON.stringify({
    missing: cover.missing, extra: cover.extra, duplicates: cover.duplicates, fieldDiffs: cover.fieldDiffs,
  }));
  s.logs.paged = { pages: paged.pages, pageSize: paged.pageSize, count: paged.count, duplicates: paged.duplicates, cover };
  return s;
}

// ── R2-01【正常】删除镜头的 A2 delete before = 删除前真实行；审计写入失败则整笔回滚 ─────
// 孤儿段形成路径：无（本用例只删一镜，不做归属相关动作）
// 候选构造方式：本用例不涉及候选
// 真实业务函数：set_storyboard（写镜 + 投影）、deleteStoryShot
// 测试辅助插入：无
// 人为构造损坏：无；故障注入 = 审计 INSERT 阶段抛错（不是数据库故障）
test('R2-01【正常】deleteStoryShot 的 before 快照逐列等于删除前的真实行；审计写入失败则删除与日志一起回滚', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const row = ssRows(p.id)[0];
  assert.ok(row.segment_id, '投影后镜应已有段指针');
  const segId = row.segment_id;

  deleteStoryShot(row.id);
  const logs = shotLogs(p.id, row.id);
  const del = logs.find((l) => l.action === 'delete');
  assert.ok(del, '必须有 A2 delete 日志');
  const { created_at, updated_at, ...beforeNoTs } = del.before;
  const { created_at: c0, updated_at: u0, ...rowNoTs } = row;
  assert.deepEqual(beforeNoTs, rowNoTs, 'delete before 必须逐列等于删除前的真实行');
  assert.equal(del.before.chapter_id, ch.id, 'before 里带稳定章节 id');
  assert.equal(del.before.segment_id, segId, 'before 里带删除那一刻的段指针');

  // ── B1-01：真正的「审计写入失败」注入 ──────────────────────────────────────
  // 顺序必须是：DELETE 成功 → INSERT change_logs 抛 → 事务回滚 → 镜恢复 + 日志零变化。
  const { p: p2, chapters: [ch2] } = mk();
  const ctx2 = ctxOf(p2.id);
  await writeShots(ctx2, ch2.title, [shotOf(1)]);
  const row2 = ssRows(p2.id)[0];
  const vid2 = addCandidate(p2.id, row2.segment_id);          // 候选宿主关系也必须原样
  const ids2 = ssIds(p2.id);
  const before2 = snap(p2.id, ids2);
  const logsBefore2 = shotLogs(p2.id, row2.id).length;

  const fault = installAuditInsertFault(db, { entity: 'story_shot', action: 'delete', entityId: row2.id });
  let err = null;
  try {
    deleteStoryShot(row2.id);
  } catch (e) {
    err = e;
  } finally {
    fault.restore();
  }

  // ① 异常确实发生在「审计 INSERT」阶段，且 DELETE 已经成功执行过
  assert.ok(err, '必须抛出注入的异常');
  assert.equal(err.code, 'INJECTED_AUDIT_INSERT_FAILURE', '异常必须来自审计写入注入，实际=' + (err.code || err.message));
  assert.equal(fault.state.injected, true, '必须命中 story_shot delete 的审计 INSERT');
  assert.equal(fault.state.injectedAction, 'delete');
  assert.equal(fault.state.injectedEntity, 'story_shot');
  assert.equal(fault.state.injectedEntityId, row2.id);
  assert.equal(fault.state.deleteCalls, 1, 'DELETE 语句必须被执行过一次');
  assert.equal(fault.state.deleteApplied, 1, 'DELETE 必须真实生效（changes=1）后才让审计写入失败');

  // ② 原行仍在，且逐列与事务前一致
  const still = db.prepare('SELECT * FROM story_shots WHERE id = ?').get(row2.id);
  assert.ok(still, '镜必须还在（删除已回滚）');
  assert.deepEqual({ ...still }, { ...row2 }, '回滚后整行必须与事务前逐列一致（含 updated_at）');

  // ③ change_logs 没有新增/删除/修改，④ ⑤ 候选与全部持久化表也零变化
  assert.equal(shotLogs(p2.id, row2.id).length, logsBefore2, '审计必须一起回滚（不留孤儿 delete 日志）');
  const after2 = snap(p2.id, ids2);
  const d2 = diffSnapshots(before2, after2);
  const detail2 = Object.entries(d2.tables).filter(([, v]) => v.added.length || v.removed.length || v.changed.length)
    .map(([t, v]) => `${t}:+${v.added.length}/-${v.removed.length}/~${v.changed.length}`).join(' ');
  assert.equal(d2.equal, true, '回滚必须是零持久化变化，实际差异：' + detail2);
  assert.equal(d2.logs.added + d2.logs.removed + d2.logs.changed, 0, 'change_logs 必须逐行无差异');
  assert.equal(db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid2).shot_id, row2.segment_id,
    '候选宿主关系不得变化');
});

// ── R2-02【历史】改名后留下的孤儿段（有候选）：证据只到「删除那一刻」，现状放行 ──────
// 孤儿段形成路径：真实业务 —— deleteStoryShot 删掉唯一指向该段的镜（段变 0 归属）+ Chapters.update 改名
// 候选构造方式：测试辅助 addCandidate() 直插 shot_videos（**不是**视频生成流程产出）
// 真实业务函数：set_storyboard、deleteStoryShot、Chapters.update、set_storyboard(clear)
// 测试辅助插入：候选行
// 人为构造损坏：无
test('R2-02【历史】改名 + 删镜留下的孤儿候选段：A2 只能证明"曾指向"，当前 clear 放行且不破坏数据', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  const victim = ssRows(p.id).find((r) => r.shot_no === 1);
  deleteStoryShot(victim.id);            // 正常业务：删镜 → 该段变 0 归属
  Chapters.update(ch.id, { title: '改名后的第1章' });

  // 证据面：delete before 里确实同时有 chapter_id 与 segment_id
  const del = shotLogs(p.id, victim.id).find((l) => l.action === 'delete');
  assert.equal(del.before.chapter_id, ch.id);
  assert.equal(del.before.segment_id, segs[0].id, '这条日志能证明"本章的镜曾指向该段"');

  // 现状行为：段既没有存活镜指向它（①），标题也已对不上（②）⇒ 不在候选集内 ⇒ clear 放行
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE segment_id = ?').get(segs[0].id).n, 0);
  assert.equal(db.prepare('SELECT chapter FROM shots WHERE id = ?').get(segs[0].id).chapter, '第1章');
  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  assert.match(out, /章级投影已在同一事务内完成/);
  assert.match(out, /仍挂生成候选/, '投影把它按 blocked 报出来（不是静默丢）');

  // 数据面：那段与候选都没被破坏
  const still = db.prepare('SELECT * FROM shots WHERE id = ?').get(segs[0].id);
  assert.ok(still && still.visual === '镜1');
  assert.equal(db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid).shot_id, segs[0].id);
});

// ── R2-03【正常】同一段的多条 A2 记录：只有内容变更时才顺带留下指针 ─────────────
// 孤儿段形成路径：无
// 候选构造方式：本用例不涉及候选
// 真实业务函数：set_storyboard、deleteStoryShot
// 测试辅助插入：无
// 人为构造损坏：无
test('R2-03【正常】同段多日志都会带 chapter_id/segment_id，但"只改指针"的更新不产日志', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const row = ssRows(p.id)[0];
  const seg = row.segment_id;

  // 改内容（非 VOLATILE）⇒ 有 update 日志，before/after 都含 segment_id
  await writeShots(ctx, ch.title, [shotOf(1, { visual: '改后' })]);
  // 再删 ⇒ 有 delete 日志
  deleteStoryShot(row.id);

  const logs = shotLogs(p.id, row.id);
  assert.deepEqual(logs.map((l) => l.action), ['create', 'update', 'delete']);
  assert.equal(logs[0].after.segment_id, '', 'create 时还没投影，指针为空串');
  assert.equal(logs[1].before.segment_id, seg, 'update 的 before 携带当时指针');
  assert.equal(logs[1].after.segment_id, seg, '内容改动没有换段 ⇒ 指针不变');
  assert.equal(logs[2].before.segment_id, seg);
  assert.ok(logs.every((l) => (l.before || l.after).chapter_id === ch.id));
});

// ── R2-04【正常】决定性证据：投影改指针（裸 SQL）不产生任何日志 ─────────────────
// 孤儿段形成路径：投影把两镜合并为一段（unused 段并不会留下归属）
// 候选构造方式：本用例不涉及候选
// 真实业务函数：insertStoryShot、projectSceneUnits
// 测试辅助插入：无
// 人为构造损坏：无
test('R2-04【正常】投影把两镜合并成一段会改 story_shots.segment_id，但 change_logs 一条不增', async () => {
  const { p, chapters: [ch] } = mk();
  const scene = db.prepare('SELECT id FROM scene_states WHERE project_id = ?').get(p.id).id;
  // 走真实写入函数建两镜（各自一段）
  const a = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: scene, shot_no: 1, global_no: 1,
    visual_content: '甲', story_duration: 3, spec_source: 'manual',
  });
  const b = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: scene, shot_no: 2, global_no: 2,
    visual_content: '乙', story_duration: 3, spec_source: 'manual',
  });
  projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: scene });
  const ptr0 = db.prepare('SELECT id, segment_id FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(p.id);
  assert.equal(new Set(ptr0.map((r) => r.segment_id)).size, 2, '先是两镜两段');
  const logs0 = db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot'").get(p.id).n;

  // 显式指定「两镜一段」⇒ 第 2 镜的指针必须换到第 1 段
  projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: scene, units: [{ shot_ids: [a.id, b.id] }] });
  const ptr1 = db.prepare('SELECT id, segment_id FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(p.id);
  const logs1 = db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot'").get(p.id).n;

  assert.equal(new Set(ptr1.map((r) => r.segment_id)).size, 1, '合并后两镜指向同一段');
  assert.notEqual(ptr1[1].segment_id, ptr0[1].segment_id, '第 2 镜的段指针确实变了');
  assert.equal(logs1, logs0, '**改指针没有产生任何 A2 日志**（VOLATILE + 投影裸 SQL）');
  // 这条断言就是本轮结论的硬证据：想靠 A2 还原"某镜曾经指向哪个段"必然漏掉这一段历史。
});

// ── R2-05【探针】同一段被两章镜共享：按日志归因会把段同时算给两章 ───────────────
// 孤儿段形成路径：人为构造 —— 用 UPDATE 把第二章的镜强行指到第一章的段（脏数据）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、deleteStoryShot、assertNoRenderCandidates
// 测试辅助插入：候选行 + 跨章指针（UPDATE）
// 人为构造损坏：跨章共享段 = 人为冲突数据
test('R2-05【探针】同一段被两章镜共享时，delete 日志不足以判定唯一归属', async () => {
  const { p, chapters } = mk(true, 2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg1 = allSegs(p.id).find((s) => s.visual === '镜1');
  // 人为制造冲突：让第二章的镜也指向第一章的段
  db.prepare('UPDATE story_shots SET segment_id = ? WHERE project_id = ? AND chapter_id = ?').run(seg1.id, p.id, ch2.id);
  addCandidate(p.id, seg1.id);
  const ch2Shot = ssRows(p.id).find((r) => r.chapter_id === ch2.id);
  deleteStoryShot(ch2Shot.id);

  const del = shotLogs(p.id, ch2Shot.id).find((l) => l.action === 'delete');
  assert.equal(del.before.chapter_id, ch2.id);
  assert.equal(del.before.segment_id, seg1.id, '日志会显示"第二章的镜曾指向该段"');
  // 而段 id 是按第一章派生的：任何"按日志归属"的实现都会把这个段同时算到两章头上
  // （保守方向：多阻断；但会误伤第二章——因此不能直接采用日志通道，见报告 §八）
  assert.throws(() => assertNoRenderCandidates(db, p.id, ch1), (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES');
  assert.doesNotThrow(() => assertNoRenderCandidates(db, p.id, ch2), '现状：第二章不在候选集内（其镜已删、标题也不匹配）');
});

// ── R2-06【探针】无任何 A2 记录的孤儿段：不得推断归属 ──────────────────────────
// 孤儿段形成路径：人为直插 shots 行（从未被任何镜引用，标题也不对应任何现存章节）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard(clear)
// 测试辅助插入：孤儿段行 + 候选行
// 人为构造损坏：孤儿段 = 人为损坏数据（无 create 日志、无归属）
test('R2-06【探针】库里直插的孤儿段（无 create 日志）无法证明归属，clear 放行且不破坏它', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  // 直插一个"从未被任何镜引用、且标题也对不上任何现存章节"的段（无 create 日志、无 story_shots 关联）
  db.prepare('INSERT INTO shots (id, project_id, chapter, idx, visual, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('seg_orphan_no_log', p.id, '旧章名-已不存在', 9, '孤儿段', 'pending', 1, 1);
  const vid = addCandidate(p.id, 'seg_orphan_no_log');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity_id = ?").get(p.id, 'seg_orphan_no_log').n, 0);

  const out = await writeShots(ctx, ch.title, [shotOf(1, { visual: '重写' })], { clear: true });
  assert.match(out, /章级投影已在同一事务内完成/);
  assert.ok(db.prepare('SELECT id FROM shots WHERE id = ?').get('seg_orphan_no_log'), '孤儿段不得被删');
  assert.equal(db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid).shot_id, 'seg_orphan_no_log');
});

// ── R2-07【探针】日志缺字段：视为无法证明（系统不因此误判或崩溃）──────────────
// 孤儿段形成路径：真实业务（删镜 + 改名）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、deleteStoryShot、Chapters.update
// 测试辅助插入：候选行；另有 UPDATE change_logs 抹字段
// 人为构造损坏：审计 before 被抹掉 segment_id（人为损坏探针）
test('R2-07【探针】delete 日志被抹掉 segment_id 后，无法再证明归属，且系统行为不因此改变', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const victim = ssRows(p.id).find((r) => r.shot_no === 1);
  deleteStoryShot(victim.id);
  const del = db.prepare("SELECT * FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND action = 'delete'").get(p.id);
  const parsed = JSON.parse(del.before);
  delete parsed.segment_id;
  db.prepare('UPDATE change_logs SET before = ? WHERE id = ?').run(JSON.stringify(parsed), del.id);
  // §4.2 的规范场景：章改名 ⇒ 标题通道也失效，只剩"曾经指向"这类日志证据
  Chapters.update(ch.id, { title: '改名后的第1章' });

  const after = db.prepare('SELECT * FROM change_logs WHERE id = ?').get(del.id);
  assert.ok(!('segment_id' in JSON.parse(after.before)), '该日志已不含 segment_id ⇒ 视为无法证明');
  // 系统不得因为"日志缺字段"而误判候选归属
  assert.doesNotThrow(() => assertNoRenderCandidates(db, p.id, Chapters.get(ch.id)),
    '缺字段的日志不得被当成归属证据（注意：必须用重新读到的章节对象，旧对象的 .title 仍是旧标题）');
  addCandidate(p.id, segs[0].id);
  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true });
  assert.match(out, /章级投影已在同一事务内完成/);
});

// ── R2-08【探针】日志被删：剩余日志"看起来一致"也不能证明归属 ───────────────────
// 孤儿段形成路径：真实业务（删镜 + 改名）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、deleteStoryShot、Chapters.update
// 测试辅助插入：候选行；另有 DELETE change_logs
// 人为构造损坏：审计 delete 日志被整条删除（人为损坏探针）
test('R2-08【探针】删掉 A2 delete 日志后，孤儿段失去唯一证据；不得据此认定归属完整', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  addCandidate(p.id, segs[0].id);
  const victim = ssRows(p.id).find((r) => r.shot_no === 1);
  deleteStoryShot(victim.id);
  const del = db.prepare("SELECT id FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND action = 'delete'").get(p.id);
  db.prepare('DELETE FROM change_logs WHERE id = ?').run(del.id);
  Chapters.update(ch.id, { title: '改名后的第1章' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND action = 'delete'").get(p.id).n, 0,
    '证据已被移除（损坏探针）');
  // 其余日志仍然"看起来一致"（create/update 都在），但没有任何一条能把 segs[0] 与本章连起来
  assert.doesNotThrow(() => assertNoRenderCandidates(db, p.id, Chapters.get(ch.id)));
  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true });
  assert.match(out, /章级投影已在同一事务内完成/);
  assert.ok(db.prepare('SELECT id FROM shots WHERE id = ?').get(segs[0].id), '段不得被删');
});

// ── R2-09【正常】两章候选隔离 ─────────────────────────────────────────────
// 孤儿段形成路径：无（正常两章各有段）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、set_storyboard(clear)
// 测试辅助插入：候选行
// 人为构造损坏：无
test('R2-09【正常】两章候选隔离：有候选的章被拒，另一章 clear 照常', async () => {
  const { p, chapters } = mk(true, 2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg1 = allSegs(p.id).find((s) => s.visual === '镜1');
  addCandidate(p.id, seg1.id);

  await assert.rejects(
    () => writeShots(ctx, ch1.title, [shotOf(1, { visual: '一章重写' })], { clear: true }),
    (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES',
  );
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章重写' })], { clear: true });
  assert.equal(allSegs(p.id).find((s) => s.chapter === ch2.title).visual, '二章重写');
  assert.equal(db.prepare('SELECT visual FROM shots WHERE id = ?').get(seg1.id).visual, '镜1', '第一章的段不受影响');
});

// ── R2-10【历史】无归属孤儿段仍按投影既有规则处理（blocked + 遗留段让位）────────
// 孤儿段形成路径：真实业务（删镜 → 段 0 归属；随后投影给零镜场次排遗留段序）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、deleteStoryShot、projectChapterUnits（经 set_storyboard）
// 测试辅助插入：候选行
// 人为构造损坏：无
test('R2-10【历史】孤儿段在投影里以 blocked 保留，章内 idx 仍唯一（既有语义不变）', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  deleteStoryShot(ssRows(p.id).find((r) => r.shot_no === 1).id);
  await writeShots(ctx, ch.title, [shotOf(2, { visual: '乙改' })]);
  const all = allSegs(p.id);
  const idxs = all.map((s) => Number(s.idx));
  assert.equal(new Set(idxs).size, idxs.length, '章内 idx 必须唯一，实际=' + idxs.join(','));
  assert.ok(all.find((s) => s.id === segs[0].id), '孤儿段保留（blocked，不删）');
  assert.equal(db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid).shot_id, segs[0].id);
});

// ── R2-11【正常】拒绝操作前后：全表 + 完整 change_logs 无任何变化 ──────────────
// 孤儿段形成路径：真实业务（改名后候选仍在章 id 通道内 → 这是"当前归属可识别"的场景）
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：set_storyboard、Chapters.update、set_storyboard(clear)
// 测试辅助插入：候选行
// 人为构造损坏：无
test('R2-11【正常】候选保护拒绝前后，全部持久化表与完整 change_logs 逐行无差异', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  addCandidate(p.id, segs[0].id);
  Chapters.update(ch.id, { title: '改名后的第1章' });

  const ids = ssIds(p.id);
  const before = snap(p.id, ids);
  emitSnap('sqlite-r2-11-before.json', before, { case: 'R2-11', phase: 'before', projectName: p.name });
  let err = null;
  try {
    await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true });
  } catch (e) { err = e; }
  assert.ok(err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES');
  const after = snap(p.id, ids);

  const d = diffSnapshots(before, after);
  const detail = Object.entries(d.tables).filter(([, v]) => v.added.length || v.removed.length || v.changed.length)
    .map(([t, v]) => `${t}:+${v.added.length}/-${v.removed.length}/~${v.changed.length}`).join(' ');
  assert.equal(d.equal, true, '拒绝操作必须零持久化变化，实际差异：' + detail);
  assert.equal(d.logs.added + d.logs.removed + d.logs.changed, 0, 'change_logs 必须逐行无差异');
  assert.equal(before.logs.total, after.logs.total);
  assert.ok(before.logs.total > 5, '本用例日志量应足以覆盖多类事件，实际=' + before.logs.total);
  assert.equal(before.logs.paged.cover.ok, true, '分页读取必须逐字段与直读一致');

  emitSnap('sqlite-r2-11-after.json', after, {
    case: 'R2-11', phase: 'after', projectName: p.name,
    comparison: {
      equal: d.equal,
      tables: Object.fromEntries(Object.entries(d.tables).map(([t, v]) => [t, {
        added: v.added.length, removed: v.removed.length, changed: v.changed.length,
      }])),
      logs: d.logs,
      note: '拒绝操作必须零变化；本文件为操作后的原始记录，与 before 直接对应',
    },
  });
});

// ── R2-12【正常】legacy 删章与结构化删章：各自既有行为不变 ────────────────────
// 孤儿段形成路径：无
// 候选构造方式：测试辅助 addCandidate() 直插
// 真实业务函数：Shots.create、Chapters.remove（legacy 级联 / 结构化拒绝）
// 测试辅助插入：候选行
// 人为构造损坏：无
test('R2-12【正常】legacy 删章照旧级联删候选；结构化删章遇候选仍拒绝', async () => {
  // legacy
  const { p: pl, chapters: [chl] } = mk(false);
  const sl = Shots.create(pl.id, { chapter: chl.title, visual: '旧链路段', duration: 3 }, { writer: 'creative' });
  addCandidate(pl.id, sl.id);
  assert.equal(Chapters.remove(chl.id), true);
  assert.equal(Shots.get(sl.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE shot_id = ?').get(sl.id).n, 0);

  // 结构化
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const seg = allSegs(p.id)[0];
  addCandidate(p.id, seg.id);
  const ids = ssIds(p.id);
  const before = snap(p.id, ids);
  emitSnap('sqlite-r2-12-before.json', before, { case: 'R2-12', phase: 'before', projectName: p.name });
  let err = null;
  try { Chapters.remove(ch.id); } catch (e) { err = e; }
  assert.ok(err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES');
  const after = snap(p.id, ids);
  const d = diffSnapshots(before, after);
  assert.equal(d.equal, true, '结构化删章拒绝也必须零变化');
  emitSnap('sqlite-r2-12-after.json', after, {
    case: 'R2-12', phase: 'after', projectName: p.name,
    comparison: { equal: d.equal, logs: d.logs, note: '结构化删章遇候选必须拒绝且零变化' },
  });
});

// ── R2-13【机制探针】updateStoryShot 只改 VOLATILE 指针 ⇒ 不产生 A2 内容日志 ────
// 孤儿段形成路径：不适用（本用例只验证审计过滤机制）
// 候选构造方式：不涉及
// 真实业务函数：set_storyboard、updateStoryShot（真实导入并调用，不是裸 SQL）
// 测试辅助插入：无
// 人为构造损坏：段 id 是合成的（`seg_synthetic_pointer_*`）—— 本用例只测 VOLATILE 过滤，
//   不代表生产业务会写入这种 id，因此标注为【机制探针】，不得当作"完整生产场景"证据。
test('R2-13【机制探针】updateStoryShot 只改 segment_id 不产生 A2 内容日志（对照组改内容会产日志）', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const row = ssRows(p.id)[0];
  assert.ok(row.segment_id, '投影后应有段指针');
  const logsBefore = shotLogs(p.id, row.id);
  const updBefore = db.prepare(
    "SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND action = 'update'",
  ).get(p.id).n;

  const synth = 'seg_synthetic_pointer_' + seq;
  nextMs(row.updated_at);                       // 保证 updated_at 能真的前进 1ms
  const r1 = updateStoryShot(row.id, { segment_id: synth });
  assert.equal(r1.changed, true, '更新必须真的落库');

  const cur = db.prepare('SELECT * FROM story_shots WHERE id = ?').get(row.id);
  assert.equal(cur.segment_id, synth, '指针必须真的变了');
  assert.ok(Number(cur.updated_at) > Number(row.updated_at), 'updated_at 必须按实现前进');

  const logsAfter = shotLogs(p.id, row.id);
  assert.equal(logsAfter.length, logsBefore.length, '只改 VOLATILE 指针不得新增该镜的 A2 日志');
  assert.deepEqual(logsAfter.map((l) => l.action), logsBefore.map((l) => l.action), '动作序列也不得变化');
  const updAfter = db.prepare(
    "SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND action = 'update'",
  ).get(p.id).n;
  assert.equal(updAfter, updBefore, '项目内不得出现任何能掩盖该变化的 story_shot update 日志');

  // 对照组：同一条真实路径改**内容**字段必须产日志 —— 证明"没日志"是 VOLATILE 过滤造成的，
  // 不是审计链路坏了。
  nextMs(cur.updated_at);
  updateStoryShot(row.id, { visual_content: '改内容' });
  const logsControl = shotLogs(p.id, row.id);
  assert.equal(logsControl.length, logsBefore.length + 1, '改内容必须产生 1 条 update 日志');
  assert.equal(logsControl[logsControl.length - 1].action, 'update');
  assert.equal(logsControl[logsControl.length - 1].after.segment_id, synth, '该 update 顺带记录当前指针');
});

// ── R2-14【构造】change_logs 超过 500 条：分页仍能读全，且逐字段与直读一致 ─────────
// 孤儿段形成路径：不适用
// 候选构造方式：不涉及
// 真实业务函数：无（本用例只验证**读取**链路：listChanges 分页 vs 直读）
// 测试辅助插入：520 条 change_logs（形状合法、ts 递增、id 唯一）
// 人为构造损坏：无（记录内容合法；before/after 的键顺序刻意不同，用来验证稳定序列化）
test('R2-14【构造】520 条审计记录：分页（200/页）读全、无重复遗漏、内容与直读逐字段一致', async () => {
  const { p } = mk();
  // mk() 自己会留下几条日志（建章/建资产），所以先记基数，只对本次新增的 520 条下断言
  const preCount = Number(db.prepare('SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ?').get(p.id).n);
  const base = Date.now() - 1_000_000;
  const ins = db.prepare('INSERT INTO change_logs (id,project_id,batch_id,ts,source,entity,entity_id,action,before,after,revert_of,reverted_by,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 520; i += 1) {
    ins.run(
      'cl-r2-14-' + seq + '-' + String(i).padStart(4, '0'), p.id, 'batch-r2-14', base + i, 'internal',
      'story_shot', 'ss-r2-14-' + i, 'update',
      JSON.stringify({ n: i, nested: { b: 1, a: [2, 3] } }),
      JSON.stringify({ n: i, nested: { a: [2, 3], b: 1 } }),
      '', '', JSON.stringify({ origin: 'R2-14' }),
    );
  }
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ?').get(p.id).n);
  assert.equal(total, preCount + 520, `本项目日志必须是「基数 ${preCount} + 新增 520」`);

  const paged = pageAllLogs(listChanges, p.id, 200);
  assert.ok(paged.pages > 1, '页数必须大于 1，实际=' + paged.pages);
  assert.equal(paged.count, total, '必须读满本项目全部日志（' + total + ' 条）');
  assert.equal(paged.duplicates, 0, '不得出现重复记录');

  const direct = db.prepare('SELECT * FROM change_logs WHERE project_id = ? ORDER BY ts ASC, id ASC').all(p.id);
  const cover = compareLogCovers(paged, direct);
  assert.equal(cover.ok, true, '分页与直读必须逐字段一致，实际：' + JSON.stringify({
    missing: cover.missing.length, extra: cover.extra.length, fieldDiffs: cover.fieldDiffs.length,
  }));
  assert.equal(cover.missing.length, 0);
  assert.equal(cover.extra.length, 0);
  assert.equal(cover.fieldDiffs.length, 0);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 占用中 */ } });
