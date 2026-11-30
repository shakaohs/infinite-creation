// D02-54-R1 · H-07 导入顺序 / 界面参数 / 活任务保护（定向修复专项）
//
// 三块：
//   A. 镜号分配（core）：单调游标 —— 本批严格递增、与表格行序一致、不碰既有镜、调整可追溯
//   B. 活任务保护（route，真实 Next handler）：结构化追加 409、dry-run 不受阻、legacy 行为不变
//   C. 界面参数（源码静态核查）：结构化=追加+不合并；legacy 保留历史默认；切项目重置
//
// C 是**源码静态核查**，不是运行时 UI 测试（仓库没有组件渲染器）。报告里单独标注，不混为一谈。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d54r1-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const {
  getDb, Projects, Chapters, Assets, Shots, Jobs, setStructuredSpec, listChanges,
  upsertSceneStates, importStoryboardStructured,
} = core;

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'helpers', 'route-runner.mjs');
const ROUTE = 'app/api/projects/[id]/chapters/[cid]/storyboard/import/route.js';
const db = getDb();
let seq = 0;

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');
const NOIDX_TABLE = (visuals) => ['| 场次 | 画面 | 台词 | 时长 |', '|---|---|---|---|']
  .concat(visuals.map((v) => `| 病房 | ${v} |  | 3 |`)).join('\n');

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);
const bindsOf = (pid) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').all(pid);

function mk(structured = true) {
  seq += 1;
  const p = Projects.create({ name: 'd54r1-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房' });
  upsertSceneStates(p.id, ch, [{ scene_key: '病房', scene_id: scene.id }]);
  return { p, ch };
}

/** 先垫两镜（镜号 1、2），得到「原最大镜号 = 2」的起点 */
function withTwoShots() {
  const ctx = mk();
  importStoryboardStructured(ctx.p.id, ctx.ch.title, TABLE([
    '| 1 | 病房 | 垫一 |  | 3 |  |',
    '| 2 | 病房 | 垫二 |  | 3 |  |',
  ]), { replace: false });
  return ctx;
}

// ── A. 镜号分配 ────────────────────────────────────────────────────────────

test('R1-01 原最大 2，导入 5、4 ⇒ 5、6（严格递增，行序不变）', () => {
  const { p, ch } = withTwoShots();
  const r = importStoryboardStructured(p.id, ch.title, TABLE([
    '| 5 | 病房 | 甲 |  | 3 |  |',
    '| 4 | 病房 | 乙 |  | 3 |  |',
  ]), { replace: false });
  const rows = rowsOf(p.id);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 5, 6]);
  assert.deepEqual(rows.map((x) => x.visual_content), ['垫一', '垫二', '甲', '乙'], '行序即叙事序，不得被镜号排序打乱');
  assert.deepEqual(r.renumbered, [{ row: 2, from: 4, to: 6 }], '只有第 2 行被调整');
});

test('R1-02 原最大 2，导入 4、8、6 ⇒ 4、8、9', () => {
  const { p, ch } = withTwoShots();
  const r = importStoryboardStructured(p.id, ch.title, TABLE([
    '| 4 | 病房 | 甲 |  | 3 |  |',
    '| 8 | 病房 | 乙 |  | 3 |  |',
    '| 6 | 病房 | 丙 |  | 3 |  |',
  ]), { replace: false });
  const rows = rowsOf(p.id);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 4, 8, 9]);
  assert.deepEqual(rows.map((x) => x.visual_content), ['垫一', '垫二', '甲', '乙', '丙']);
  assert.deepEqual(r.renumbered, [{ row: 3, from: 6, to: 9 }]);
});

