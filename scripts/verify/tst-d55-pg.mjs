#!/usr/bin/env node
// D02-55 · PostgreSQL 端到端集成专项：HTTP 全链路 / A3 增量 / 投影顺序与候选 / 投影↔删章并发对拍 / 失败回滚
//
//   PG55-01 xlsx → HTTP 导入 → story_shots + shot_assets + shots 全链路一致
//   PG55-02 CSV + 多章节：各章独立投影、互不串章
//   PG55-03 A3 按 role 增量：只提交 voice 保留 character；空数组清空；跨项目拒绝
//   PG55-04 投影顺序 = 镜序 = 表格行序（含多场次）
//   PG55-05 候选保护：有候选的段内容变化 ⇒ UNIT_SEGMENT_CANDIDATE_CONFLICT，候选零改写
//   PG55-06 并发：投影先持锁 ⇒ 删章等待（实测毫秒）
//   PG55-07 并发：删章先持锁 ⇒ 投影等待并在锁内重新判断（CHAPTER_NOT_FOUND）
//   PG55-08 导入失败整批回滚（含本轮新建资产，审计零增量）
//
// 安全前置：只连 infinite_creation_test。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, importStoryboardStructured, listChanges } = core;
const { projectChapterUnits } = await import('../../lib/core/render/project-units.js');
const { writeShotAssets } = await import('../../lib/core/render/shot-assets.js');

