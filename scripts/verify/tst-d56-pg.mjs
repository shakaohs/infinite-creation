#!/usr/bin/env node
// D02-56 · PostgreSQL 专项：Agent `set_storyboard` 整章写入后的章级投影生产接线
//
//   PGD56-01 单章 Agent 写入并投影：镜/绑定/段三表一致、镜→段映射正确、`shot` 审计零增量
//   PGD56-02 多章节同批：每章都投（不得只投最后一章），章节间互不污染
//   PGD56-03 A3 与投影同事务：绑定成功时段也建立；资产非法时镜/绑定/段/审计一起回滚
//   PGD56-04 第二章投影失败（有未分场镜）⇒ 第一章已写完的镜、绑定、段一并回滚
//   PGD56-05 clear 遇候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES，零写入（镜/段/候选/审计全不动）
//   PGD56-06 同项目两进程并发 Agent 写入：项目锁内镜号 1..4 不重号、段 4 条、idx 1..4 唯一
//   PGD56-07 重复请求幂等：镜/段身份与审计条数都不变
//   PGD56-08 多场次章内 idx 唯一且段序 === 镜序
//
// 安全前置：只连 infinite_creation_test（库名不符立即 exit 2）。
// 说明：本脚本走**真实 Agent 工具入口**（`runTool`），不是只调 core 函数。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_URL = pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href;
const TOOLS_URL = pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href;

const core = await import('../../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../../lib/agent/tools.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges } = core;

const db = getDb();
let seq = 0;

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(projectId) {
  const ctx = createToolRuntime({ projectId });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}

const planOf = (chapter, maxIdx = 1) => ({
  chapter, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-' + maxIdx, beatFunction: '钩子' }],
});
const CAM = ['中景，正面平视', '近景，侧面 45°', '全景，俯拍 30°', '中近景，斜侧 60°', '特写，平视', '中景，仰拍 20°'];
const camOf = (idx) => CAM[(Number(idx) - 1) % CAM.length];

const ssRows = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const segsOf = (pid, title) => db.prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx ASC, id ASC').all(pid, title);
const shotLogs = (pid) => listChanges(pid, { entity: 'shot', limit: 200 });
const allLogs = (pid) => listChanges(pid, { limit: 500 });
const addCandidate = (pid, segId, vid) => db.prepare(
  'INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
).run(vid, pid, segId, 0, '/cand-' + vid + '.mp4', 7, 1, 1, 1);
const candId = (tag) => 'v56-' + tag + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);

function mk({ scenes = ['S01'], chapters = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd56-pg-' + Date.now() + '-' + seq });
  setStructuredSpec(p.id, true);
  const list = [Chapters.list(p.id)[0]];
  for (let i = 1; i < chapters; i += 1) list.push(Chapters.create(p.id, { title: '第' + (i + 1) + '章' }));
  for (const ch of list) {
    for (const key of scenes) {
      const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-' + ch.id.slice(0, 6) + '-' + seq });
      upsertSceneStates(p.id, ch, [{ scene_key: key, scene_id: a.id }]);
    }
  }
  const hero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  const prop = Assets.create(p.id, { category: 'prop', name: '道具-' + seq });
  return { p, chapters: list, hero, prop };
}

// ── 01 单章写入并投影 ───────────────────────────────────────────────────
try {
  const { p, chapters: [ch], hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 2));
  const out = await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [
      { idx: 1, scene_name: 'S01', visual: '镜一', camera: camOf(1), duration: 4, characters: [hero.name] },
      { idx: 2, scene_name: 'S01', visual: '镜二', camera: camOf(2), duration: 4, characters: [hero.name] },
    ],
  });
  const rows = ssRows(p.id);
  const segs = segsOf(p.id, ch.title);
  const ok = /章级投影已在同一事务内完成/.test(out)
    && rows.length === 2 && segs.length === 2
    && rows.every((r) => segs.some((s) => s.id === r.segment_id))
    && segs.map((s) => Number(s.idx)).join() === '1,2'
    && segs.map((s) => s.visual).join() === '镜一,镜二'
    && shotLogs(p.id).length === 0;
  record('PGD56-01', '单章 Agent 写入并投影：三表一致、映射正确、shot 审计 0', ok,
    `shots=${rows.length} segs=${segs.length} idx=${segs.map((s) => s.idx).join(',')} shotLogs=${shotLogs(p.id).length}`);
} catch (e) {
  record('PGD56-01', '单章 Agent 写入并投影', false, `${e.code || ''} ${e.message}`);
}