test('R1-03 原最大 2，导入 1、2、3 ⇒ 3、4、5（全部顺延）', () => {
  const { p, ch } = withTwoShots();
  const r = importStoryboardStructured(p.id, ch.title, TABLE([
    '| 1 | 病房 | 甲 |  | 3 |  |',
    '| 2 | 病房 | 乙 |  | 3 |  |',
    '| 3 | 病房 | 丙 |  | 3 |  |',
  ]), { replace: false });
  const rows = rowsOf(p.id);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 3, 4, 5], '既有 1、2 不得被覆盖');
  assert.deepEqual(rows.map((x) => x.visual_content), ['垫一', '垫二', '甲', '乙', '丙']);
  assert.deepEqual(r.renumbered, [
    { row: 1, from: 1, to: 3 },
    { row: 2, from: 2, to: 4 },
    { row: 3, from: 3, to: 5 },
  ], '三行都要能追溯');
});

test('R1-04 没有显式镜号时连续追加：游标从章内 MAX 继续', () => {
  const { p, ch } = withTwoShots();
  const r = importStoryboardStructured(p.id, ch.title, NOIDX_TABLE(['甲', '乙']), { replace: false });
  assert.deepEqual(rowsOf(p.id).map((x) => x.shot_no), [1, 2, 3, 4]);
  assert.deepEqual(r.renumbered, [], '没有显式号就没有"调整"可言');
});

test('R1-05 表内重复镜号仍然明确拒绝，且零写入', () => {
  const { p, ch } = withTwoShots();
  const before = rowsOf(p.id).length;
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE([
      '| 7 | 病房 | 甲 |  | 3 |  |',
      '| 7 | 病房 | 乙 |  | 3 |  |',
    ]), { replace: false }),
    (e) => e.code === 'IMPORT_DUPLICATE_SHOT_NO',
  );
  assert.equal(rowsOf(p.id).length, before);
});

test('R1-06 多次追加后镜号连续、顺序稳定', () => {
  const { p, ch } = withTwoShots();
  importStoryboardStructured(p.id, ch.title, TABLE(['| 9 | 病房 | 甲 |  | 3 |  |']), { replace: false });
  importStoryboardStructured(p.id, ch.title, TABLE(['| 3 | 病房 | 乙 |  | 3 |  |', '| 4 | 病房 | 丙 |  | 3 |  |']), { replace: false });
  const rows = rowsOf(p.id);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 9, 10, 11]);
  assert.deepEqual(rows.map((x) => x.visual_content), ['垫一', '垫二', '甲', '乙', '丙']);
});

test('R1-07 投影 idx 顺序 === 表格行序（非单调输入也不串）', () => {
  const { p, ch } = withTwoShots();
  importStoryboardStructured(p.id, ch.title, TABLE([
    '| 5 | 病房 | 甲 |  | 3 |  |',
    '| 4 | 病房 | 乙 |  | 3 |  |',
    '| 9 | 病房 | 丙 |  | 3 |  |',
  ]), { replace: false });
  const rows = rowsOf(p.id);
  const segs = segsOf(p.id);
  assert.deepEqual(segs.map((s) => s.visual), ['垫一', '垫二', '甲', '乙', '丙'], '段序 = 镜号序 = 表格行序');
  assert.deepEqual(segs.map((s) => s.idx), [1, 2, 3, 4, 5]);
  assert.deepEqual(rows.map((r) => r.segment_id), segs.map((s) => s.id), '镜与段逐条对应');
});

test('R1-08 失败时镜 / 绑定 / 段 / 审计零部分提交', () => {
  const { p, ch } = withTwoShots();
  const snap = () => ({
    shots: rowsOf(p.id).map((r) => r.id).sort(),
    binds: bindsOf(p.id).map((b) => `${b.role}`).sort(),
    segs: segsOf(p.id).map((s) => s.id).sort(),
    logs: listChanges(p.id, { limit: 500 }).length,
  });
  const s0 = snap();
  assert.throws(
    () => importStoryboardStructured(p.id, ch.title, TABLE([
      '| 5 | 病房 | 甲 |  | 3 |  |',
      '| 4 | 无此场次 | 乙 |  | 3 |  |',
    ]), { replace: false }),
    (e) => e.code === 'IMPORT_SCENE_BASELINE_MISSING',
  );
  assert.deepEqual(snap(), s0, '第一行合法（且镜号会被顺延）也必须整体回滚');
});

