// D02-54 · H-07 结构化导入的**真实 HTTP 入口**验证
//
// 不是"调 core 函数"：本文件 spawn 子进程，用 `@/` 别名钩子 import 真实 Next 路由模块，
// 构造真实 `Request` 调 handler —— 这是"HTTP 生产入口已接通"与"只接了模块函数"的区别（D53-03 同一套脚手架）。
//
// 覆盖：结构化导入成功（镜+绑定+投影）、默认 replace 被显式阻断、场次基线缺失、资产缺失、
//       重复镜号 409、legacy 导入回归（走旧链路、不碰 Stage 3）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d54-http-'));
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

const TABLE = (rows) => ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|']
  .concat(rows).join('\n');

const rowsOf = (pid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(pid);
const bindsOf = (pid) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').all(pid);
const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);

function mk(structured = true) {
  seq += 1;
  const p = Projects.create({ name: 'd54-http-' + seq });
  if (structured) setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房' });
  Assets.create(p.id, { category: 'character', name: '罗克珊' });
  upsertSceneStates(p.id, ch, [{ scene_key: '病房', scene_id: scene.id }]);
  return { p, ch };
}

test('D54-HTTP-01 结构化导入（replace=false）：200，镜 + 绑定 + 投影段全部落库', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE([
      '| 1 | 病房 | 她躺着 | 罗克珊：你来了 | 4 | 罗克珊 |',
      '| 2 | 病房 | 她转头 |  | 3 | 罗克珊 |',
    ]),
    replace: false,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.structured, true, '必须走结构化分支');
  assert.equal(r.body.written, 2);
  assert.equal(r.body.projection.units, 2);

  const rows = rowsOf(p.id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((x) => x.shot_no), [1, 2]);
  assert.equal(rows[0].scene_key, '病房');
  assert.ok(rows[0].scene_uid, 'scene_uid 必须来自真实基线');
  assert.equal(bindsOf(p.id).filter((b) => b.role === 'character').length, 2);
  assert.equal(bindsOf(p.id).filter((b) => b.role === 'scene').length, 2);
  const segs = segsOf(p.id);
  assert.equal(segs.length, 2);
  assert.deepEqual(rows.map((x) => x.segment_id), segs.map((s) => s.id), '镜与段身份映射正确');
});

test('D54-HTTP-02 结构化项目默认 replace=true ⇒ 400 IMPORT_REPLACE_UNSUPPORTED，且零写入', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']) });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_REPLACE_UNSUPPORTED');
  assert.equal(rowsOf(p.id).length, 0);
  assert.equal(bindsOf(p.id).length, 0);
  assert.equal(segsOf(p.id).length, 0);
});

test('D54-HTTP-03 场次基线不存在 ⇒ 400 IMPORT_SCENE_BASELINE_MISSING', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, { table: TABLE(['| 1 | 不存在的场次 | 甲 |  | 3 |  |']), replace: false });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_SCENE_BASELINE_MISSING');
  assert.equal(rowsOf(p.id).length, 0);
});

test('D54-HTTP-04 资产无法解析（createMissing=false）⇒ 400 IMPORT_ASSET_UNRESOLVED，不留资产', () => {
  const { p, ch } = mk();
  const before = Assets.list(p.id).length;
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 | 幽灵：喂 | 3 | 幽灵 |']), replace: false, createMissing: false,
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_ASSET_UNRESOLVED');
  assert.equal(Assets.list(p.id).length, before);
  assert.equal(rowsOf(p.id).length, 0);
});

test('D54-HTTP-05 表内重复镜号 ⇒ 409 IMPORT_DUPLICATE_SHOT_NO', () => {
  const { p, ch } = mk();
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |', '| 1 | 病房 | 乙 |  | 3 |  |']), replace: false,
  });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'IMPORT_DUPLICATE_SHOT_NO');
  assert.equal(rowsOf(p.id).length, 0);
});

test('D54-HTTP-06 legacy 项目导入回归：走旧链路写 shots，不进 Stage 3', () => {
  const { p, ch } = mk(false);
  const r = callRoute({ id: p.id, cid: ch.id }, {
    table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |', '| 2 | 病房 | 乙 |  | 3 |  |']),
    replace: false,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.structured, undefined, 'legacy 返回体不得带 structured 标记');
  assert.equal(r.body.written, 2);
  assert.equal(Shots.list(p.id).length, 2, 'legacy 直接写生成段');
  assert.equal(rowsOf(p.id).length, 0, 'legacy 不写 story_shots');
});

test('D54-HTTP-07 结构化项目导入不存在章节 ⇒ 404（不改原错误处理）', () => {
  const { p } = mk();
  const r = callRoute({ id: p.id, cid: 'no-such-chapter' }, { table: TABLE(['| 1 | 病房 | 甲 |  | 3 |  |']), replace: false });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, '章节不存在');
});
