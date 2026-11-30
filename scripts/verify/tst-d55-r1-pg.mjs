#!/usr/bin/env node
// D02-55-R1 · PostgreSQL 专项：章级投影「遗留段」章内段序唯一
//
//   PGR1-01 正常多场次：段序 1..N 连续、等于叙事顺序
//   PGR1-02 清空首场次：遗留段保留并排到末尾，章内 idx 唯一
//   PGR1-03 清空中间场次：S03 不与 S02 旧段撞号
//   PGR1-04 有候选的遗留段：候选逐列不变、段 id 不变、只调 idx
//   PGR1-05 无候选的遗留段：保留（既有边界）但让出独占 idx
//   PGR1-06 场次恢复：不复用有候选的历史身份、旧段内容不被覆盖、再投幂等
//   PGR1-07 重复投影：idx 不漂移、无无意义审计
//   PGR1-08 多章节隔离：另一章一字不动
//   PGR1-09 候选保护回归：有候选段内容变化 ⇒ UNIT_SEGMENT_CANDIDATE_CONFLICT
//   PGR1-10 投影中途失败 ⇒ 整章回滚（章内段行数不变）
//
// 安全前置：只连 infinite_creation_test。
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
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55r1-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges } = core;
const { projectChapterUnits } = await import('../../lib/core/render/project-units.js');

const db = getDb();
let seq = 0;
let gno = 0;

const segsOfCh = (pid, title) => db.prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx ASC, id ASC').all(pid, title);
const segById = (id) => db.prepare('SELECT * FROM shots WHERE id = ?').get(id);
const shotRow = (pid, cid, no) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? AND shot_no = ?').get(pid, cid, no);
const uidOf = (pid, key) => db.prepare('SELECT id FROM scene_states WHERE project_id = ? AND scene_key = ?').get(pid, key).id;
const uniqueIdx = (pid, title) => {
  const idxs = segsOfCh(pid, title).map((s) => Number(s.idx));
  return { ok: new Set(idxs).size === idxs.length, idxs };
};
const delShot = (id) => db.prepare('DELETE FROM story_shots WHERE id = ?').run(id);