const db = getDb();
let seq = 0;
const HOLD_MS = 1200;

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no').all(pid);
const rowsOfCh = (pid, cid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no').all(pid, cid);
const bindsOf = (pid) => db.prepare('SELECT shot_id, role, asset_id FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY chapter, idx').all(pid);
const assetsOf = (pid) => db.prepare('SELECT * FROM assets WHERE project_id = ?').all(pid);

function mk({ chapters = 1, structured = true } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd55-pg-' + Date.now() + '-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  const hero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  const extra = [];
  for (let i = 1; i < chapters; i += 1) {
    const c = Chapters.create(p.id, { title: '第' + (i + 1) + '章' });
    upsertSceneStates(p.id, c, [{ scene_key: 'S01', scene_id: scene.id }]);
    extra.push(c);
  }
  return { p, ch, scene, hero, extra };
}

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|'].concat(rows).join('\n');

// 极简 xlsx（inlineStr）
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colName = (i) => { let n = i + 1; let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
function buildXlsx(rows, sheetName = '分镜') {
  const zip = new AdmZip();
  const sheetRows = rows.map((cells, i) => `<row r="${i + 1}">` + cells.map((v, j) => (v === '' || v == null ? '' : `<c r="${colName(j)}${i + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('') + '</row>').join('');
  zip.addFile('[Content_Types].xml', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>', 'utf8'));
  zip.addFile('xl/workbook.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`, 'utf8'));
  zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>', 'utf8'));
  zip.addFile('xl/worksheets/sheet1.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`, 'utf8'));
  return zip.toBuffer().toString('base64');
}

function callRoute(params, body) {
  const job = {
    routePath: pathToFileURL(path.join(ROOT, 'app/api/projects/[id]/chapters/[cid]/storyboard/import/route.js')).href,
    method: 'POST',
    url: `http://localhost/api/projects/${params.id}/chapters/${params.cid}/storyboard/import`,
    params, body,
  };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/helpers/route-runner.mjs')], {
    cwd: ROOT, env: { ...process.env, IC_ROUTE_JOB: JSON.stringify(job) }, encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  return line ? JSON.parse(line.slice('__ROUTE_RESULT__ '.length)) : { status: 0, body: { error: 'no result ' + String(r.stderr || '').slice(0, 200) } };
}

// ── PG55-01 xlsx 全链路 ────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const b64 = buildXlsx([
    ['镜号', '场次', '画面', '台词', '时长', '角色'],
    ['1', 'S01', '她躺着', '主角：你来了', '4', '主角-' + seq],
    ['2', 'S01', '她转头', '', '3', '主角-' + seq],
  ]);
  const r = callRoute({ id: p.id, cid: ch.id }, { file: b64, fileName: 'sb.xlsx', replace: false });
  const rows = rowsOfCh(p.id, ch.id);
  const binds = bindsOf(p.id);
  const segs = segsOf(p.id);
  const ok = r.status === 200 && r.body.structured === true && r.body.written === 2
    && rows.length === 2 && segs.length === 2
    && binds.filter((b) => b.role === 'character').length === 2
    && binds.filter((b) => b.role === 'scene').length === 2
    && rows.map((x) => x.segment_id).join() === segs.map((s) => s.id).join();
  record('PG55-01', 'xlsx → HTTP → 镜/绑定/段全链路一致', ok,
    `status=${r.status} written=${r.body && r.body.written} binds=${binds.length} segs=${segs.length}`);
} catch (e) { record('PG55-01', 'xlsx 全链路', false, `${e.code || ''} ${e.message}`); }

// ── PG55-02 CSV + 多章节 ──────────────────────────────────────────────────
try {
  const { p, ch, extra } = mk({ chapters: 2 });
  const ch2 = extra[0];
  const csv = ['镜号,场次,画面,台词,时长,角色', '1,S01,一章甲,,3,', '2,S01,一章乙,,3,'].join('\n');
  const r1 = callRoute({ id: p.id, cid: ch.id }, { table: csv, replace: false });
  const r2 = callRoute({ id: p.id, cid: ch2.id }, { table: TABLE(['| 1 | S01 | 二章甲 |  | 3 |  |']), replace: false });
  const segs = segsOf(p.id);
  const ok = r1.status === 200 && r1.body.format === 'csv' && r2.status === 200
    && rowsOfCh(p.id, ch.id).length === 2 && rowsOfCh(p.id, ch2.id).length === 1
    && segs.filter((s) => s.chapter === ch.title).length === 2
    && segs.filter((s) => s.chapter === ch2.title).length === 1;
  record('PG55-02', 'CSV + 多章节：各章独立投影、互不串章', ok,
    `ch1=${rowsOfCh(p.id, ch.id).length} ch2=${rowsOfCh(p.id, ch2.id).length} segs=${segs.length}`);
} catch (e) { record('PG55-02', 'CSV + 多章节', false, `${e.code || ''} ${e.message}`); }

// ── PG55-03 A3 按 role 增量 ───────────────────────────────────────────────
try {
  const { p, ch, hero } = mk();
  importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 甲 |  | 3 | 主角-' + seq + ' |']), { replace: false });
  const shotId = rowsOfCh(p.id, ch.id)[0].id;
  const voice = Assets.create(p.id, { category: 'voice', name: '低哑女声-' + seq });
  const prop = Assets.create(p.id, { category: 'prop', name: '呼吸机-' + seq });

  writeShotAssets({ projectId: p.id, shotId, input: { props: [{ asset_id: prop.id }] } });
  const afterProp = bindsOf(p.id).filter((b) => b.shot_id === shotId);
  const keptChar = afterProp.some((b) => b.role === 'character' && b.asset_id === hero.id);

  writeShotAssets({ projectId: p.id, shotId, input: { voices: [{ asset_id: voice.id }] } });
  const afterVoice = bindsOf(p.id).filter((b) => b.shot_id === shotId);
  const keptProp = afterVoice.some((b) => b.role === 'prop');

  writeShotAssets({ projectId: p.id, shotId, input: { voices: [] } });
  const afterClear = bindsOf(p.id).filter((b) => b.shot_id === shotId);

  // 跨项目资产：整批拒绝
  const other = mk();
  const foreign = Assets.create(other.p.id, { category: 'character', name: '别组-' + seq });
  let crossErr = null;
  try { writeShotAssets({ projectId: p.id, shotId, input: { characters: [{ asset_id: foreign.id }] } }); } catch (e) { crossErr = e; }
  const charAfterCross = bindsOf(p.id).filter((b) => b.shot_id === shotId && b.role === 'character');

  const ok = keptChar && keptProp && afterVoice.some((b) => b.role === 'voice')
    && !afterClear.some((b) => b.role === 'voice')
    && afterClear.some((b) => b.role === 'character')
    && crossErr && /ASSET|PROJECT/.test(String(crossErr.code || ''))
    && charAfterCross.every((b) => b.asset_id === hero.id);
  record('PG55-03', 'A3 按 role 增量：未提交保留 / 提交替换 / 空数组清空 / 跨项目整批拒绝', ok,
    `char=${keptChar} prop=${keptProp} clearVoice=${!afterClear.some((b) => b.role === 'voice')} cross=${crossErr && crossErr.code}`);
} catch (e) { record('PG55-03', 'A3 按 role 增量', false, `${e.code || ''} ${e.message}`); }

// ── PG55-04 投影顺序 = 镜序 = 行序（多场次）────────────────────────────────
try {
  const { p, ch, scene } = mk();
  const s2 = Assets.create(p.id, { category: 'scene', name: '走廊-' + seq });
  upsertSceneStates(p.id, ch, [{ scene_key: 'S02', scene_id: s2.id }]);
  void scene;
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | S01 | 甲 |  | 3 |  |',
    '| 2 | S01 | 乙 |  | 3 |  |',
    '| 3 | S02 | 丙 |  | 3 |  |',
    '| 4 | S02 | 丁 |  | 3 |  |',
  ]), { replace: false });
  const segs = segsOf(p.id);
  const rows = rowsOfCh(p.id, ch.id);
  const ok = segs.length === 4
    && JSON.stringify(segs.map((s) => s.visual)) === JSON.stringify(['甲', '乙', '丙', '丁'])
    && JSON.stringify(rows.map((r) => r.segment_id)) === JSON.stringify(segs.map((s) => s.id))
    && new Set(segs.map((s) => s.scene_name)).size === 2;
  record('PG55-04', '投影顺序 = 镜序 = 行序，两个场次各成段', ok,
    `segs=${segs.map((s) => s.visual).join('/')} scenes=${[...new Set(segs.map((s) => s.scene_name))].join(',')}`);
} catch (e) { record('PG55-04', '投影顺序与多场次', false, `${e.code || ''} ${e.message}`); }

