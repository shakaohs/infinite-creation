#!/usr/bin/env node
// D02-56-R2 · PostgreSQL 专项：孤儿段候选的「历史归属证据」调查
//
//   PGR2-01 delete before 快照逐列等于删除前真实行（A2 证据保真度）
//   PGR2-02 改名 + 删镜后的孤儿候选段：现状放行，段与候选不被破坏（缺口实测）
//   PGR2-03 投影合并两段会改 segment_id，但 change_logs 一条不增（决定性：日志不完整）
//   PGR2-04 同一段被两章镜共享：delete 日志不足以判定唯一归属（冲突探针）
//   PGR2-05 无任何日志的孤儿段：不得推断归属，clear 放行且不破坏它（损坏探针）
//   PGR2-06 候选保护拒绝前后：全表 + 完整 change_logs 逐行无差异
//   PGR2-07 两章候选隔离
//   PGR2-08 结构化删章遇候选：拒绝且零变化（R1/D53 语义回归）
//
// 安全前置：只连 infinite_creation_test（库名不符 exit 2）。
// 快照逻辑与 SQLite 侧共用 `tests/helpers/project-snapshot.mjs`（同一份实现，避免两套口径）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56r2-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const core = await import('../../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../../lib/agent/tools.js');
const { deleteStoryShot, insertStoryShot } = await import('../../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../../lib/core/render/project-units.js');
// Windows 下 import() 必须用 file:// URL（直接给 D:////... 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME）
const { snapshotProject, pageAllLogs, diffSnapshots } = await import(
  pathToFileURL(path.join(ROOT, 'tests', 'helpers', 'project-snapshot.mjs')).href
);
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges, assertNoRenderCandidates } = core;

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
function mk(chapters = 1) {
  seq += 1;
  const p = Projects.create({ name: 'd56r2-pg-' + Date.now() + '-' + seq });
  setStructuredSpec(p.id, true);
  const list = [Chapters.list(p.id)[0]];
  for (let i = 1; i < chapters; i += 1) list.push(Chapters.create(p.id, { title: '第' + (i + 1) + '章' }));
  for (const ch of list) {
    const a = Assets.create(p.id, { category: 'scene', name: '场-' + ch.id.slice(0, 6) + '-' + seq });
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
  const id = 'pg56r2-' + Date.now() + '-' + candSeq;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/c-' + id + '.mp4', 7, 1, 1, 1);
  return id;
};
const shotLogRows = (pid, shotId) => db.prepare(
  "SELECT * FROM change_logs WHERE project_id = ? AND entity = 'story_shot' AND entity_id = ? ORDER BY ts ASC, id ASC",
).all(pid, shotId).map((r) => ({ ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null }));
function snap(pid, shotIds) {
  const s = snapshotProject(db, pid, { shotIds });
  const paged = pageAllLogs(listChanges, pid, 200);
  if (paged.rows !== s.logs.total) throw new Error(`分页读取不全：paged=${paged.rows} total=${s.logs.total}`);
  if (!s.logs.complete) throw new Error(`直读不全：read=${s.logs.rows.length} total=${s.logs.total}`);
  s.logs.paged = paged;
  return s;
}

// ── 01 A2 delete before 保真 ────────────────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const row = ssRows(p.id)[0];
  deleteStoryShot(row.id);
  const del = shotLogRows(p.id, row.id).find((l) => l.action === 'delete');
  const { created_at, updated_at, ...beforeNoTs } = del.before;
  const { created_at: c0, updated_at: u0, ...rowNoTs } = row;
  const ok = JSON.stringify(beforeNoTs) === JSON.stringify(rowNoTs)
    && del.before.chapter_id === ch.id && del.before.segment_id === row.segment_id;
  record('PGR2-01', 'delete before 逐列等于删除前真实行（含 chapter_id / segment_id）', ok,
    `chapter=${del.before.chapter_id === ch.id} seg=${del.before.segment_id === row.segment_id}`);
} catch (e) {
  record('PGR2-01', 'delete before 保真', false, `${e.code || ''} ${e.message}`);
}

