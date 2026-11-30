// D02-55 · 投影与删章并发对拍（SQLite）
//
// 两个真实进程、同一个库文件（WAL + busy_timeout=5000 + BEGIN IMMEDIATE）：
//   ① 投影先取得项目锁 → 删章必须等待，且删章在拿到锁后按**已提交的最新数据**级联；
//   ② 删章先取得项目锁 → 投影必须等待，并在锁内重新判断（章已不存在 ⇒ 明确失败）。
//
// 不是"跑两次看运气"：子进程先在事务里举手（打印 LOCKED）再执行目标操作并持锁 HOLD_MS，
// 父进程在收到举手后才发起另一边，因此顺序是确定的，等待时长可测量。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55-conc-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, importStoryboardStructured } = core;
const { projectChapterUnits } = await import('../lib/core/render/project-units.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const db = getDb();
const HOLD_MS = 1200;
let seq = 0;

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ?').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ?').all(pid);
const chapterOf = (cid) => db.prepare('SELECT * FROM chapters WHERE id = ?').get(cid);

function mk(n = 2) {
  seq += 1;
  const p = Projects.create({ name: 'd55-conc-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房' });
  upsertSceneStates(p.id, ch, [{ scene_key: '病房', scene_id: scene.id }]);
  const table = ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
    .concat(Array.from({ length: n }, (_, i) => `| ${i + 1} | 病房 | 镜${i + 1} |  | 3 |  |`)).join('\n');
  importStoryboardStructured(p.id, ch.title, table, { replace: false });
  return { p, ch };
}

/** 子进程：取项目锁 → 打印 LOCKED → 持锁 HOLD_MS → 执行 op → 提交 */
function holdAndRun({ pid, cid, op }) {
  const childFile = path.join(TMP, `d55-hold-${op}.mjs`);
  fs.writeFileSync(childFile, `
const core = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href)});
const { projectChapterUnits } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/core/render/project-units.js')).href)});
const pid = process.env.IC_PID;
const cid = process.env.IC_CID;
const op = ${JSON.stringify(op)};
const hold = ${HOLD_MS};
const buf = new Int32Array(new SharedArrayBuffer(4));
let out = { ok: false };
core.txProject(pid, () => {
  process.stdout.write('LOCKED\\n');
  Atomics.wait(buf, 0, 0, hold);
  try {
    if (op === 'project') {
      const r = projectChapterUnits({ projectId: pid, chapterId: cid, writer: 'projection' });
      out = { ok: true, created: r.created, units: r.units.length };
    } else {
      core.Chapters.remove(cid);
      out = { ok: true, removed: true };
    }
  } catch (e) {
    out = { ok: false, code: e.code || '', message: e.message };
    throw e;
  }
});
process.stdout.write('RESULT ' + JSON.stringify(out) + '\\n');
`, 'utf8');
  const child = spawn(process.execPath, [childFile], {
    cwd: ROOT,
    env: { ...process.env, IC_DATA_DIR: TMP, IC_PID: pid, IC_CID: cid },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  const done = new Promise((res) => child.on('exit', (code) => res({ code, out, err })));
  const locked = new Promise((res) => {
    const t = setInterval(() => { if (out.includes('LOCKED')) { clearInterval(t); res(true); } }, 20);
    setTimeout(() => { clearInterval(t); res(false); }, 15000);
  });
  return { child, locked, done };
}

test('D55-C01 投影先持锁 ⇒ 删章等待，且删章后不留任何孤儿（章/镜/段全清）', async (t) => {
  const { p, ch } = mk(2);
  const h = holdAndRun({ pid: p.id, cid: ch.id, op: 'project' });
  assert.equal(await h.locked, true, '子进程必须先举手');
  await new Promise((r) => setTimeout(r, 200));      // 确保父进程在子进程持锁期间发起

  const t0 = Date.now();
  core.Chapters.remove(ch.id);                        // 必须等待子进程提交后才能进
  const waited = Date.now() - t0;
  const done = await h.done;

  assert.equal(done.code, 0, '子进程投影应成功；stderr=' + done.err.slice(0, 300));
  t.diagnostic('hold=' + HOLD_MS + 'ms 删章实测等待=' + waited + 'ms 子进程=' + done.out.trim().replace(/\n/g, ' '));
  assert.ok(waited >= HOLD_MS - 700, '删章必须被项目锁挡住（实测等待 ' + waited + 'ms）');
  assert.equal(chapterOf(ch.id), undefined, '章已删除');
  assert.equal(rowsOf(p.id).length, 0, 'story_shots 必须级联清空');
  assert.equal(segsOf(p.id).length, 0, '生成段必须级联清空（不得留孤儿）');
});

test('D55-C02 删章先持锁 ⇒ 投影等待并在锁内重新判断（章已不存在 ⇒ 明确失败，不建段）', async (t) => {
  const { p, ch } = mk(2);
  const h = holdAndRun({ pid: p.id, cid: ch.id, op: 'delete' });
  assert.equal(await h.locked, true);
  await new Promise((r) => setTimeout(r, 200));

  const t0 = Date.now();
  let err = null;
  try {
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  } catch (e) { err = e; }
  const waited = Date.now() - t0;
  const done = await h.done;

  assert.equal(done.code, 0, '子进程删章应成功；stderr=' + done.err.slice(0, 300));
  t.diagnostic('hold=' + HOLD_MS + 'ms 投影实测等待=' + waited + 'ms err=' + (err && err.code)
    + ' 子进程=' + done.out.trim().replace(/\n/g, ' '));
  assert.ok(waited >= HOLD_MS - 700, '投影必须被项目锁挡住（实测等待 ' + waited + 'ms）');
  assert.ok(err, '章已被删 ⇒ 投影必须报错，而不是"成功建了段"');
  assert.equal(err.code, 'CHAPTER_NOT_FOUND', '必须用冻结错误码，实际=' + err.code);
  assert.equal(segsOf(p.id).length, 0, '失败不得留下任何生成段');
  assert.equal(rowsOf(p.id).length, 0);
  assert.equal(chapterOf(ch.id), undefined);
});

test('D55-C03 对拍后库内不变量：不存在"段还在但章/镜没了"的行', async () => {
  const { p, ch } = mk(3);
  const h = holdAndRun({ pid: p.id, cid: ch.id, op: 'project' });
  assert.equal(await h.locked, true);
  await new Promise((r) => setTimeout(r, 200));
  core.Chapters.remove(ch.id);
  await h.done;

  // 不变量：每个 shots 行都必须能对应到一个存在的章节（按 chapter 标题）
  const orphans = db.prepare(
    'SELECT s.id, s.chapter FROM shots s WHERE s.project_id = ? AND s.chapter NOT IN (SELECT title FROM chapters WHERE project_id = ?)',
  ).all(p.id, p.id);
  assert.deepEqual(orphans, [], '不得存在孤儿段');
  const orphanShots = db.prepare(
    'SELECT s.id FROM story_shots s WHERE s.project_id = ? AND s.chapter_id NOT IN (SELECT id FROM chapters)',
  ).all(p.id);
  assert.deepEqual(orphanShots, [], '不得存在孤儿镜');
});