// ── 02 多章节同批 ───────────────────────────────────────────────────────
try {
  const { p, chapters, hero } = mk({ chapters: 2 });
  const ctx = ctxOf(p.id);
  for (const c of chapters) await runTool(ctx, 'set_storyboard_plan', planOf(c.title, 1));
  await runTool(ctx, 'set_storyboard', {
    shots: [
      { idx: 1, chapter: chapters[0].title, scene_name: 'S01', visual: '一章镜', camera: camOf(1), duration: 4, characters: [hero.name] },
      { idx: 1, chapter: chapters[1].title, scene_name: 'S01', visual: '二章镜', camera: camOf(2), duration: 4, characters: [hero.name] },
    ],
  });
  const a = segsOf(p.id, chapters[0].title);
  const b = segsOf(p.id, chapters[1].title);
  const ok = a.length === 1 && b.length === 1 && a[0].visual === '一章镜' && b[0].visual === '二章镜'
    && a[0].id !== b[0].id && Number(a[0].idx) === 1 && Number(b[0].idx) === 1;
  record('PGD56-02', '两章同批：两章都投影，章节间不串', ok,
    `ch1=${a.length}(${a[0] && a[0].visual}) ch2=${b.length}(${b[0] && b[0].visual})`);
} catch (e) {
  record('PGD56-02', '两章同批：两章都投影', false, `${e.code || ''} ${e.message}`);
}

// ── 03 A3 与投影同事务（成功 + 失败回滚）────────────────────────────────
try {
  const { p, chapters: [ch], hero, prop } = mk();
  const ctx = ctxOf(p.id);
  // 锁档必须覆盖到第 2 镜：否则坏资产那一批会先被「节拍未覆盖」拦下，
  // 测到的就不是资产解析失败（这一条要证明的正是"资产非法 ⇒ 整批回滚"）。
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 2));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [{ idx: 1, scene_name: 'S01', visual: '带资产', camera: camOf(1), duration: 4, characters: [hero.name], props: [prop.name] }],
  });
  const sid = ssRows(p.id)[0].id;
  const binds = db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ? ORDER BY role').all(sid);
  const okBind = binds.some((b) => b.role === 'character' && b.asset_id === hero.id)
    && binds.some((b) => b.role === 'prop' && b.asset_id === prop.id);

  // 非法资产：镜/绑定/段/审计必须一起回滚
  const ssBefore = ssRows(p.id).length;
  const segBefore = segsOf(p.id, ch.title).length;
  const logsBefore = allLogs(p.id).length;
  let err = null;
  try {
    await runTool(ctx, 'set_storyboard', {
      chapter: ch.title,
      shots: [{ idx: 2, scene_name: 'S01', visual: '坏资产', camera: camOf(2), duration: 4, characters: ['不存在的角色'], props: [prop.name] }],
    });
  } catch (e) { err = e; }
  const okRollback = !!err && err.code === 'ASSET_NOT_FOUND' && ssRows(p.id).length === ssBefore
    && segsOf(p.id, ch.title).length === segBefore && allLogs(p.id).length === logsBefore;
  record('PGD56-03', 'A3 与投影同事务：绑定成功时建段；资产非法时镜/绑定/段/审计一起回滚', okBind && okRollback,
    `bind=${binds.map((b) => b.role).join('/')} err=${err && (err.code || err.message).slice(0, 40)} ss=${ssRows(p.id).length}/${ssBefore} seg=${segsOf(p.id, ch.title).length}/${segBefore}`);
} catch (e) {
  record('PGD56-03', 'A3 与投影同事务', false, `${e.code || ''} ${e.message}`);
}

// ── 04 第二章失败 ⇒ 整批回滚 ────────────────────────────────────────────
try {
  const { p, chapters, hero } = mk({ chapters: 2 });
  const [ch1, ch2] = chapters;
  db.prepare('INSERT INTO story_shots (id, project_id, chapter_id, scene_key, scene_uid, shot_no,'
    + ' global_no, visual_content, story_duration, spec_source, segment_id, created_at, updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss56-unscoped-' + Date.now(), p.id, ch2.id, 'S01', '', 1, 1, '历史未分场镜', 3, 'manual', '', 1, 1);
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch1.title, 1));
  await runTool(ctx, 'set_storyboard_plan', planOf(ch2.title, 2));
  const before = { ss: ssRows(p.id).length, logs: allLogs(p.id).length };
  let err = null;
  try {
    await runTool(ctx, 'set_storyboard', {
      shots: [
        { idx: 1, chapter: ch1.title, scene_name: 'S01', visual: '一章镜', camera: camOf(1), duration: 4, characters: [hero.name] },
        { idx: 2, chapter: ch2.title, scene_name: 'S01', visual: '二章镜', camera: camOf(2), duration: 4, characters: [hero.name] },
      ],
    });
  } catch (e) { err = e; }
  const ok = !!err && String(err.code || '') === 'CHAPTER_HAS_UNSCOPED_SHOTS'
    && ssRows(p.id).length === before.ss
    && segsOf(p.id, ch1.title).length === 0
    && allLogs(p.id).length === before.logs;
  record('PGD56-04', '第二章投影失败（未分场镜）⇒ 第一章镜/绑定/段/审计一并回滚', ok,
    `err=${err && err.code} ss=${ssRows(p.id).length}/${before.ss} ch1seg=${segsOf(p.id, ch1.title).length} logs=${allLogs(p.id).length}/${before.logs}`);
} catch (e) {
  record('PGD56-04', '第二章失败整批回滚', false, `${e.code || ''} ${e.message}`);
}

