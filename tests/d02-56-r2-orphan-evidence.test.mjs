// D02-56-R2 · 孤儿段候选的「历史归属证据」调查（SQLite）
//
// 本轮不是「把候选查询命中更多段」，而是回答：**一个已经失去当前章节关联的候选段，能否被
// 准确、可验证地判定属于哪个章节**。每条用例都标注数据来源：
//   【正常】  真实业务函数产生（set_storyboard / projectSceneUnits / deleteStoryShot …）
//   【历史】  由正常业务路径留下的边界状态（删镜后改名等），不代表本轮新写入
//   【探针】  人为构造的损坏/冲突数据，只能证明"系统面对异常输入的行为"，**不得**说成生产路径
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
const { deleteStoryShot, insertStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../lib/core/render/project-units.js');
const { snapshotProject, pageAllLogs, diffSnapshots } = await import('./helpers/project-snapshot.mjs');

const { getDb, Projects, Chapters, Assets, Shots, listChanges, assertNoRenderCandidates, upsertSceneStates } = core;
const db = getDb();
let seq = 0;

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

/** 完整快照（含完整 change_logs 直读 + 条数校验），并校验分页接口覆盖一致 */
function snap(pid, shotIds) {
  const s = snapshotProject(db, pid, { shotIds });
  const paged = pageAllLogs(listChanges, pid, 200);
  assert.equal(paged.rows, s.logs.total, '分页接口必须能读全量（不允许漏页）');
  assert.equal(s.logs.complete, true, '直读条数必须等于表内条数');
  s.logs.paged = paged;
  return s;
}

// ── R2-01【正常】删除镜头的 A2 delete before = 删除前真实行，且与删除同事务 ─────────
test('R2-01【正常】deleteStoryShot 的 before 快照逐列等于删除前的真实行；失败则一起回滚', async () => {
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

  // 同事务：让 DELETE 语句抛错，删除与日志一起回滚
  const { p: p2, chapters: [ch2] } = mk();
  const ctx2 = ctxOf(p2.id);
  await writeShots(ctx2, ch2.title, [shotOf(1)]);
  const row2 = ssRows(p2.id)[0];
  const before2 = shotLogs(p2.id, row2.id).length;
  const orig = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/^DELETE FROM story_shots WHERE id = \?$/.test(String(sql).trim())) throw new Error('injected delete failure');
    return orig(sql);
  };
  try {
    assert.throws(() => deleteStoryShot(row2.id), /injected delete failure/);
  } finally {
    db.prepare = orig;
  }
  assert.ok(db.prepare('SELECT id FROM story_shots WHERE id = ?').get(row2.id), '镜必须还在（删除已回滚）');
  assert.equal(shotLogs(p2.id, row2.id).length, before2, '审计也必须一起回滚（不留孤儿 delete 日志）');
});

// ── R2-02【历史】改名后留下的孤儿段（有候选）：证据只到「删除那一刻」，现状放行 ──────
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
test('R2-11【正常】候选保护拒绝前后，全部持久化表与完整 change_logs 逐行无差异', async () => {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  addCandidate(p.id, segs[0].id);
  Chapters.update(ch.id, { title: '改名后的第1章' });

  const ids = ssIds(p.id);
  const before = snap(p.id, ids);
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
});

// ── R2-12【正常】legacy 删章与结构化删章：各自既有行为不变 ────────────────────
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
  let err = null;
  try { Chapters.remove(ch.id); } catch (e) { err = e; }
  assert.ok(err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES');
  assert.equal(diffSnapshots(before, snap(p.id, ids)).equal, true, '结构化删章拒绝也必须零变化');
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 占用中 */ } });