// ── B. 活任务保护（真实路由 handler）────────────────────────────────────────

function callRoute(params, body) {
  const job = {
    routePath: pathToFileURL(path.join(ROOT, ROUTE)).href,
    method: 'POST',
    url: `http://localhost/api/projects/${params.id}/chapters/${params.cid}/storyboard/import`,
    params,
    body,
  };
  const r = spawnSync(process.execPath, [RUNNER], {
    cwd: ROOT,
    env: { ...process.env, IC_DATA_DIR: TMP, IC_ROUTE_JOB: JSON.stringify(job) },
    encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  assert.ok(line, '路由子进程没有输出结果；stderr=' + String(r.stderr || '').slice(0, 800));
  return JSON.parse(line.slice('__ROUTE_RESULT__ '.length));
}

function runningJobOf(pid, chapterTitle) {
  return Jobs.create({ projectId: pid, type: 'create', checkpoint: { chapter: chapterTitle } });
}

test('R1-09 结构化追加：本章有运行中任务 ⇒ 409 CHAPTER_HAS_ACTIVE_JOB，零写入', () => {
  const { p, ch } = mk();
  runningJobOf(p.id, ch.title);
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: false,
  });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'CHAPTER_HAS_ACTIVE_JOB');
  assert.match(r.body.error, /运行任务/);
  assert.equal(rowsOf(p.id).length, 0, '拒绝必须发生在任何写入之前');
  assert.equal(segsOf(p.id).length, 0);
});

test('R1-10 结构化 dry-run：运行中任务不阻断只读预览', () => {
  const { p, ch } = mk();
  runningJobOf(p.id, ch.title);
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: false, dryRun: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dryRun, true);
  assert.equal(rowsOf(p.id).length, 0, '预览不写库');
});

test('R1-11 legacy 追加：运行中任务仍按原行为放行（不新增拦截）', () => {
  const { p, ch } = mk(false);
  runningJobOf(p.id, ch.title);
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: false,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Shots.list(p.id).length, 1);
});

test('R1-12 legacy 整章替换：运行中任务仍是原口径 409（文案与形态不变）', () => {
  const { p, ch } = mk(false);
  runningJobOf(p.id, ch.title);
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: true,
  });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(r.body.error, /整章替换/);
  assert.equal(r.body.code, undefined, 'legacy 原口径不带 code，保持兼容');
  assert.equal(Shots.list(p.id).length, 0);
});

test('R1-13 任务结束后追加恢复正常', () => {
  const { p, ch } = mk();
  const job = runningJobOf(p.id, ch.title);
  Jobs.update(job.id, { status: 'done' });
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: false,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(rowsOf(p.id).length, 1);
});

// ── C. 界面参数（源码静态核查）──────────────────────────────────────────────

