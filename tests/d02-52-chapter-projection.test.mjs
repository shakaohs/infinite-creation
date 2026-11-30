// D52-04：章级投影入口（H-08）
//
// 判据：
//   ① 一个章里的多个场次按 global_no 顺序投完，段内 idx 连续；
//   ② 复用 projectSceneUnits（不复制第二套投影逻辑）—— 行为由 C01/D49/D50 的规则决定；
//   ③ 最外层一个 txProject：任一场次失败 ⇒ 整章回滚（不留"前半章已投"）；
//   ④ 未分场镜头（scene_uid 为空）整章拒绝，避免 sceneUid='' 把整章重复投一遍；
//   ⑤ 候选保护照样生效；
//   ⑥ 章改名路由确实调用了它（生产入口，不是空调用）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d52-ch-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, listChanges, setStructuredSpec } = core;
const { insertStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits, projectChapterUnits } = await import('../lib/core/render/project-units.js');

const db = getDb();
const ROOT = path.resolve(import.meta.dirname, '..');
let seq = 0;

function mkChapter() {
  seq += 1;
  const p = Projects.create({ name: 'D52-ch-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const sceneA = 'scn-a-' + seq;
  const sceneB = 'scn-b-' + seq;
  const ids = [];
  let g = 0;
  for (const [scene, n] of [[sceneA, 2], [sceneB, 2]]) {
    for (let i = 1; i <= n; i++) {
      g += 1;
      const r = insertStoryShot({
        project_id: p.id, chapter_id: ch.id, scene_key: scene === sceneA ? 'S01' : 'S02', scene_uid: scene,
        shot_no: g, global_no: g, visual_content: scene + '-画面' + i, story_duration: 3,
      });
      ids.push(r.id);
    }
  }
  return { p, ch, sceneA, sceneB, ids };
}

const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx ASC').all(pid);
const segIdOf = (id) => db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(id).segment_id;

test('D52-04a 多场次章级投影：4 镜 4 段，idx 在章内连续（D55 更正）', () => {
  const { p, ch, sceneA, sceneB, ids } = mkChapter();
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r.scenes, 2);
  assert.equal(r.created, 4);
  assert.equal(r.units.length, 4);
  assert.deepEqual(r.perScene.map((x) => x.scene_uid), [sceneA, sceneB]);
  // D55-04 更正：原来这里写的是「每个场次各自从 idx=1 起」（[1,1,2,2]），那是**实现现状**、
  // 不是需求 —— 章内 idx 重复会让 `Shots.list`（ORDER BY idx）与成片在跨场次时交错，
  // 顺序退化成"数据库返回顺序"（PG55-04 实测出现 甲/丙/乙/丁）。
  // 现在由章级投影传 idxOffset，`shots.idx` 在章内唯一且单调；段 id 仍按场次内序派生，
  // 所以身份不变（D55-P02 专门验证 id 不因偏移而变）。
  assert.deepEqual(segsOf(p.id).map((s) => Number(s.idx)), [1, 2, 3, 4], '章内 idx 连续且与场次顺序一致');
  assert.ok(ids.every((id) => segIdOf(id)), '所有镜都拿到 segment_id');
});

test('D52-04b 重复调用幂等：created=0 / updated=0', () => {
  const { p, ch } = mkChapter();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.unchanged, 4);
});

test('D52-04c 中途场次失败 ⇒ 整章回滚（前半章也不落库）', () => {
  const { p, ch, ids } = mkChapter();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const before = segsOf(p.id).map((s) => ({ ...s }));
  const beforeSegIds = ids.map(segIdOf);

  // 第二个场次制造候选冲突；第一个场次也改了内容（本来会成功）
  const sceneBSeg = db.prepare(
    "SELECT id FROM shots WHERE project_id = ? AND scene_name = 'S02' ORDER BY idx ASC",
  ).get(p.id).id;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('d52-ch-cand', p.id, sceneBSeg, 0, '/c.mp4', 1, 1, 1, 1);
  db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改后A', ids[0]);
  db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改后B', ids[2]);

  assert.throws(
    () => projectChapterUnits({ projectId: p.id, chapterId: ch.id }),
    (e) => e.code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT',
  );
  assert.deepEqual(segsOf(p.id).map((s) => ({ ...s })), before, '第一场次不得被部分写入');
  assert.deepEqual(ids.map(segIdOf), beforeSegIds, 'segment_id 也不得部分回写');
});

test('D52-04d 未分场镜头 ⇒ 整章拒绝（否则 sceneUid="" 会把整章重复投影）', () => {
  const { p, ch, ids } = mkChapter();
  insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: '',
    shot_no: 99, global_no: 99, visual_content: '无场次', story_duration: 2,
  });
  assert.throws(
    () => projectChapterUnits({ projectId: p.id, chapterId: ch.id }),
    (e) => e.code === 'CHAPTER_HAS_UNSCOPED_SHOTS' && e.detail.unscoped_shots === 1,
  );
  assert.equal(segsOf(p.id).length, 0, '拒绝必须零写入');
  assert.deepEqual(ids.map(segIdOf), ['', '', '', '']);
});

test('D52-04e 投影不产生 shot 审计（A6），章级聚合仍为零', () => {
  const { p, ch } = mkChapter();
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(listChanges(p.id, { entity: 'shot', limit: 200 }).length, 0);
});

test('D52-04f 生产入口：章节 PATCH 路由对结构化项目调用章级投影', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app', 'api', 'projects', '[id]', 'chapters', '[cid]', 'route.js'), 'utf8');
  assert.ok(/projectChapterUnits\s*\(/.test(src), '路由必须调用 projectChapterUnits（H-08 生产入口）');
  assert.ok(/isStructuredSpec\s*\(/.test(src), '必须按 structured_spec 分流，legacy 保持原样');
});

test('D52-04g 投影只在 txProject 内运行（外部直接调用也自带项目锁）', () => {
  const { p, ch } = mkChapter();
  // 不需要外部事务：入口自己开门；也不允许在普通 tx() 内调用（txProject 会拒绝）
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r.created, 4);
  assert.throws(
    () => core.tx(() => projectChapterUnits({ projectId: p.id, chapterId: ch.id })),
    (e) => e.code === 'TX_MUST_BE_IMMEDIATE',
  );
});
