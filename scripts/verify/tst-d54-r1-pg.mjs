#!/usr/bin/env node
// D54-R1 · PostgreSQL 专项：导入顺序 / 并发追加 / 活任务保护
//
//   PGR1-01 非单调镜号（原最大 2，导入 5、4）⇒ 1,2,5,6 且投影段序 = 表格行序
//   PGR1-02 同项目并发追加（两个独立进程各追加 2 镜）⇒ 镜号 1..4 无重复无错序、段序唯一
//   PGR1-03 活任务期间结构化追加（真实路由 handler）⇒ 409 CHAPTER_HAS_ACTIVE_JOB，零写入
//   PGR1-04 活任务期间 dry-run ⇒ 200 且零写入
//   PGR1-05 模式查询接口（GET）：结构化=追加+不合并，legacy=替换+合并
//
// 安全前置：只连 infinite_creation_test。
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
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d54r1-pg-'));
process.env.IC_DATA_DIR = TMP;

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Jobs, setStructuredSpec, upsertSceneStates, listChanges } = core;

const db = getDb();
let seq = 0;
const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');
const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);

function mk() {
  seq += 1;
  const p = Projects.create({ name: 'd54r1-pg-' + Date.now() + '-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  return { p, ch };
}

// ── PGR1-01 ────────────────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  core.importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | S01 | 垫一 |  | 3 |  |',
    '| 2 | S01 | 垫二 |  | 3 |  |',
  ]), { replace: false });
  const r = core.importStoryboardStructured(p.id, ch.title, TABLE([
    '| 5 | S01 | 甲 |  | 3 |  |',
    '| 4 | S01 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const rows = rowsOf(p.id);
  const segs = segsOf(p.id);
  const ok = rows.map((x) => x.shot_no).join() === '1,2,5,6'
    && segs.map((s) => s.visual).join() === '垫一,垫二,甲,乙'
    && segs.map((s) => s.idx).join() === segs.map((_, i) => i + 1).join()
    && r.renumbered.length === 1 && r.renumbered[0].to === 6;
  record('PGR1-01', '非单调镜号（5、4）⇒ 1,2,5,6 且段序 = 表格行序', ok,
    `shot_no=${rows.map((x) => x.shot_no).join('/')} segs=${segs.map((s) => s.visual).join('/')} renum=${JSON.stringify(r.renumbered)}`);
} catch (e) {
  record('PGR1-01', '非单调镜号（5、4）⇒ 1,2,5,6 且段序 = 表格行序', false, `${e.code || ''} ${e.message}`);
}

// ── PGR1-02 并发追加 ───────────────────────────────────────────────────────
try {
  const { p, ch } = mk();
  const childFile = path.join(TMP, 'd54r1-append.mjs');
  fs.writeFileSync(childFile, `
const core = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href)});
const pid = process.env.IC_APPEND_PID;
const ch = process.env.IC_APPEND_CH;
const tag = process.env.IC_APPEND_TAG;
const table = ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|',
  '| 1 | S01 | ' + tag + '-1 |  | 3 |  |',
  '| 2 | S01 | ' + tag + '-2 |  | 3 |  |',
].join('\\n');
try {
  core.importStoryboardStructured(pid, ch, table, { replace: false });
  process.stdout.write('OK\\n');
} catch (e) {
  process.stdout.write('ERR ' + (e.code || '') + ' ' + e.message + '\\n');
  process.exitCode = 1;
}
`, 'utf8');
  const runChild = (tag) => new Promise((res) => {
    const c = spawn(process.execPath, [childFile], {
      cwd: ROOT, env: { ...process.env, IC_APPEND_PID: p.id, IC_APPEND_CH: ch.title, IC_APPEND_TAG: tag },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.on('exit', (code) => res({ code, out: out.trim() }));
  });
  const [a, b] = await Promise.all([runChild('A'), runChild('B')]);
  const rows = rowsOf(p.id);
  const segs = segsOf(p.id);
  const nos = rows.map((x) => x.shot_no);
  const unique = new Set(nos).size === nos.length;
  const sorted = nos.every((n, i) => i === 0 || n > nos[i - 1]);
  const segIdx = segs.map((s) => s.idx);
  const ok = a.code === 0 && b.code === 0 && rows.length === 4 && unique && sorted
    && JSON.stringify(segIdx) === JSON.stringify([1, 2, 3, 4]);
  record('PGR1-02', '同项目并发追加（两进程）⇒ 镜号 1..4 无重复无错序', ok,
    `A=${a.code} B=${b.code} shot_no=${nos.join('/')} segIdx=${segIdx.join('/')}`);
} catch (e) {
  record('PGR1-02', '同项目并发追加（两进程）⇒ 镜号 1..4 无重复无错序', false, `${e.code || ''} ${e.message}`);
}

// ── PGR1-03 / 04 活任务保护（真实路由）────────────────────────────────────
function callMode(params) {
  const job = {
    routePath: pathToFileURL(path.join(ROOT, 'app/api/projects/[id]/chapters/[cid]/storyboard/import/route.js')).href,
    method: 'GET',
    url: `http://localhost/api/projects/${params.id}/chapters/${params.cid}/storyboard/import`,
    params,
  };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/helpers/route-runner.mjs')], {
    cwd: ROOT, env: { ...process.env, IC_ROUTE_JOB: JSON.stringify(job) }, encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  return line ? JSON.parse(line.slice('__ROUTE_RESULT__ '.length)) : { status: 0 };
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
  return line ? JSON.parse(line.slice('__ROUTE_RESULT__ '.length)) : { status: 0 };
}

try {
  const { p, ch } = mk();
  Jobs.create({ projectId: p.id, type: 'create', checkpoint: { chapter: ch.title } });
  const before = listChanges(p.id, { limit: 200 }).length;
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | S01 | 甲 |  | 3 |  |']), replace: false });
  const after = listChanges(p.id, { limit: 200 }).length;
  const ok = r.status === 409 && r.body?.code === 'CHAPTER_HAS_ACTIVE_JOB'
    && rowsOf(p.id).length === 0 && segsOf(p.id).length === 0 && after === before;
  record('PGR1-03', '活任务期间结构化追加 ⇒ 409 且零写入（无镜/无段/无审计）', ok,
    `status=${r.status} code=${r.body && r.body.code} rows=${rowsOf(p.id).length} logs ${before}->${after}`);
} catch (e) {
  record('PGR1-03', '活任务期间结构化追加 ⇒ 409 且零写入（无镜/无段/无审计）', false, `${e.code || ''} ${e.message}`);
}

try {
  const { p, ch } = mk();
  Jobs.create({ projectId: p.id, type: 'create', checkpoint: { chapter: ch.title } });
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | S01 | 甲 |  | 3 |  |']), replace: false, dryRun: true });
  const ok = r.status === 200 && r.body?.dryRun === true && rowsOf(p.id).length === 0;
  record('PGR1-04', '活任务期间 dry-run ⇒ 200 且零写入', ok,
    `status=${r.status} dryRun=${r.body && r.body.dryRun} rows=${rowsOf(p.id).length}`);
} catch (e) {
  record('PGR1-04', '活任务期间 dry-run ⇒ 200 且零写入', false, `${e.code || ''} ${e.message}`);
}

try {
  const on = mk();
  const m1 = callMode({ id: on.p.id, cid: on.ch.id });
  setStructuredSpec(on.p.id, false);
  const m2 = callMode({ id: on.p.id, cid: on.ch.id });
  const ok = m1.status === 200 && m1.body?.structured === true
    && m1.body.defaults.replace === false && m1.body.defaults.mergeSegments === false
    && m2.status === 200 && m2.body?.structured === false
    && m2.body.defaults.replace === true && m2.body.defaults.mergeSegments === true;
  record('PGR1-05', '模式查询（GET）：结构化=追加+不合并，legacy=替换+合并', ok,
    `on=${JSON.stringify(m1.body && m1.body.defaults)} off=${JSON.stringify(m2.body && m2.body.defaults)}`);
} catch (e) {
  record('PGR1-05', '模式查询（GET）：结构化=追加+不合并，legacy=替换+合并', false, `${e.code || ''} ${e.message}`);
}

const pass = results.filter((r) => r.ok).length;
log(`\nD54-R1-PG-RESULT ${pass}/${results.length} PASS`);
if (pass !== results.length) log('FAILED: ' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
process.exit(pass === results.length ? 0 : 1);
