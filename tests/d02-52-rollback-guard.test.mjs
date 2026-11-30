// D52-02：结构化项目回滚保护（H-13 / D52-DEC-02）
//
// 判据：
//   ① `structured_spec=1` 一律拒绝：普通回滚、force=true、以及直接调底层服务；
//   ② 拒绝发生在**任何读写之前**：数据库状态与审计条数前后一致；
//   ③ `structured_spec=0` 的 legacy 项目回滚行为不变；
//   ④ HTTP 路由把该错误码映射 409（静态断言；路由无法在 node:test 里直接跑）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d52-rb-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Shots, listChanges, rollbackLogs, setStructuredSpec } = core;
const { insertStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../lib/core/render/project-units.js');

const db = getDb();
const ROOT = path.resolve(import.meta.dirname, '..');

function structuredProject(name) {
  const p = Projects.create({ name });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const ss = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: 'scn-' + name,
    shot_no: 1, global_no: 1, visual_content: 'v', story_duration: 4,
  });
  projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'scn-' + name });
  return { p, ch, ss };
}

const counts = (pid) => ({
  story_shots: Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ?').get(pid).n),
  shots: Number(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(pid).n),
  logs: listChanges(pid, { limit: 500 }).length,
  segId: db.prepare('SELECT segment_id FROM story_shots WHERE project_id = ?').get(pid)?.segment_id ?? '',
});

test('D52-02a 结构化项目：普通回滚被拒绝，状态零变化', () => {
  const { p } = structuredProject('D52-rb-a');
  const log = listChanges(p.id, { limit: 50 })[0];
  const before = counts(p.id);

  assert.throws(
    () => rollbackLogs({ projectId: p.id, logId: log.id }),
    (e) => e.code === 'STRUCTURED_ROLLBACK_FORBIDDEN',
  );
  assert.deepEqual(counts(p.id), before, '拒绝必须是零副作用');
});

test('D52-02b 结构化项目：force=true 不是豁免', () => {
  const { p } = structuredProject('D52-rb-b');
  const log = listChanges(p.id, { limit: 50 })[0];
  const before = counts(p.id);

  assert.throws(
    () => rollbackLogs({ projectId: p.id, logId: log.id, force: true }),
    (e) => e.code === 'STRUCTURED_ROLLBACK_FORBIDDEN',
  );
  // since_ts / batch_id 两条入口同样拒绝（不是只挡 log_id）
  assert.throws(() => rollbackLogs({ projectId: p.id, sinceTs: 0, force: true }), (e) => e.code === 'STRUCTURED_ROLLBACK_FORBIDDEN');
  assert.throws(() => rollbackLogs({ projectId: p.id, batchId: log.batch_id || 'x', force: true }), (e) => e.code === 'STRUCTURED_ROLLBACK_FORBIDDEN');
  assert.deepEqual(counts(p.id), before);
});

test('D52-02c 底层服务直接调用也被拒绝（不依赖 HTTP 层）', () => {
  const { p } = structuredProject('D52-rb-c');
  // 不经过任何路由：直接 import 的 rollbackLogs
  assert.throws(() => rollbackLogs({ projectId: p.id, sinceTs: 0 }), (e) => e.code === 'STRUCTURED_ROLLBACK_FORBIDDEN');
});

test('D52-02d legacy 项目回滚行为不变（创建日志可撤销）', () => {
  const p = Projects.create({ name: 'D52-rb-legacy' });
  const ch = Chapters.list(p.id)[0];
  const shot = Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
  const log = listChanges(p.id, { entity: 'shot', action: 'create', limit: 10 })[0];

  const res = rollbackLogs({ projectId: p.id, logId: log.id });
  assert.equal(res.blocked, false);
  assert.equal(res.applied.length, 1);
  assert.equal(Shots.get(shot.id), null, 'legacy 回滚仍然生效');
});

test('D52-02e HTTP 路由把 STRUCTURED_ROLLBACK_FORBIDDEN 映射 409', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app', 'api', 'projects', '[id]', 'logs', 'rollback', 'route.js'), 'utf8');
  assert.ok(/STRUCTURED_ROLLBACK_FORBIDDEN/.test(src), '路由必须识别该错误码');
  assert.ok(/status:\s*409/.test(src), '必须返回 409');
});
