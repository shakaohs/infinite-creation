// D53-03：章级投影与删章的真实 HTTP 入口验证
//
// 不是"调用 core 函数"：本文件 spawn 子进程，用 `@/` 别名钩子 import **真实 Next 路由模块**，
// 构造真实 `Request` 调用导出的 handler —— 这是"HTTP 生产入口已接通"与"只调了模块函数"的区别。
//
// 覆盖：结构化章改名重投影、未分场拒绝、删章候选 409、删章成功级联、legacy 删章回归、
//       结构化回滚 409（D52 契约在 HTTP 层仍然生效）、跨项目章节 404。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d53-http-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Shots, setStructuredSpec, listChanges } = core;
const { insertStoryShot } = await import('../lib/core/render/global-no.js');
const { projectChapterUnits } = await import('../lib/core/render/project-units.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'helpers', 'route-runner.mjs');
const db = getDb();
let seq = 0;

/** 调真实路由 handler（独立进程 + 同一 IC_DATA_DIR 的库文件） */
function callRoute({ routeRel, method, params, body }) {
  const routePath = pathToFileURL(path.join(ROOT, routeRel)).href;
  const job = {
    routePath, method,
    url: 'http://localhost/api/' + Object.entries(params).map(([k, v]) => (k === 'id' ? 'projects/' + v : k === 'cid' ? 'chapters/' + v : k + '/' + v)).join('/'),
    params, body,
  };
  const r = spawnSync(process.execPath, [RUNNER], {
    cwd: ROOT,
    env: { ...process.env, IC_DATA_DIR: TMP, IC_ROUTE_JOB: JSON.stringify(job) },
    encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
  assert.ok(line, '路由子进程没有输出结果；stderr=' + String(r.stderr || '').slice(0, 600));
  return JSON.parse(line.slice('__ROUTE_RESULT__ '.length));
}

function mkStructured() {
  seq += 1;
  const p = Projects.create({ name: 'D53-http-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  core.upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  const ss = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: 'scn-h-' + seq,
    shot_no: 1, global_no: 1, visual_content: '画面', story_duration: 4,
  });
  return { p, ch, ss };
}

const CH_ROUTE = 'app/api/projects/[id]/chapters/[cid]/route.js';
const RB_ROUTE = 'app/api/projects/[id]/logs/rollback/route.js';

test('D53-HTTP-01 章改名（结构化）：200 且段行章节同步为新标题', () => {
  const { p, ch } = mkStructured();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const r = callRoute({ routeRel: CH_ROUTE, method: 'PATCH', params: { id: p.id, cid: ch.id }, body: { title: '第1章·改名' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Chapters.get(ch.id).title, '第1章·改名');
  const seg = db.prepare('SELECT chapter FROM shots WHERE project_id = ?').get(p.id);
  assert.equal(seg.chapter, '第1章·改名', '章级投影必须把段行 chapter 更新为新标题');
});

test('D53-HTTP-02 章改名（结构化）+ 未分场镜头 ⇒ 400 CHAPTER_HAS_UNSCOPED_SHOTS', () => {
  const { p, ch } = mkStructured();
  insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: '',
    shot_no: 2, global_no: 2, visual_content: '无场次', story_duration: 2,
  });
  const r = callRoute({ routeRel: CH_ROUTE, method: 'PATCH', params: { id: p.id, cid: ch.id }, body: { title: '第1章·改名' } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(String(r.body.error), /场次/);
  assert.equal(Chapters.get(ch.id).title, '第1章', '拒绝时不得改标题');
});

test('D53-HTTP-03 删章（结构化）有候选 ⇒ 409 且零变化', () => {
  const { p, ch } = mkStructured();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const seg = db.prepare('SELECT id FROM shots WHERE project_id = ?').get(p.id).id;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('d53-http-cand', p.id, seg, 0, '/c.mp4', 1, 1, 1, 1);
  const logs = listChanges(p.id, { limit: 500 }).length;

  const r = callRoute({ routeRel: CH_ROUTE, method: 'DELETE', params: { id: p.id, cid: ch.id } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'CHAPTER_HAS_RENDER_CANDIDATES');
  assert.ok(Chapters.get(ch.id), '章节必须还在');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(ch.id).n), 1);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(p.id).n), 1);
  assert.ok(db.prepare('SELECT id FROM shot_videos WHERE id = ?').get('d53-http-cand'), '候选不得被删');
  assert.equal(listChanges(p.id, { limit: 500 }).length, logs, '拒绝不得写审计');
});

test('D53-HTTP-04 删章（结构化）无候选 ⇒ 200 且完整级联', () => {
  const { p, ch } = mkStructured();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const r = callRoute({ routeRel: CH_ROUTE, method: 'DELETE', params: { id: p.id, cid: ch.id } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Chapters.get(ch.id), null);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(ch.id).n), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(p.id).n), 0);
});

test('D53-HTTP-05 删章（legacy）⇒ 200，只删 shots（回归）', () => {
  const p = Projects.create({ name: 'D53-http-legacy' });
  const ch = Chapters.list(p.id)[0];
  const s = Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
  const r = callRoute({ routeRel: CH_ROUTE, method: 'DELETE', params: { id: p.id, cid: ch.id } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Shots.get(s.id), null);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ?').get(p.id).n), 0);
});

test('D53-HTTP-06 结构化项目回滚入口 ⇒ 409（D52 保护在 HTTP 层仍生效）', () => {
  const { p } = mkStructured();
  const r = callRoute({ routeRel: RB_ROUTE, method: 'POST', params: { id: p.id }, body: { since_ts: 0 } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'STRUCTURED_ROLLBACK_FORBIDDEN');
});

test('D53-HTTP-07 跨项目章节 id ⇒ 404（归属检查在位）', () => {
  const { p, ch } = mkStructured();
  const other = Projects.create({ name: 'D53-http-other' });
  const r = callRoute({ routeRel: CH_ROUTE, method: 'PATCH', params: { id: other.id, cid: ch.id }, body: { title: 'x' } });
  assert.equal(r.status, 404, JSON.stringify(r.body));
});
