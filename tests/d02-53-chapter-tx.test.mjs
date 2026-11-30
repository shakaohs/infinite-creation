// D53-01 / D53-02：删章的项目锁与候选保护、段归属运行追踪的提交时序
//
// 判据：
//   ① 结构化删章走 txProject（在普通 tx() 内调用会被拒），legacy 保持库级 tx；
//   ② 有候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES，且**零变化**（章节/镜/段/候选/资产/审计）；
//   ③ 无候选 ⇒ 完整级联删除；
//   ④ 运行追踪只在**提交之后**输出：章级投影中途失败时一条都不留；
//   ⑤ 幂等投影（无实际归属变化）不产生虚假追踪。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d53-tx-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Shots, listChanges, setStructuredSpec, tx } = core;
const { insertStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits, projectChapterUnits } = await import('../lib/core/render/project-units.js');
const { writeShotAssets } = await import('../lib/core/render/shot-assets.js');

const db = getDb();
let seq = 0;

function mk({ scenes = 2, perScene = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'D53-tx-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const hero = Assets.create(p.id, { category: 'character', name: '角色-' + seq });
  const ids = [];
  let g = 0;
  for (let s = 1; s <= scenes; s++) {
    for (let i = 1; i <= perScene; i++) {
      g += 1;
      const r = insertStoryShot({
        project_id: p.id, chapter_id: ch.id, scene_key: 'S0' + s, scene_uid: 'scn-' + seq + '-' + s,
        shot_no: g, global_no: g, visual_content: `S${s}画面${i}`, story_duration: 3,
      });
      ids.push(r.id);
    }
  }
  return { p, ch, hero, ids };
}

const counts = (pid, chId) => ({
  chapters: Number(db.prepare('SELECT COUNT(*) AS n FROM chapters WHERE id = ?').get(chId).n),
  storyShots: Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(chId).n),
  segs: Number(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(pid).n),
  videos: Number(db.prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE project_id = ?').get(pid).n),
  assets: Number(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?)').get(pid).n),
  logs: listChanges(pid, { limit: 500 }).length,
});

const captureLogs = () => {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  return {
    lines,
    restore: () => { console.log = orig; },
    hasTrace: () => lines.some((l) => l.includes('投影段归属变更')),
    traces: () => lines.filter((l) => l.includes('投影段归属变更')),
  };
};

test('D53-TX-01 结构化删章：有候选 ⇒ 拒绝且零变化', () => {
  const { p, ch } = mk();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const seg = db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY idx').get(p.id).id;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('d53-cand', p.id, seg, 0, '/c.mp4', 1, 1, 1, 1);
  const before = counts(p.id, ch.id);

  assert.throws(
    () => Chapters.remove(ch.id),
    (e) => e.code === 'CHAPTER_HAS_RENDER_CANDIDATES' && e.detail.segments.length === 1 && e.detail.segments[0].candidates === 1,
  );
  assert.deepEqual(counts(p.id, ch.id), before, '拒绝必须是零副作用');
  assert.ok(db.prepare('SELECT id FROM shot_videos WHERE id = ?').get('d53-cand'), '候选不得被删');
});

test('D53-TX-02 结构化删章：无候选 ⇒ 完整级联', () => {
  const { p, ch, hero, ids } = mk();
  writeShotAssets({ projectId: p.id, shotId: ids[0], sceneKey: 'S01', input: { characters: [{ asset_id: hero.id }] } });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const before = counts(p.id, ch.id);
  assert.equal(Chapters.remove(ch.id), true);
  const after = counts(p.id, ch.id);
  assert.deepEqual({ ...after, logs: 0 }, { chapters: 0, storyShots: 0, segs: 0, videos: 0, assets: 0, logs: 0 }, '级联必须清空');
  assert.ok(after.logs > before.logs, '删除必须留审计');
  const del = listChanges(p.id, { entity: 'story_shot', action: 'delete', limit: 20 });
  assert.ok(del.length > 0 && del.every((l) => l.before.segment_id), '删除审计保留段归属证据');
});

test('D53-TX-03 结构化删章必须在项目事务里（普通 tx() 内被拒）', () => {
  const { p, ch } = mk();
  assert.throws(
    () => tx(() => Chapters.remove(ch.id)),
    (e) => e.code === 'TX_MUST_BE_IMMEDIATE',
  );
  assert.ok(Chapters.get(ch.id), '被拒后章节仍在');
});

test('D53-TX-04 legacy 删章仍可用（含在 tx() 内），行为不变', () => {
  const p = Projects.create({ name: 'D53-tx-legacy' });
  const ch = Chapters.list(p.id)[0];
  const s = Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
  assert.throws(() => tx(() => { Chapters.remove(ch.id); throw new Error('rollback-me'); }), /rollback-me/);
  assert.ok(Chapters.get(ch.id), '事务回滚后章节仍在');
  Chapters.remove(ch.id);
  assert.equal(Shots.get(s.id), null);
});

test('D53-TX-05 章级投影成功：提交后只输出一条运行追踪', () => {
  const { p, ch } = mk({ scenes: 2, perScene: 2 });
  const cap = captureLogs();
  try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } finally { cap.restore(); }
  assert.equal(cap.traces().length, 1, '章级只汇总一条（不是一场一条）');
  assert.match(cap.traces()[0], /"scope":"chapter"/);
});

test('D53-TX-06 章级投影中途失败：回滚且不输出已生效追踪', () => {
  const { p, ch, ids } = mk({ scenes: 2, perScene: 2 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segB = db.prepare("SELECT id FROM shots WHERE project_id = ? AND scene_name = 'S02' ORDER BY idx").get(p.id).id;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('d53-cand2', p.id, segB, 0, '/c2.mp4', 1, 1, 1, 1);
  db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改A', ids[0]);
  db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改B', ids[2]);

  const cap = captureLogs();
  let err = null;
  try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } catch (e) { err = e; } finally { cap.restore(); }
  assert.equal(err && err.code, 'UNIT_SEGMENT_CANDIDATE_CONFLICT');
  assert.equal(cap.hasTrace(), false, '回滚的事务不得留下"已生效"的运行日志');
});

test('D53-TX-07 幂等投影：无实际归属变化 ⇒ 不输出追踪', () => {
  const { p, ch } = mk({ scenes: 1, perScene: 1 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const cap = captureLogs();
  try { projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'scn-' + seq + '-1' }); } finally { cap.restore(); }
  assert.equal(cap.hasTrace(), false);
});
