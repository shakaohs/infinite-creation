#!/usr/bin/env node
// D02-56-R1 · PostgreSQL 专项：章节改名后的 clear 候选保护（边界收口）
//
//   PGR1-01 改名后 clear 遇候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES，镜/段/候选/资产/审计全不变
//   PGR1-02 改名后**无**候选 ⇒ clear 正常执行且投影建段
//   PGR1-03 两章对照：一章有候选不误判另一章，反向 clear 仍被拒
//   PGR1-04 未改名 clear 遇候选仍拒绝（D56 原有行为回归）
//   PGR1-05 0 归属遗留段（改名后标题也对不上）：clear 不删它、候选原样、投影报 blocked
//
// 安全前置：只连 infinite_creation_test（库名不符立即 exit 2）。
// 入口：真实 Agent 工具 runTool('set_storyboard')，与 D56 同一生产路径。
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
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56r1-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../../lib/agent/tools.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges } = core;
const { deleteStoryShot } = await import('../../lib/core/render/global-no.js');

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
function mk(chapters = 1) {
  seq += 1;
  const p = Projects.create({ name: 'd56r1-pg-' + Date.now() + '-' + seq });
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
const allSegs = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx ASC, id ASC').all(pid);
const ssRows = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const logs = (pid) => listChanges(pid, { limit: 500 }).length;
let candSeq = 0;
const addCandidate = (pid, segId) => {
  candSeq += 1;
  const id = 'pg56r1-' + Date.now() + '-' + candSeq;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/c-' + id + '.mp4', 7, 1, 1, 1);
  return id;
};
function snapshot(pid) {
  return {
    ss: ssRows(pid).map((r) => ({ ...r })),
    segs: allSegs(pid).map((r) => ({ ...r })),
    cands: db.prepare('SELECT * FROM shot_videos WHERE project_id = ? ORDER BY id').all(pid).map((r) => ({ ...r })),
    assets: db.prepare('SELECT * FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').all(pid).map((r) => ({ ...r })),
    logs: logs(pid),
  };
}
async function writeShots(ctx, title, shots, extra = {}) {
  await runTool(ctx, 'set_storyboard_plan', planOf(title, Math.max(...shots.map((s) => s.idx))));
  return runTool(ctx, 'set_storyboard', { chapter: title, shots, ...extra });
}

// ── 01 改名 + 候选 ⇒ 拒绝且全量不变 ────────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  Chapters.update(ch.id, { title: '改名后的第1章' });
  const staleTitles = allSegs(p.id).map((s) => s.chapter);

  const before = snapshot(p.id);
  let err = null;
  try {
    await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '重写' })], { clear: true });
  } catch (e) { err = e; }
  const after = snapshot(p.id);
  const ok = !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES'
    && err.detail.chapter_id === ch.id
    && err.detail.segments.length === 1
    && err.detail.segments[0].segment_id === segs[0].id
    && err.detail.segments[0].matched_by === 'chapter_id'
    && JSON.stringify(after) === JSON.stringify(before);
  record('PGR1-01', '改名后 clear 遇候选 ⇒ 拒绝，镜/段/候选/资产/审计全不变', ok,
    `staleTitles=${JSON.stringify(staleTitles)} err=${err && err.code} matched=${err && err.detail && err.detail.segments[0].matched_by}`
    + ` ss=${after.ss.length} segs=${after.segs.length} logs=${after.logs}/${before.logs} cand=${db.prepare('SELECT COUNT(*) n FROM shot_videos WHERE id = ?').get(vid).n}`);
} catch (e) {
  record('PGR1-01', '改名后 clear 遇候选拒绝', false, `${e.code || ''} ${e.message}`);
}

// ── 02 改名 + 无候选 ⇒ 正常 ────────────────────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  Chapters.update(ch.id, { title: '改名后的第1章' });
  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  const segs = allSegs(p.id);
  const ok = /清空本章旧镜 2 条/.test(out) && /章级投影已在同一事务内完成/.test(out)
    && ssRows(p.id).length === 1 && ssRows(p.id)[0].visual_content === '新一'
    && segs.length === 1 && segs[0].visual === '新一' && segs[0].chapter === '改名后的第1章'
    && Number(segs[0].idx) === 1 && ssRows(p.id)[0].segment_id === segs[0].id;
  record('PGR1-02', '改名后无候选 ⇒ clear 正常执行、投影建段、新段写新标题', ok,
    `segs=${segs.length} chapter=${segs[0] && segs[0].chapter} idx=${segs[0] && segs[0].idx}`);
} catch (e) {
  record('PGR1-02', '改名后无候选正常 clear', false, `${e.code || ''} ${e.message}`);
}

