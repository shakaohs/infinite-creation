// D02-55 · H-07 完整 HTTP 生产调用链验证（SQLite）
//
// 全部走**真实 Next 路由 handler**（子进程 + `@/` 别名钩子，构造真实 Request），不是直调底层函数：
//   导入文件 → 文件解析（xlsx / csv / tsv） → 资产解析/创建 → story_shots → shot_assets
//   → projectChapterUnits → shots
//
// 覆盖：xlsx、CSV、TSV、多章节、追加、legacy 历史路径、重复镜号、无效资产、跨项目资产。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55-http-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Shots, setStructuredSpec, upsertSceneStates } = core;

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'helpers', 'route-runner.mjs');
const ROUTE = 'app/api/projects/[id]/chapters/[cid]/storyboard/import/route.js';
const db = getDb();
let seq = 0;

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

const rowsOf = (pid, cid) => (cid
  ? db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no').all(pid, cid)
  : db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no').all(pid));
const bindsOf = (pid) => db.prepare(
  'SELECT shot_id, role, asset_id FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY shot_id, role',
).all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY chapter, idx').all(pid);

function mk(structured = true, { chapters = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd55-http-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const list = Chapters.list(p.id);
  const ch = list[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房' });
  upsertSceneStates(p.id, ch, [{ scene_key: '病房', scene_id: scene.id }]);
  const extra = [];
  for (let i = 1; i < chapters; i += 1) {
    const c = Chapters.create(p.id, { title: '第' + (i + 1) + '章' });
    upsertSceneStates(p.id, c, [{ scene_key: '病房', scene_id: scene.id }]);
    extra.push(c);
  }
  return { p, ch, scene, extra, hero: Assets.create(p.id, { category: 'character', name: '主角' }) };
}

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');

// ── 极简 xlsx 构造（inlineStr）：zip + 四个 xml，不引入额外依赖 ──────────────
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colName = (i) => {
  let n = i + 1; let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
};
function buildXlsx(rows, sheetName = '分镜') {
  const zip = new AdmZip();
  const sheetRows = rows.map((cells, i) => {
    const cs = cells.map((v, j) => (v === '' || v == null
      ? ''
      : `<c r="${colName(j)}${i + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('');
    return `<row r="${i + 1}">${cs}</row>`;
  }).join('');
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '</Types>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('xl/workbook.xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`, 'utf8'));
  zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('xl/worksheets/sheet1.xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${sheetRows}</sheetData></worksheet>`, 'utf8'));
  return zip.toBuffer().toString('base64');
}

// ── D55-H01 xlsx 全链路 ───────────────────────────────────────────────────
test('D55-H01 xlsx 导入：解析 → 镜 → 资产绑定 → 章级投影，四段数据一致', () => {
  const { p, ch } = mk();
  const b64 = buildXlsx([
    ['镜号', '场次', '画面', '台词', '时长', '角色'],
    ['1', '病房', '她躺着', '主角：你来了', '4', '主角'],
    ['2', '病房', '她转头', '', '3', '主角'],
    ['3', '病房', '门开了', '', '2', '主角'],
  ]);
  const r = callRoute({ id: p.id, cid: ch.id }, { file: b64, fileName: 'storyboard.xlsx', replace: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.structured, true);
  assert.equal(r.body.written, 3);
  assert.ok(r.body.fromFile, 'xlsx 必须回报来源文件');
  assert.equal(r.body.used, '分镜', '必须回报使用的工作表');

  const rows = rowsOf(p.id, ch.id);
  const binds = bindsOf(p.id);
  const segs = segsOf(p.id);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((x) => x.visual_content), ['她躺着', '她转头', '门开了']);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 3]);
  assert.ok(binds.filter((b) => b.role === 'character').length === 3, '三镜各一条角色绑定');
  assert.ok(binds.filter((b) => b.role === 'scene').length === 3, '三镜各一条场景绑定（基线兜底）');
  assert.equal(segs.length, 3);
  // 全链路一致性：镜序 = 段序 = 表格行序；镜的 segment_id 指向自己的段
  assert.deepEqual(segs.map((s) => s.visual), ['她躺着', '她转头', '门开了']);
  assert.deepEqual(rows.map((x) => x.segment_id), segs.map((s) => s.id));
});

// ── D55-H02 CSV 文本 ──────────────────────────────────────────────────────
test('D55-H02 CSV 导入：逗号分隔同样进 Stage 3 并投影', () => {
  const { p, ch } = mk();
  const csv = ['镜号,场次,画面,台词,时长,角色', '1,病房,甲,,3,主角', '2,病房,乙,,3,主角'].join('\n');
  const r = callRoute({ id: p.id, cid: ch.id }, { table: csv, replace: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.format, 'csv');
  assert.equal(r.body.written, 2);
  assert.equal(rowsOf(p.id, ch.id).length, 2);
  assert.equal(segsOf(p.id).length, 2);
});

// ── D55-H03 TSV 文本 ──────────────────────────────────────────────────────
test('D55-H03 TSV 导入：制表符分隔同样可用', () => {
  const { p, ch } = mk();
  const tsv = ['镜号\t场次\t画面\t台词\t时长\t角色', '1\t病房\t甲\t\t3\t主角', '2\t病房\t乙\t\t3\t主角'].join('\n');
  const r = callRoute({ id: p.id, cid: ch.id }, { table: tsv, replace: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.format, 'tsv');
  assert.equal(r.body.written, 2);
  assert.equal(segsOf(p.id).length, 2);
});

// ── D55-H04 多章节导入 ────────────────────────────────────────────────────
test('D55-H04 多章节导入：各章独立投影，互不串章', () => {
  const { p, ch, extra } = mk(true, { chapters: 2 });
  const ch2 = extra[0];
  const r1 = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 一章甲 |  | 3 |  |', '| 2 | 病房 | 一章乙 |  | 3 |  |']), replace: false });
  const r2 = callRoute({ id: p.id, cid: ch2.id }, { table: TABLE(['| 1 | 病房 | 二章甲 |  | 3 |  |']), replace: false });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));

  assert.equal(rowsOf(p.id, ch.id).length, 2);
  assert.equal(rowsOf(p.id, ch2.id).length, 1);
  const segs = segsOf(p.id);
  assert.equal(segs.length, 3);
  assert.equal(segs.filter((s) => s.chapter === ch.title).length, 2, '第一章只投自己的两镜');
  assert.equal(segs.filter((s) => s.chapter === ch2.title).length, 1, '第二章只投自己的一镜');
  assert.deepEqual(segs.filter((s) => s.chapter === ch2.title).map((s) => s.visual), ['二章甲']);
});

// ── D55-H05 追加导入 ──────────────────────────────────────────────────────
test('D55-H05 结构化追加：两次导入镜号连续、既有镜不被覆盖', () => {
  const { p, ch } = mk();
  callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |', '| 2 | 病房 | 乙 |  | 3 |  |']), replace: false });
  const r2 = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 丙 |  | 3 |  |']), replace: false });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const rows = rowsOf(p.id, ch.id);
  assert.deepEqual(rows.map((x) => x.visual_content), ['甲', '乙', '丙']);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2, 3]);
  assert.deepEqual(r2.body.renumbered, [{ row: 1, from: 1, to: 3 }], '顺延必须可追溯');
  assert.equal(segsOf(p.id).length, 3);
});

// ── D55-H06 legacy 历史路径 ───────────────────────────────────────────────
test('D55-H06 legacy 项目：走旧链路写 shots，不碰 Stage 3', () => {
  const { p, ch } = mk(false);
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |', '| 2 | 病房 | 乙 |  | 3 |  |']), replace: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.structured, undefined);
  assert.equal(r.body.written, 2);
  assert.equal(Shots.list(p.id).length, 2);
  assert.equal(rowsOf(p.id).length, 0, 'legacy 不写 story_shots');
  assert.equal(bindsOf(p.id).length, 0, 'legacy 不写 shot_assets');
});

// ── D55-H07 重复镜号 ──────────────────────────────────────────────────────
test('D55-H07 表内重复镜号 ⇒ 409 且零写入', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |', '| 1 | 病房 | 乙 |  | 3 |  |']), replace: false });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_DUPLICATE_SHOT_NO');
  assert.equal(rowsOf(p.id).length, 0);
  assert.equal(segsOf(p.id).length, 0);
});