// ── 05 clear 遇候选 ⇒ 拒绝且零写入 ─────────────────────────────────────
try {
  const { p, chapters: [ch], hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 1));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [{ idx: 1, scene_name: 'S01', visual: '旧镜', camera: camOf(1), duration: 4, characters: [hero.name] }],
  });
  const seg = segsOf(p.id, ch.title)[0];
  const vid = candId('clear');
  addCandidate(p.id, seg.id, vid);
  const before = {
    ss: ssRows(p.id).map((r) => ({ ...r })),
    seg: segsOf(p.id, ch.title).map((r) => ({ ...r })),
    cand: { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) },
    logs: allLogs(p.id).length,
  };
  let err = null;
  try {
    await runTool(ctx, 'set_storyboard', { chapter: ch.title, clear: true, shots: [{ idx: 1, scene_name: 'S01', visual: '重写', camera: camOf(1), duration: 4, characters: [hero.name] }] });
  } catch (e) { err = e; }
  const after = {
    ss: ssRows(p.id).map((r) => ({ ...r })),
    seg: segsOf(p.id, ch.title).map((r) => ({ ...r })),
    cand: { ...db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(vid) },
    logs: allLogs(p.id).length,
  };
  const ok = !!err && err.code === 'CHAPTER_HAS_RENDER_CANDIDATES'
    && JSON.stringify(after.ss) === JSON.stringify(before.ss)
    && JSON.stringify(after.seg) === JSON.stringify(before.seg)
    && JSON.stringify(after.cand) === JSON.stringify(before.cand)
    && after.logs === before.logs;
  record('PGD56-05', 'clear 遇候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES 且零写入', ok,
    `err=${err && err.code} ss=${after.ss.length} seg=${after.seg.length} logs=${after.logs}/${before.logs}`);
} catch (e) {
  record('PGD56-05', 'clear 遇候选拒绝', false, `${e.code || ''} ${e.message}`);
}

// ── 06 同项目两进程并发 Agent 写入 ──────────────────────────────────────
try {
  const { p, chapters: [ch], hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 4));

  const childFile = path.join(TMP, 'd56-agent-child.mjs');
  fs.writeFileSync(childFile, `
const core = await import(${JSON.stringify(CORE_URL)});
const { createToolRuntime, runTool } = await import(${JSON.stringify(TOOLS_URL)});
const REFS = ${JSON.stringify(H3_REFS)};
const pid = process.env.IC_PID;
const chapter = process.env.IC_CH;
const tag = process.env.IC_TAG;
const heroName = process.env.IC_HERO;
const CAM = ${JSON.stringify(CAM)};
const ctx = createToolRuntime({ projectId: pid });
for (const r of REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
let out = { ok: false };
try {
  // 两条都不给 idx ⇒ 镜号必须由项目锁内的 MAX+1 决定（并发下不允许重号）
  const r = await runTool(ctx, 'set_storyboard', { chapter, shots: [
    { scene_name: 'S01', visual: tag + '-A', camera: CAM[0] + '·' + tag, duration: 4, characters: [heroName] },
    { scene_name: 'S01', visual: tag + '-B', camera: CAM[1] + '·' + tag, duration: 4, characters: [heroName] },
  ] });
  out = { ok: true, out: String(r).slice(0, 120) };
} catch (e) {
  out = { ok: false, code: e && e.code, message: String(e && e.message).slice(0, 200) };
}
process.stdout.write('__CHILD__ ' + JSON.stringify(out) + '\\n');
`);
  const runChild = (tag) => new Promise((resolve) => {
    const child = spawn(process.execPath, [childFile], {
      cwd: ROOT,
      env: { ...process.env, IC_PID: p.id, IC_CH: ch.title, IC_TAG: tag, IC_HERO: hero.name },
      encoding: 'utf8',
    });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', () => {});
    child.on('close', () => {
      const line = stdout.split('\n').reverse().find((l) => l.startsWith('__CHILD__ '));
      resolve(line ? JSON.parse(line.slice('__CHILD__ '.length)) : { ok: false, message: 'child 无输出' });
    });
  });
  const [r1, r2] = await Promise.all([runChild('A'), runChild('B')]);
  const rows = ssRows(p.id);
  const segs = segsOf(p.id, ch.title);
  const nos = rows.map((r) => Number(r.shot_no));
  const idxs = segs.map((s) => Number(s.idx));
  const ok = r1.ok && r2.ok && rows.length === 4
    && new Set(nos).size === 4 && Math.min(...nos) === 1 && Math.max(...nos) === 4
    && segs.length === 4 && new Set(idxs).size === 4
    && rows.every((r) => segs.some((s) => s.id === r.segment_id));
  record('PGD56-06', '同项目两进程并发 Agent 写入：镜号 1..4 不重号、段 4 条、idx 唯一', ok,
    `childA=${r1.ok} childB=${r2.ok} shot_no=${nos.sort((a, b) => a - b).join(',')} idx=${idxs.sort((a, b) => a - b).join(',')}`
    + (r1.ok && r2.ok ? '' : ` msg=${(r1.message || '')}/${(r2.message || '')}`));
} catch (e) {
  record('PGD56-06', '两进程并发 Agent 写入', false, `${e.code || ''} ${e.message}`);
}