// ── 02 改名 + 孤儿候选段：现状放行，数据不被破坏 ────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  const victim = ssRows(p.id).find((r) => r.shot_no === 1);
  deleteStoryShot(victim.id);
  const del = shotLogRows(p.id, victim.id).find((l) => l.action === 'delete');
  Chapters.update(ch.id, { title: '改名后的第1章' });
  const evidence = del.before.chapter_id === ch.id && del.before.segment_id === segs[0].id;
  const liveOwners = Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE segment_id = ?').get(segs[0].id).n);

  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  const still = db.prepare('SELECT * FROM shots WHERE id = ?').get(segs[0].id);
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid);
  const ok = evidence && liveOwners === 0 && /章级投影已在同一事务内完成/.test(out)
    && /仍挂生成候选/.test(out) && !!still && still.visual === '镜1' && cand.shot_id === segs[0].id;
  record('PGR2-02', '改名 + 孤儿候选段：A2 只能证明"曾指向"，现状放行但段/候选不被破坏', ok,
    `evidence=${evidence} liveOwners=${liveOwners} kept=${!!still} candHost=${cand && cand.shot_id === segs[0].id}`);
} catch (e) {
  record('PGR2-02', '改名 + 孤儿候选段', false, `${e.code || ''} ${e.message}`);
}

// ── 03 投影改指针不产日志（决定性）────────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const scene = db.prepare('SELECT id FROM scene_states WHERE project_id = ?').get(p.id).id;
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
  const logs0 = Number(db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot'").get(p.id).n);
  projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: scene, units: [{ shot_ids: [a.id, b.id] }] });
  const ptr1 = db.prepare('SELECT id, segment_id FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(p.id);
  const logs1 = Number(db.prepare("SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ? AND entity = 'story_shot'").get(p.id).n);
  const ok = new Set(ptr0.map((r) => r.segment_id)).size === 2
    && new Set(ptr1.map((r) => r.segment_id)).size === 1
    && ptr1[1].segment_id !== ptr0[1].segment_id
    && logs1 === logs0;
  record('PGR2-03', '投影合并两段改指针，但 A2 日志零增量（日志不足以还原段归属史）', ok,
    `ptrChanged=${ptr1[1].segment_id !== ptr0[1].segment_id} logs=${logs0}->${logs1}`);
} catch (e) {
  record('PGR2-03', '投影改指针不产日志', false, `${e.code || ''} ${e.message}`);
}