function mk({ scenes = ['S01'], chapters = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd55r1-pg-' + Date.now() + '-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  for (const key of scenes) {
    const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-' + seq });
    upsertSceneStates(p.id, ch, [{ scene_key: key, scene_id: a.id }]);
  }
  const extra = [];
  for (let i = 1; i < chapters; i += 1) {
    const c = Chapters.create(p.id, { title: '第' + (i + 1) + '章' });
    for (const key of scenes) {
      const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-c' + i + '-' + seq });
      upsertSceneStates(p.id, c, [{ scene_key: key, scene_id: a.id }]);
    }
    extra.push(c);
  }
  return { p, ch, extra };
}

function addShot(pid, cid, { sceneKey, visual, no, chapterUid }) {
  gno += 1;
  const id = 'ss-' + pid + '-' + cid + '-' + no;
  db.prepare('INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, pid, cid, sceneKey, chapterUid, no, gno, visual, 3, 'manual', 1, 1);
  return id;
}

function addCandidate(pid, segId, tag) {
  const id = 'v-' + pid + '-' + tag + '-' + Math.random().toString(16).slice(2, 8);
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,input_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/c-' + tag + '.mp4', 7, 1, 'hash-' + tag, 1, 1);
  return id;
}

// ── PGR1-01 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '丙', no: 3, chapterUid: uidOf(p.id, 'S02') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '丁', no: 4, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segs = segsOfCh(p.id, ch.title);
  const uq = uniqueIdx(p.id, ch.title);
  const ok = uq.ok && segs.map((s) => s.visual).join() === '甲,乙,丙,丁' && segs.map((s) => Number(s.idx)).join() === '1,2,3,4';
  record('PGR1-01', '正常多场次：段序连续且等于叙事顺序', ok, `idx=${uq.idxs.join('/')} segs=${segs.map((s) => s.visual).join('/')}`);
} catch (e) { record('PGR1-01', '正常多场次', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-02 清空首场次 ────────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const a1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  const a2 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章乙', no: 2, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '二章甲', no: 3, chapterUid: uidOf(p.id, 'S02') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '二章乙', no: 4, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const ids = [shotRow(p.id, ch.id, 1).segment_id, shotRow(p.id, ch.id, 2).segment_id];
  delShot(a1); delShot(a2);
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq = uniqueIdx(p.id, ch.title);
  const segs = segsOfCh(p.id, ch.title);
  const ok = uq.ok && segs.length === 4 && r.leftovers === 2 && r.leftover_reindexed.length === 2
    && segs.slice(0, 2).map((s) => s.scene_name).join() === 'S02,S02'
    && ids.every((id) => segs.some((s) => s.id === id));
  record('PGR1-02', '清空首场次：遗留段保留并排末尾，章内 idx 唯一', ok,
    `idx=${uq.idxs.join('/')} leftovers=${r.leftovers} reindexed=${r.leftover_reindexed.length}`);
} catch (e) { record('PGR1-02', '清空首场次', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-03 清空中间场次 ──────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02', 'S03'] });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  const b1 = addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  const b2 = addShot(p.id, ch.id, { sceneKey: 'S02', visual: '丙', no: 3, chapterUid: uidOf(p.id, 'S02') });
  addShot(p.id, ch.id, { sceneKey: 'S03', visual: '丁', no: 4, chapterUid: uidOf(p.id, 'S03') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  delShot(b1); delShot(b2);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq = uniqueIdx(p.id, ch.title);
  const segs = segsOfCh(p.id, ch.title);
  const ok = uq.ok && segs.map((s) => s.visual).join() === '甲,丁,乙,丙';
  record('PGR1-03', '清空中间场次：S03 不与 S02 旧段撞号', ok, `idx=${uq.idxs.join('/')} segs=${segs.map((s) => s.visual).join('/')}`);
} catch (e) { record('PGR1-03', '清空中间场次', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-04 有候选的遗留段 ────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const c1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '旧甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '新乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segOld = shotRow(p.id, ch.id, 1).segment_id;
  const candId = addCandidate(p.id, segOld, 'keep');
  const before = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId) };
  delShot(c1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq = uniqueIdx(p.id, ch.title);
  const old = segById(segOld);
  const after = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId) };
  const ok = uq.ok && old && Number(old.idx) === 2 && old.visual === '旧甲'
    && JSON.stringify(after) === JSON.stringify(before) && segsOfCh(p.id, ch.title).length === 2;
  record('PGR1-04', '有候选的遗留段：候选逐列不变、段 id 不变、只调 idx', ok,
    `idx=${uq.idxs.join('/')} oldIdx=${old && old.idx} candSame=${JSON.stringify(after) === JSON.stringify(before)}`);
} catch (e) { record('PGR1-04', '有候选的遗留段', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-05 无候选的遗留段 ────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const d1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segD = shotRow(p.id, ch.id, 1).segment_id;
  delShot(d1);
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq = uniqueIdx(p.id, ch.title);
  const ok = uq.ok && segsOfCh(p.id, ch.title).length === 2 && r.deleted.length === 0
    && uq.idxs.join() === '1,2';
  record('PGR1-05', '无候选的遗留段：保留（既有边界）但让出独占 idx', ok, `idx=${uq.idxs.join('/')} deleted=${r.deleted.length}`);
} catch (e) { record('PGR1-05', '无候选的遗留段', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-06 场次恢复 ─────────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const e1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '旧甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segOld = shotRow(p.id, ch.id, 1).segment_id;
  const candId = addCandidate(p.id, segOld, 'restore');
  delShot(e1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '恢复甲', no: 3, chapterUid: uidOf(p.id, 'S01') });
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq = uniqueIdx(p.id, ch.title);
  const owner = shotRow(p.id, ch.id, 3);
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId);
  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const ok = uq.ok && owner.segment_id !== segOld && segById(segOld).visual === '旧甲'
    && cand.shot_id === segOld && Number(cand.selected) === 1 && r.conflicts.length >= 1
    && r2.created === 0 && r2.updated === 0 && r2.leftover_reindexed.length === 0;
  record('PGR1-06', '场次恢复：不复用有候选的历史身份、旧段不被覆盖、再投幂等', ok,
    `idx=${uq.idxs.join('/')} newSeg!=old=${owner.segment_id !== segOld} conflicts=${r.conflicts.length} r2.updated=${r2.updated}`);
} catch (e) { record('PGR1-06', '场次恢复', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-07 重复投影 ─────────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const f1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  addCandidate(p.id, shotRow(p.id, ch.id, 1).segment_id, 'f');
  delShot(f1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const before = segsOfCh(p.id, ch.title).map((s) => ({ ...s }));
  const logsBefore = listChanges(p.id, { limit: 500 }).length;
  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const after = segsOfCh(p.id, ch.title).map((s) => ({ ...s }));
  const ok = r2.created === 0 && r2.updated === 0 && r2.leftover_reindexed.length === 0
    && JSON.stringify(after) === JSON.stringify(before)
    && listChanges(p.id, { limit: 500 }).length === logsBefore;
  record('PGR1-07', '重复投影：idx 不漂移、无无意义审计', ok,
    `updated=${r2.updated} reindexed=${r2.leftover_reindexed.length} logsSame=${listChanges(p.id, { limit: 500 }).length === logsBefore}`);
} catch (e) { record('PGR1-07', '重复投影', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-08 多章节隔离 ───────────────────────────────────────────────────
try {
  const { p, ch, extra } = mk({ scenes: ['S01', 'S02'], chapters: 2 });
  const ch2 = extra[0];
  const g1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '一章乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  db.prepare('INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss-g2-1-' + p.id, p.id, ch2.id, 'S01', uidOf(p.id, 'S01'), 1, ++gno, '二章甲', 3, 'manual', 1, 1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  projectChapterUnits({ projectId: p.id, chapterId: ch2.id });
  const ch2Before = segsOfCh(p.id, ch2.title).map((s) => ({ ...s }));
  delShot(g1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const uq1 = uniqueIdx(p.id, ch.title);
  const uq2 = uniqueIdx(p.id, ch2.title);
  const ok = uq1.ok && uq2.ok && uq2.idxs.join() === '1'
    && JSON.stringify(segsOfCh(p.id, ch2.title).map((s) => ({ ...s }))) === JSON.stringify(ch2Before);
  record('PGR1-08', '多章节隔离：另一章段序与内容一字不动', ok, `ch1=${uq1.idxs.join('/')} ch2=${uq2.idxs.join('/')}`);
} catch (e) { record('PGR1-08', '多章节隔离', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-09 候选保护回归 ─────────────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01'] });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const seg = segsOfCh(p.id, ch.title)[0];
  addCandidate(p.id, seg.id, 'guard');
  const row = shotRow(p.id, ch.id, 1);
  let err = null;
  try {
    core.updateStoryShot(row.id, { visual_content: '改后' });
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  } catch (e) { err = e; }
  const ok = err && err.code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT' && segById(seg.id).visual === '甲';
  record('PGR1-09', '候选保护回归：有候选段内容变化 ⇒ CONFLICT，段不改写', ok, `code=${err && err.code}`);
} catch (e) { record('PGR1-09', '候选保护回归', false, `${e.code || ''} ${e.message}`); }

// ── PGR1-10 投影中途失败整章回滚 ─────────────────────────────────────────
try {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1, chapterUid: uidOf(p.id, 'S01') });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2, chapterUid: uidOf(p.id, 'S02') });
  const before = { segs: segsOfCh(p.id, ch.title).length, logs: listChanges(p.id, { limit: 500 }).length };
  const orig = db.prepare.bind(db);
  let n = 0;
  db.prepare = (sql) => {
    if (/INSERT INTO shots/i.test(sql)) { n += 1; if (n === 2) throw new Error('injected failure on 2nd insert'); }
    return orig(sql);
  };
  let err = null;
  try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } catch (e) { err = e; } finally { db.prepare = orig; }
  const after = { segs: segsOfCh(p.id, ch.title).length, logs: listChanges(p.id, { limit: 500 }).length };
  const ok = err && /injected failure/.test(err.message) && n === 2
    && after.segs === before.segs && after.logs === before.logs
    && db.prepare('SELECT segment_id FROM story_shots WHERE project_id = ? AND segment_id <> ?').all(p.id, '').length === 0;
  record('PGR1-10', '投影中途失败 ⇒ 整章回滚（段与审计均无部分写入）', ok,
    `err=${err && err.message} inserts=${n} segs ${before.segs}->${after.segs} logs ${before.logs}->${after.logs}`);
} catch (e) { record('PGR1-10', '投影中途失败整章回滚', false, `${e.code || ''} ${e.message}`); }

const pass = results.filter((r) => r.ok).length;
log(`\nD55-R1-PG-RESULT ${pass}/${results.length} PASS`);
if (pass !== results.length) log('FAILED: ' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
process.exit(pass === results.length ? 0 : 1);
