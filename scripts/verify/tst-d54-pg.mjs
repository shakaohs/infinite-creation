#!/usr/bin/env node
// D54 · PostgreSQL 专项：H-07 结构化导入接管
//
// 七项 + 一项 HTTP：
//   PG54-01 结构化导入 3 镜：story_shots + 六类 shot_assets + 章级投影
//   PG54-02 追加导入：不删既有镜、镜号顺延、投影段数正确
//   PG54-03 资产无法解析 ⇒ 整批回滚（镜/绑定/段/审计零增量）
//   PG54-04 场次基线缺失 ⇒ 整批回滚
//   PG54-05 表内重复镜号 ⇒ 拒绝且零写入
//   PG54-06 投影阶段失败 ⇒ 镜与资产一起回滚（事务边界实证）
//   PG54-07 项目锁真实互斥：另一进程持锁期间本进程 txProject 必须等待（跨进程实测）
//   PG54-08 legacy 导入回归（PG 上仍写 legacy shots）
//   PG54-09 真实 HTTP 入口（Next 路由 handler）结构化导入 200
//
// 安全前置：只连 infinite_creation_test，库名不符立即退出。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
const TMP_DATA = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d54-pg-'));
process.env.IC_DATA_DIR = TMP_DATA;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Shots, listChanges, setStructuredSpec, upsertSceneStates } = core;
const { insertStoryShot } = await import('../../lib/core/render/global-no.js');

const db = getDb();
let seq = 0;

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const bindsOf = (pid) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY role').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);
const assetsOf = (pid) => db.prepare('SELECT * FROM assets WHERE project_id = ?').all(pid);
const logsOf = (pid) => listChanges(pid, { limit: 1000 });

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');