// ── 07 重复请求幂等 ────────────────────────────────────────────────────
try {
  const { p, chapters: [ch], hero } = mk();
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 2));
  const payload = {
    chapter: ch.title,
    shots: [
      { idx: 1, scene_name: 'S01', visual: '一', camera: camOf(1), duration: 4, characters: [hero.name] },
      { idx: 2, scene_name: 'S01', visual: '二', camera: camOf(2), duration: 4, characters: [hero.name] },
    ],
  };
  await runTool(ctx, 'set_storyboard', payload);
  const ssIds = ssRows(p.id).map((r) => r.id);
  const segIds = segsOf(p.id, ch.title).map((r) => r.id);
  const logsBefore = allLogs(p.id).length;
  const out = await runTool(ctx, 'set_storyboard', payload);
  const ok = /未变化段 2/.test(out)
    && JSON.stringify(ssRows(p.id).map((r) => r.id)) === JSON.stringify(ssIds)
    && JSON.stringify(segsOf(p.id, ch.title).map((r) => r.id)) === JSON.stringify(segIds)
    && allLogs(p.id).length === logsBefore;
  record('PGD56-07', '重复请求幂等：镜/段身份与审计条数不变', ok,
    `out=${/未变化段 2/.test(out)} logs=${allLogs(p.id).length}/${logsBefore}`);
} catch (e) {
  record('PGD56-07', '重复请求幂等', false, `${e.code || ''} ${e.message}`);
}

// ── 08 多场次章内 idx 唯一、段序 === 镜序 ──────────────────────────────
try {
  const { p, chapters: [ch], hero } = mk({ scenes: ['S01', 'S02'] });
  const ctx = ctxOf(p.id);
  await runTool(ctx, 'set_storyboard_plan', planOf(ch.title, 3));
  await runTool(ctx, 'set_storyboard', {
    chapter: ch.title,
    shots: [
      { idx: 1, scene_name: 'S01', visual: '一', camera: camOf(1), duration: 4, characters: [hero.name] },
      { idx: 2, scene_name: 'S01', visual: '二', camera: camOf(2), duration: 4, characters: [hero.name] },
      { idx: 3, scene_name: 'S02', visual: '三', camera: camOf(3), duration: 4, characters: [hero.name] },
    ],
  });
  const segs = segsOf(p.id, ch.title);
  const idxs = segs.map((s) => Number(s.idx));
  const ok = segs.length === 3 && new Set(idxs).size === 3
    && segs.map((s) => s.visual).join() === '一,二,三'
    && JSON.stringify(ssRows(p.id).map((r) => r.segment_id)) === JSON.stringify(segs.map((s) => s.id));
  record('PGD56-08', '多场次章内 idx 唯一且段序 === 镜序', ok,
    `idx=${idxs.join(',')} visual=${segs.map((s) => s.visual).join(',')}`);
} catch (e) {
  record('PGD56-08', '多场次章内 idx 唯一', false, `${e.code || ''} ${e.message}`);
}

const pass = results.filter((r) => r.ok).length;
log('');
log(`D56-PG-RESULT ${JSON.stringify({ total: results.length, pass, fail: results.length - pass, ok: pass === results.length })}`);
process.exit(pass === results.length ? 0 : 1);