// ── 03 两章对照：不误判、不牵连 ────────────────────────────────────────
try {
  const { p, chapters } = mk(2);
  const [ch1, ch2] = chapters;
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch1.title, [shotOf(1)]);
  await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章镜' })]);
  const seg2 = allSegs(p.id).find((s) => s.visual === '二章镜');
  const vid = addCandidate(p.id, seg2.id);
  const candBefore = { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) };

  await writeShots(ctx, ch1.title, [shotOf(1, { visual: '一章重写' })], { clear: true });
  const ch1Ok = allSegs(p.id).filter((s) => s.chapter === ch1.title).map((s) => s.visual).join() === '一章重写';
  const ch2Intact = JSON.stringify({ ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) }) === JSON.stringify(candBefore)
    && allSegs(p.id).find((s) => s.id === seg2.id).visual === '二章镜';

  let err = null;
  try {
    await writeShots(ctx, ch2.title, [shotOf(1, { visual: '二章重写' })], { clear: true });
  } catch (e) { err = e; }
  const ok = ch1Ok && ch2Intact && !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES'
    && err.detail.chapter_id === ch2.id;
  record('PGR1-03', '两章对照：有候选的章不牵连另一章，自身 clear 仍被拒', ok,
    `ch1ok=${ch1Ok} ch2intact=${ch2Intact} err=${err && err.code}`);
} catch (e) {
  record('PGR1-03', '两章对照', false, `${e.code || ''} ${e.message}`);
}

// ── 04 未改名 + 候选 ⇒ 仍拒绝（D56 回归）──────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  await writeShots(ctx, ch.title, [shotOf(1)]);
  const seg = allSegs(p.id)[0];
  addCandidate(p.id, seg.id);
  const before = snapshot(p.id);
  let err = null;
  try { await writeShots(ctx, ch.title, [shotOf(1, { visual: '重写' })], { clear: true }); } catch (e) { err = e; }
  const ok = !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES'
    && JSON.stringify(snapshot(p.id)) === JSON.stringify(before);
  record('PGR1-04', '未改名 clear 遇候选仍拒绝（D56 原有行为回归）', ok, `err=${err && err.code}`);
} catch (e) {
  record('PGR1-04', '未改名 clear 遇候选仍拒绝', false, `${e.code || ''} ${e.message}`);
}

// ── 05 0 归属遗留段（改名后标题也对不上）──────────────────────────────
try {
  const { p, chapters: [ch] } = mk();
  const ctx = ctxOf(p.id);
  const oldTitle = ch.title;
  await writeShots(ctx, oldTitle, [shotOf(1), shotOf(2)]);
  const segs = allSegs(p.id);
  const vid = addCandidate(p.id, segs[0].id);
  deleteStoryShot(ssRows(p.id).find((r) => r.shot_no === 1).id);
  Chapters.update(ch.id, { title: '改名后的第1章' });
  const ownersBefore = db.prepare('SELECT COUNT(*) n FROM story_shots WHERE segment_id = ?').get(segs[0].id).n;

  const out = await writeShots(ctx, '改名后的第1章', [shotOf(1, { visual: '新一' })], { clear: true });
  const still = db.prepare('SELECT * FROM shots WHERE id = ?').get(segs[0].id);
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid);
  const ok = ownersBefore === 0 && !!still && still.visual === '镜1'
    && !!cand && cand.shot_id === segs[0].id && /仍挂生成候选/.test(out);
  record('PGR1-05', '0 归属遗留段（改名后）：clear 不删它、候选原样、投影报 blocked', ok,
    `owners=${ownersBefore} kept=${!!still} candHost=${cand && cand.shot_id === segs[0].id}`);
} catch (e) {
  record('PGR1-05', '0 归属遗留段边界', false, `${e.code || ''} ${e.message}`);
}

const pass = results.filter((r) => r.ok).length;
log('');
log(`D56-R1-PG-RESULT ${JSON.stringify({ total: results.length, pass, fail: results.length - pass, ok: pass === results.length })}`);
process.exit(pass === results.length ? 0 : 1);