function mk(structured = true) {
  seq += 1;
  const p = Projects.create({ name: 'd54-pg-' + Date.now() + '-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  const hero = Assets.create(p.id, { category: 'character', name: '主角-' + seq });
  upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  return { p, ch, scene, hero };
}

const snap = (pid) => ({
  shots: rowsOf(pid).map((r) => r.id).sort(),
  binds: bindsOf(pid).map((r) => `${r.role}`).sort(),
  segs: segsOf(pid).map((r) => r.id).sort(),
  assets: assetsOf(pid).length,
  logs: logsOf(pid).length,
});
const sameSnap = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── PG54-01 ────────────────────────────────────────────────────────────────
try {
  const { p, ch, scene, hero } = mk();
  const prop = Assets.create(p.id, { category: 'prop', name: '呼吸机' });
  const outfit = Assets.create(p.id, { category: 'costume', name: '病号服', parent_id: hero.id });
  const age = Assets.create(p.id, { category: 'age', name: '病中', parent_id: hero.id });
  const voice = Assets.create(p.id, { category: 'voice', name: '低哑女声' });
  const bgm = Assets.create(p.id, { category: 'music', name: '片头曲' });
  const table = ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 | 场景 | 道具 | 服装 | 年龄 | 音频 |', '|---|---|---|---|---|---|---|---|---|---|---|',
    '| 1 | S01 | 她躺着 | 主角：嗯 | 4 | 主角-' + seq + ' | 病房-' + seq + ' | 呼吸机 | 病号服 | 病中 | 低哑女声、片头曲 |',
    '| 2 | S01 | 她转头 |  | 3 | 主角-' + seq + ' | 病房-' + seq + ' |  |  |  |',
    '| 3 | S01 | 门开了 |  | 2 | 主角-' + seq + ' | 病房-' + seq + ' |  |  |  |',
  ].join('\n');
  const r = core.importStoryboardStructured(p.id, ch.title, table, { replace: false });
  const rows = rowsOf(p.id);
  const binds = bindsOf(p.id);
  const roleIds = (role) => binds.filter((x) => x.role === role).map((x) => x.asset_id);
  const segs = segsOf(p.id);
  const ok = rows.length === 3 && r.written === 3
    && rows.every((x) => x.scene_key === 'S01' && x.scene_uid && x.spec_source === 'manual')
    && roleIds('character').every((id) => id === hero.id) && roleIds('prop')[0] === prop.id
    && roleIds('costume')[0] === outfit.id && roleIds('age')[0] === age.id
    && roleIds('voice').includes(voice.id) && !roleIds('voice').includes(bgm.id)
    && roleIds('scene').every((id) => id === scene.id)
    && segs.length === 3 && rows.map((x) => x.segment_id).join() === segs.map((x) => x.id).join();
  record('PG54-01', '结构化导入 3 镜：镜号/场次身份/六类绑定/投影段一致', ok,
    `rows=${rows.length} binds=${binds.length} segs=${segs.length} voices=${roleIds('voice').length}`);
} catch (e) {
  record('PG54-01', '结构化导入 3 镜：镜号/场次身份/六类绑定/投影段一致', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-02 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  core.importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | S01 | 甲 |  | 3 |  |',
    '| 2 | S01 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const r2 = core.importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 丙 |  | 3 |  |']), { replace: false });
  const rows = rowsOf(p.id);
  const ok = rows.length === 3 && rows.map((x) => x.visual_content).join() === '甲,乙,丙'
    && rows.map((x) => x.shot_no).join() === '1,2,3'
    && r2.renumbered.length === 1 && r2.renumbered[0].to === 3
    && segsOf(p.id).length === 3;
  record('PG54-02', '追加导入：既有镜保留、镜号顺延到章末、段数=3', ok,
    `rows=${rows.length} idx=${rows.map((x) => x.shot_no).join('/')} segs=${segsOf(p.id).length}`);
} catch (e) {
  record('PG54-02', '追加导入：既有镜保留、镜号顺延到章末、段数=3', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-03 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const s0 = snap(p.id);
  let err = null;
  try {
    core.importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | S01 | 甲 |  | 3 |  |',
      '| 2 | S01 | 乙 |  | 3 | 幽灵角色 |',
    ]), { replace: false, createMissing: false });
  } catch (e) { err = e; }
  record('PG54-03', '资产无法解析 ⇒ IMPORT_ASSET_UNRESOLVED 且零变化',
    err && err.code === 'IMPORT_ASSET_UNRESOLVED' && sameSnap(snap(p.id), s0),
    `code=${err && err.code} same=${sameSnap(snap(p.id), s0)}`);
} catch (e) {
  record('PG54-03', '资产无法解析 ⇒ IMPORT_ASSET_UNRESOLVED 且零变化', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-04 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const s0 = snap(p.id);
  let err = null;
  try {
    core.importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | S01 | 甲 |  | 3 |  |',
      '| 2 | 无此场次 | 乙 |  | 3 |  |',
    ]), { replace: false });
  } catch (e) { err = e; }
  record('PG54-04', '场次基线缺失 ⇒ IMPORT_SCENE_BASELINE_MISSING 且第一行也回滚',
    err && err.code === 'IMPORT_SCENE_BASELINE_MISSING' && err.detail.row === 2 && sameSnap(snap(p.id), s0),
    `code=${err && err.code} row=${err && err.detail && err.detail.row}`);
} catch (e) {
  record('PG54-04', '场次基线缺失 ⇒ IMPORT_SCENE_BASELINE_MISSING 且第一行也回滚', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-05 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const s0 = snap(p.id);
  let err = null;
  try {
    core.importStoryboardStructured(p.id, ch.title, TABLE([
      '| 1 | S01 | 甲 |  | 3 |  |',
      '| 1 | S01 | 乙 |  | 3 |  |',
    ]), { replace: false });
  } catch (e) { err = e; }
  record('PG54-05', '表内重复镜号 ⇒ IMPORT_DUPLICATE_SHOT_NO 且零写入',
    err && err.code === 'IMPORT_DUPLICATE_SHOT_NO' && sameSnap(snap(p.id), s0),
    `code=${err && err.code}`);
} catch (e) {
  record('PG54-05', '表内重复镜号 ⇒ IMPORT_DUPLICATE_SHOT_NO 且零写入', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-06 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  // 先造「章内有未分场镜」：章级投影 fail-closed（D52-04），用来验证投影失败会连带回滚导入
  insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: '',
    shot_no: 1, global_no: 1, visual_content: '历史未分场', story_duration: 3,
  });
  const s0 = snap(p.id);
  let err = null;
  try {
    core.importStoryboardStructured(p.id, ch.title, TABLE(['| 1 | S01 | 甲 |  | 3 |  |']), { replace: false });
  } catch (e) { err = e; }
  record('PG54-06', '投影阶段失败 ⇒ 镜/绑定/段一起回滚',
    err && err.code === 'CHAPTER_HAS_UNSCOPED_SHOTS' && sameSnap(snap(p.id), s0),
    `code=${err && err.code} segs=${segsOf(p.id).length}`);
} catch (e) {
  record('PG54-06', '投影阶段失败 ⇒ 镜/绑定/段一起回滚', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-07 跨进程锁互斥 ────────────────────────────────────────────────────
try {
  const { p } = mk();
  const childFile = path.join(TMP_DATA, 'd54-lock-holder.mjs');
  fs.writeFileSync(childFile, `
const core = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href)});
const pid = process.env.IC_LOCK_PID;
const buf = new Int32Array(new SharedArrayBuffer(4));
core.txProject(pid, () => {
  process.stdout.write('LOCKED\\n');
  Atomics.wait(buf, 0, 0, 1400);
});
process.stdout.write('RELEASED\\n');
`, 'utf8');
  const child = spawn(process.execPath, [childFile], {
    cwd: ROOT, env: { ...process.env, IC_LOCK_PID: p.id }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += String(d); });
  await new Promise((res) => {
    const t = setInterval(() => { if (out.includes('LOCKED')) { clearInterval(t); res(); } }, 50);
    setTimeout(() => { clearInterval(t); res(); }, 8000);
  });
  const t0 = Date.now();
  core.txProject(p.id, () => { /* 必须等子进程提交后才能进来 */ });
  const waited = Date.now() - t0;
  await new Promise((res) => { child.on('exit', res); setTimeout(res, 6000); });
  record('PG54-07', '项目锁跨进程真实互斥：持有期间本进程 txProject 被阻塞', waited >= 500,
    `waited=${waited}ms child=${out.includes('RELEASED') ? 'released' : 'unknown'}`);
} catch (e) {
  record('PG54-07', '项目锁跨进程真实互斥：持有期间本进程 txProject 被阻塞', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-08 legacy 导入回归 ────────────────────────────────────────────────
try {
  const { p, ch } = mk(false);
  const r = await core.importStoryboard(p.id, ch.title, TABLE([
    '| 1 | S01 | 甲 |  | 3 |  |',
    '| 2 | S01 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const ok = r.written === 2 && Shots.list(p.id).length === 2 && rowsOf(p.id).length === 0 && bindsOf(p.id).length === 0;
  record('PG54-08', 'legacy 导入回归：写 shots、不碰 story_shots / shot_assets', ok,
    `written=${r.written} shots=${Shots.list(p.id).length} ss=${rowsOf(p.id).length}`);
} catch (e) {
  record('PG54-08', 'legacy 导入回归：写 shots、不碰 story_shots / shot_assets', false, `${e.code || ''} ${e.message}`);
}

// ── PG54-09 真实 HTTP 入口 ─────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const routePath = pathToFileURL(path.join(ROOT, 'app/api/projects/[id]/chapters/[cid]/storyboard/import/route.js')).href;
  const job = {
    routePath, method: 'POST', params: { id: p.id, cid: ch.id },
    url: `http://localhost/api/projects/${p.id}/chapters/${ch.id}/storyboard/import`,
    body: { table: TABLE(['| 1 | S01 | 甲 |  | 3 |  |', '| 2 | S01 | 乙 |  | 3 |  |']), replace: false },
  };
  const res = spawnSync(process.execPath, [path.join(ROOT, 'tests/helpers/route-runner.mjs')], {
    cwd: ROOT, env: { ...process.env, IC_ROUTE_JOB: JSON.stringify(job) }, encoding: 'utf8',
  });
  const line = String(res.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  const body = line ? JSON.parse(line.slice('__ROUTE_RESULT__ '.length)) : { status: 0 };
  const ok = body.status === 200 && body.body?.structured === true && body.body?.written === 2
    && rowsOf(p.id).length === 2 && segsOf(p.id).length === 2;
  record('PG54-09', '真实 HTTP 导入入口（结构化）：200 + 镜/段落库', ok,
    `status=${body.status} written=${body.body && body.body.written} segs=${segsOf(p.id).length}`);
} catch (e) {
  record('PG54-09', '真实 HTTP 导入入口（结构化）：200 + 镜/段落库', false, `${e.code || ''} ${e.message}`);
}

const pass = results.filter((r) => r.ok).length;
log(`\nD54-PG-RESULT ${pass}/${results.length} PASS`);
if (pass !== results.length) {
  log('FAILED: ' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
}
process.exit(pass === results.length ? 0 : 1);