// ── 04 共享段：delete 日志不足以判定唯一归属（冲突探针）────────────────
try {
  const { p, chapters } = mk(2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg1 = allSegs(p.id).find((s) => s.visual === '镜1');
  db.prepare('UPDATE story_shots SET segment_id = ? WHERE project_id = ? AND chapter_id = ?').run(seg1.id, p.id, ch2.id);
  addCandidate(p.id, seg1.id);
  const ch2Shot = ssRows(p.id).find((r) => r.chapter_id === ch2.id);
  deleteStoryShot(ch2Shot.id);
  const del = shotLogRows(p.id, ch2Shot.id).find((l) => l.action === 'delete');
  let ch1Blocked = false;
  let ch2Blocked = false;
  try { assertNoRenderCandidates(db, p.id, Chapters.get(ch1.id)); } catch { ch1Blocked = true; }
  try { assertNoRenderCandidates(db, p.id, Chapters.get(ch2.id)); } catch { ch2Blocked = true; }
  const ok = del.before.chapter_id === ch2.id && del.before.segment_id === seg1.id && ch1Blocked && !ch2Blocked;
  record('PGR2-04', '共享段：delete 日志会显示第二章"曾指向"，但段实际派生自第一章（日志不能独立定归属）', ok,
    `delLog=${del.before.chapter_id === ch2.id && del.before.segment_id === seg1.id} ch1Blocked=${ch1Blocked} ch2Blocked=${ch2Blocked}`);
} catch (e) {
  record('PGR2-04', '共享段归属冲突探针', false, `${e.code || ''} ${e.message}`);
}

// ── 05 无日志孤儿段（损坏探针）────────────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  // PG 测试库是跨轮复用的：任何写死 id 的造数第二轮就撞主键（PITFALLS #86）
  const orphanId = 'seg_pg_orphan_' + Date.now() + '_' + Math.random().toString(16).slice(2, 8);
  db.prepare('INSERT INTO shots (id, project_id, chapter, idx, visual, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(orphanId, p.id, '旧章名-已不存在', 9, '孤儿段', 'pending', 1, 1);
  const vid = addCandidate(p.id, orphanId);
  const out = await writeShots(ctx, ch.title, [shotOf(1, { visual: '重写' })], { clear: true });
  const kept = !!db.prepare('SELECT id FROM shots WHERE id = ?').get(orphanId);
  const ok = /章级投影已在同一事务内完成/.test(out) && kept
    && db.prepare('SELECT shot_id FROM shot_videos WHERE id = ?').get(vid).shot_id === orphanId;
  record('PGR2-05', '无日志孤儿段：不推断归属、clear 放行，且段/候选不被破坏', ok, `kept=${kept}`);
} catch (e) {
  record('PGR2-05', '无日志孤儿段', false, `${e.code || ''} ${e.message}`);
}

// ── 06 拒绝前后：全表 + 完整日志零差异 ─────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1), shotOf(2)]);
  addCandidate(p.id, allSegs(p.id)[0].id);
  Chapters.update(ch.id, { title: '改名后的第1章' });
  const ids = ssIds(p.id);
  const before = snap(p.id, ids);
  let err = null;
  try { await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true }); } catch (e) { err = e; }
  const after = snap(p.id, ids);
  const d = diffSnapshots(before, after);
  const detail = Object.entries(d.tables).filter(([, v]) => v.added.length || v.removed.length || v.changed.length)
    .map(([t, v]) => `${t}:+${v.added.length}/-${v.removed.length}/~${v.changed.length}`).join(' ');
  record('PGR2-06', '候选保护拒绝前后：全表与完整 change_logs 逐行无差异', !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && d.equal,
    `err=${err && err.code} logs=${before.logs.total}->${after.logs.total} diff=${detail || '(无)'}`);
} catch (e) {
  record('PGR2-06', '拒绝前后零差异', false, `${e.code || ''} ${e.message}`);
}

// ── 07 两章隔离 ───────────────────────────────────────────────────────
try {
  const { p, chapters } = mk(2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg1 = allSegs(p.id).find((s) => s.visual === '镜1');
  addCandidate(p.id, seg1.id);
  let blocked = false;
  try { await writeShots(ctx, ch1.title, [shotOf(1, { visual: '一章重写' })], { clear: true }); } catch (e) { blocked = e.code === 'CHAPTER_HAS_RENDER_CANDIDATES'; }
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章重写' })], { clear: true });
  const ok = blocked && allSegs(p.id).find((s) => s.chapter === ch2.title).visual === '二章重写'
    && db.prepare('SELECT visual FROM shots WHERE id = ?').get(seg1.id).visual === '镜1';
  record('PGR2-07', '两章候选隔离：有候选的章被拒，另一章照常', ok, `blocked=${blocked}`);
} catch (e) {
  record('PGR2-07', '两章隔离', false, `${e.code || ''} ${e.message}`);
}

// ── 08 结构化删章遇候选：拒绝且零变化 ─────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  addCandidate(p.id, allSegs(p.id)[0].id);
  const ids = ssIds(p.id);
  const before = snap(p.id, ids);
  let err = null;
  try { Chapters.remove(ch.id); } catch (e) { err = e; }
  const d = diffSnapshots(before, snap(p.id, ids));
  record('PGR2-08', '结构化删章遇候选：CHAPTER_HAS_RENDER_CANDIDATES 且全表零变化', !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && d.equal,
    `err=${err && err.code} equal=${d.equal}`);
} catch (e) {
  record('PGR2-08', '结构化删章遇候选', false, `${e.code || ''} ${e.message}`);
}

const pass = results.filter((r) => r.ok).length;
log('');
log(`D56-R2-PG-RESULT ${JSON.stringify({ total: results.length, pass, fail: results.length - pass, ok: pass === results.length })}`);
process.exit(pass === results.length ? 0 : 1);