// ── D55-H08 无效资产 ──────────────────────────────────────────────────────
test('D55-H08 资产无法解析（createMissing=false）⇒ 400 且不留资产/镜/段', () => {
  const { p, ch } = mk();
  const before = Assets.list(p.id).length;
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 | 幽灵：喂 | 3 | 幽灵 |']), replace: false, createMissing: false,
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_ASSET_UNRESOLVED');
  assert.equal(Assets.list(p.id).length, before);
  assert.equal(rowsOf(p.id).length, 0);
  assert.equal(segsOf(p.id).length, 0);
});

// ── D55-H09 跨项目资产 ────────────────────────────────────────────────────
test('D55-H09 跨项目资产引用 ⇒ 拒绝，且不把别的项目的资产绑上来', () => {
  const a = mk();
  const b = mk();
  const foreign = Assets.create(b.p.id, { category: 'character', name: '别组角色' });
  const r = callRoute({ id: a.p.id, cid: a.ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 | 别组角色 |']), replace: false, createMissing: false,
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_ASSET_UNRESOLVED');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE asset_id = ?').get(foreign.id).n, 0);
  assert.equal(rowsOf(a.p.id).length, 0);
});

// ── D55-H10 非结构化项目误发结构化参数 ────────────────────────────────────
test('D55-H10 结构化项目默认 replace=true ⇒ 400（HTTP 层不放行整章替换）', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']) });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_REPLACE_UNSUPPORTED');
  assert.equal(rowsOf(p.id).length, 0);
});