test('R1-14 界面：导入模式由状态机持有，界面不自己判断项目类型', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app', 'pages', 'StoryboardImport.jsx'), 'utf8');

  // ① 模式来源：抽出的状态机（内部向导入路由 GET 取），界面只订阅快照
  assert.match(src, /createImportModeStore\(/, '必须用统一的状态机取模式');
  assert.match(src, /useSyncExternalStore\(modeStore\.subscribe/, '界面只订阅 store 快照，不另存一份');
  assert.ok(!/structured_spec/.test(src), 'app/ 内不得出现 structured_spec 字面量（默认值只由服务层给）');
  assert.ok(!/m\?\.defaults/.test(src), '响应校验不得散落在界面里（已收进 storyboard-import-mode.js）');

  // ② 预览与导入共用同一份参数，且结构化分支写死 false
  assert.match(src, /const importParams = \(\) => \(structured/, '必须有统一参数出口');
  assert.match(src, /replace: false, createMissing, mergeSegments: false/, '结构化必须硬锁 false');
  assert.match(src, /: \{ replace, createMissing, mergeSegments \}/, 'legacy 用界面当前值（含用户覆盖）');
  const uses = (src.match(/\.\.\.importParams\(\)/g) || []).length;
  assert.equal(uses, 2, '预览与正式导入各用一次（不得各写一遍裸参数）');

  // ③ 切目标失效：cleanup 让在途请求作废
  assert.match(src, /return \(\) => \{ modeStore\.invalidate\(\); \};/, 'effect cleanup 必须让在途请求失效');
  assert.match(src, /\[open, projectId, target, modeStore\]/, 'effect 必须随项目与章节变化重跑');
  assert.match(src, /modeStore\.invalidate\(\)/, '关弹窗/无目标时必须显式失效');

  // ④ 未就绪（unknown / error）不得操作
  assert.match(src, /const modeReady = mode\.status === MODE_READY/, '必须有 ready 判定');
  assert.ok(!/structured === null/.test(src), '不得再用"null 即未知"的旧判定');
});

test('R1-15 界面：结构化模式隐藏整章替换与合并开关，并给出模式说明', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app', 'pages', 'StoryboardImport.jsx'), 'utf8');
  const guards = (src.match(/\{!structured && \(/g) || []).length;
  assert.ok(guards >= 2, '两个开关都必须被 !structured 包住，实际=' + guards);
  assert.match(src, /结构化追加导入/, '必须有明确模式标识');
  assert.match(src, /一行 = 一个创作镜/, '必须说清"一行一镜、段由投影决定"');
  assert.match(src, /不在导入期合并/, '必须说清结构化不合并');
  assert.match(src, /读取导入模式失败/, '取不到模式要给出可操作提示');
  assert.match(src, /modeStore\.retry\(\)/, '失败要能就地重试（不能永久卡死）');
});

// ── D. 模式查询接口（真实路由 handler）──────────────────────────────────────

function callModeRoute(params) {
  const job = {
    routePath: pathToFileURL(path.join(ROOT, ROUTE)).href,
    method: 'GET',
    url: `http://localhost/api/projects/${params.id}/chapters/${params.cid}/storyboard/import`,
    params,
  };
  const r = spawnSync(process.execPath, [RUNNER], {
    cwd: ROOT,
    env: { ...process.env, IC_DATA_DIR: TMP, IC_ROUTE_JOB: JSON.stringify(job) },
    encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  assert.ok(line, '路由子进程没有输出结果；stderr=' + String(r.stderr || '').slice(0, 800));
  return JSON.parse(line.slice('__ROUTE_RESULT__ '.length));
}

test('R1-16 模式查询：结构化项目 ⇒ 追加 + 不合并，且标记两项不支持', () => {
  const { p, ch } = mk(true);
  const r = callModeRoute({ id: p.id, cid: ch.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.structured, true);
  assert.deepEqual(r.body.defaults, { replace: false, mergeSegments: false });
  assert.equal(r.body.replaceSupported, false);
  assert.equal(r.body.mergeSegmentsSupported, false);
});

test('R1-17 模式查询：legacy 项目 ⇒ 保持历史默认（替换 + 合并）', () => {
  const { p, ch } = mk(false);
  const r = callModeRoute({ id: p.id, cid: ch.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.structured, false);
  assert.deepEqual(r.body.defaults, { replace: true, mergeSegments: true });
  assert.equal(r.body.replaceSupported, true);
  assert.equal(r.body.mergeSegmentsSupported, true);
});

test('R1-18 模式查询：章节不属于该项目 ⇒ 404（与 POST 同口径）', () => {
  const a = mk(true);
  const b = mk(true);
  const r = callModeRoute({ id: a.p.id, cid: b.ch.id });
  assert.equal(r.status, 404);
});