// ── PG55-05 候选保护 ─────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 甲 |  | 3 |  |']), { replace: false });
  const seg = segsOf(p.id)[0];
  // 候选 id 必须每次唯一：PG 测试库是跨轮复用的，写死 id 第二轮就撞主键
  const candId = 'v-d55-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(candId, p.id, seg.id, 0, '/c.mp4', 1, 1, 1, 1);
  const row = rowsOfCh(p.id, ch.id)[0];
  let err = null;
  try {
    core.updateStoryShot(row.id, { visual_content: '改后' });
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  } catch (e) { err = e; }
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId);
  const segNow = db.prepare('SELECT * FROM shots WHERE id = ?').get(seg.id);
  const ok = err && err.code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT'
    && cand.shot_id === seg.id && Number(cand.selected) === 1 && segNow.visual === '甲';
  record('PG55-05', '候选保护：有候选的段内容变化 ⇒ CONFLICT，候选与段零改写', ok,
    `code=${err && err.code} candShot=${cand && cand.shot_id === seg.id} segVisual=${segNow && segNow.visual}`);
} catch (e) { record('PG55-05', '候选保护', false, `${e.code || ''} ${e.message}`); }

// ── 并发对拍工具 ──────────────────────────────────────────────────────────
function holdAndRun({ pid, cid, op }) {
  const childFile = path.join(TMP, `d55-pg-hold-${op}.mjs`);
  fs.writeFileSync(childFile, `
const core = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href)});
const { projectChapterUnits } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/render/project-units.js')).href)});
const pid = process.env.IC_PID; const cid = process.env.IC_CID; const op = ${JSON.stringify(op)};
const buf = new Int32Array(new SharedArrayBuffer(4));
let out = { ok: false };
core.txProject(pid, () => {
  process.stdout.write('LOCKED\\n');
  Atomics.wait(buf, 0, 0, ${HOLD_MS});
  try {
    if (op === 'project') {
      const r = projectChapterUnits({ projectId: pid, chapterId: cid, writer: 'projection' });
      out = { ok: true, units: r.units.length };
    } else { core.Chapters.remove(cid); out = { ok: true, removed: true }; }
  } catch (e) { out = { ok: false, code: e.code || '', message: e.message }; throw e; }
});
process.stdout.write('RESULT ' + JSON.stringify(out) + '\\n');
`, 'utf8');
  const child = spawn(process.execPath, [childFile], {
    cwd: ROOT, env: { ...process.env, IC_PID: pid, IC_CID: cid }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  const done = new Promise((res) => child.on('exit', (code) => res({ code, out, err })));
  const locked = new Promise((res) => {
    const t = setInterval(() => { if (out.includes('LOCKED')) { clearInterval(t); res(true); } }, 20);
    setTimeout(() => { clearInterval(t); res(false); }, 20000);
  });
  return { locked, done };
}

// ── PG55-06 投影先持锁 → 删章等待 ─────────────────────────────────────────
try {
  const { p, ch } = mk();
  importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 甲 |  | 3 |  |', '| 2 | S01 | 乙 |  | 3 |  |']), { replace: false });
  const h = holdAndRun({ pid: p.id, cid: ch.id, op: 'project' });
  const gotLock = await h.locked;
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  core.Chapters.remove(ch.id);
  const waited = Date.now() - t0;
  const done = await h.done;
  const ok = gotLock && done.code === 0 && waited >= HOLD_MS - 700
    && !db.prepare('SELECT id FROM chapters WHERE id = ?').get(ch.id)
    && rowsOf(p.id).length === 0 && segsOf(p.id).length === 0;
  record('PG55-06', '投影先持锁 ⇒ 删章等待，之后级联清空（无孤儿）', ok,
    `waited=${waited}ms child=${done.code} shots=${rowsOf(p.id).length} segs=${segsOf(p.id).length}`);
} catch (e) { record('PG55-06', '投影先持锁 → 删章等待', false, `${e.code || ''} ${e.message}`); }

// ── PG55-07 删章先持锁 → 投影等待并重新判断 ───────────────────────────────
try {
  const { p, ch } = mk();
  importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 甲 |  | 3 |  |']), { replace: false });
  const h = holdAndRun({ pid: p.id, cid: ch.id, op: 'delete' });
  const gotLock = await h.locked;
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  let err = null;
  try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } catch (e) { err = e; }
  const waited = Date.now() - t0;
  const done = await h.done;
  const ok = gotLock && done.code === 0 && waited >= HOLD_MS - 700
    && err && err.code === 'CHAPTER_NOT_FOUND' && segsOf(p.id).length === 0;
  record('PG55-07', '删章先持锁 ⇒ 投影等待并在锁内重新判断（CHAPTER_NOT_FOUND，不建段）', ok,
    `waited=${waited}ms err=${err && err.code} segs=${segsOf(p.id).length}`);
} catch (e) { record('PG55-07', '删章先持锁 → 投影等待', false, `${e.code || ''} ${e.message}`); }

// ── PG55-08 导入失败整批回滚 ──────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const before = { assets: assetsOf(p.id).length, logs: listChanges(p.id, { limit: 500 }).length };
  let err = null;
  try {
    importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | S01 | 甲 | 新角色：喂 | 3 | 新角色 |',
      '| 2 | 无此场次 | 乙 |  | 3 |  |',
    ]), { replace: false });
  } catch (e) { err = e; }
  const after = { assets: assetsOf(p.id).length, logs: listChanges(p.id, { limit: 500 }).length };
  const ok = err && err.code === 'IMPORT_SCENE_BASELINE_MISSING'
    && after.assets === before.assets && after.logs === before.logs
    && rowsOf(p.id).length === 0 && segsOf(p.id).length === 0;
  record('PG55-08', '导入失败整批回滚：新建资产与审计一并撤销', ok,
    `code=${err && err.code} assets ${before.assets}->${after.assets} logs ${before.logs}->${after.logs}`);
} catch (e) { record('PG55-08', '导入失败整批回滚', false, `${e.code || ''} ${e.message}`); }

const pass = results.filter((r) => r.ok).length;
log(`\nD55-PG-RESULT ${pass}/${results.length} PASS`);
if (pass !== results.length) log('FAILED: ' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
process.exit(pass === results.length ? 0 : 1);
