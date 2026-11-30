// D02-55 · 投影顺序与段身份（多场次 / 多章节）
//
// 这一组是 D55-04 的实测：多场次章节的 `shots.idx` 必须**章内连续**（否则 ORDER BY idx 会交错），
// 同时段 id 不能因为编号偏移而改变（换了 id 就等于把已有候选打成孤儿）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55-proj-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates } = core;
const { projectChapterUnits, projectSceneUnits } = await import('../lib/core/render/project-units.js');

const db = getDb();
let seq = 0;

const segsOf = (pid) => db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY idx').all(pid);
const segsOfCh = (pid, chTitle) => db.prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx').all(pid, chTitle);
const rowsOf = (pid, cid) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no').all(pid, cid);
const shot = (pid, cid, no) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? AND shot_no = ?').get(pid, cid, no);

function mk({ scenes = ['S01'], chapter2 = false } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd55-proj-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const keys = [];
  for (const key of scenes) {
    const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-' + seq });
    upsertSceneStates(p.id, ch, [{ scene_key: key, scene_id: a.id }]);
    keys.push(key);
  }
  let ch2 = null;
  if (chapter2) {
    ch2 = Chapters.create(p.id, { title: '第2章' });
    upsertSceneStates(p.id, ch2, [{ scene_key: scenes[0], scene_id: Assets.list(p.id, 'scene')[0].id }]);
  }
  return { p, ch, ch2, keys };
}

/** 直接插镜（绕开导入，专测投影） */
function addShot(pid, cid, { no, sceneKey, sceneUid, visual, dur = 3 }) {
  return db.prepare(
    'INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(`ss-${pid}-${cid}-${no}`, pid, cid, sceneKey, sceneUid, no, no, visual, dur, 'manual', 1, 1);
}

function sceneUidOf(pid, key) {
  return db.prepare('SELECT id FROM scene_states WHERE project_id = ? AND scene_key = ?').get(pid, key).id;
}

test('D55-P01 多场次：idx 章内连续 [1..4]，段序 = 镜序（不再按场次各自从 1 起）', () => {
  const { p, ch, keys } = mk({ scenes: ['S01', 'S02'] });
  addShot(p.id, ch.id, { no: 1, sceneKey: 'S01', sceneUid: sceneUidOf(p.id, keys[0]), visual: '甲' });
  addShot(p.id, ch.id, { no: 2, sceneKey: 'S01', sceneUid: sceneUidOf(p.id, keys[0]), visual: '乙' });
  addShot(p.id, ch.id, { no: 3, sceneKey: 'S02', sceneUid: sceneUidOf(p.id, keys[1]), visual: '丙' });
  addShot(p.id, ch.id, { no: 4, sceneKey: 'S02', sceneUid: sceneUidOf(p.id, keys[1]), visual: '丁' });

  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segs = segsOf(p.id);
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2, 3, 4]);
  assert.deepEqual(segs.map((s) => s.visual), ['甲', '乙', '丙', '丁'], 'ORDER BY idx 必须等于叙事顺序');
  assert.deepEqual(segs.map((s) => s.scene_name), ['S01', 'S01', 'S02', 'S02']);
});

test('D55-P02 段身份不受编号偏移影响：单场投影与章级投影得到同一个段 id', () => {
  const { p, ch, keys } = mk({ scenes: ['S01', 'S02'] });
  const uidA = sceneUidOf(p.id, keys[0]);
  const uidB = sceneUidOf(p.id, keys[1]);
  addShot(p.id, ch.id, { no: 1, sceneKey: 'S01', sceneUid: uidA, visual: '甲' });
  addShot(p.id, ch.id, { no: 2, sceneKey: 'S02', sceneUid: uidB, visual: '丙' });

  // 先单独投第二场次（偏移 0）
  const only = projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: uidB });
  const idBAlone = only.units[0].segment_id;

  // 再跑整章（第二场次带偏移 1）
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const row = shot(p.id, ch.id, 2);
  assert.equal(row.segment_id, idBAlone, '段 id 由「场次 + 场次内序」派生，不应因章内偏移改变');
  const segB = db.prepare('SELECT * FROM shots WHERE id = ?').get(idBAlone);
  assert.equal(Number(segB.idx), 2, '但落库序号是章内序（1 后面的 2）');
  assert.equal(segsOf(p.id).length, 2, '不得因为换编号而多建段');
});

test('D55-P03 章级重复投影幂等：idx 不变、段数不变、created=0', () => {
  const { p, ch, keys } = mk({ scenes: ['S01', 'S02'] });
  addShot(p.id, ch.id, { no: 1, sceneKey: 'S01', sceneUid: sceneUidOf(p.id, keys[0]), visual: '甲' });
  addShot(p.id, ch.id, { no: 2, sceneKey: 'S02', sceneUid: sceneUidOf(p.id, keys[1]), visual: '乙' });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const before = segsOf(p.id).map((s) => ({ ...s }));
  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.unchanged, 2);
  assert.deepEqual(segsOf(p.id).map((s) => ({ ...s })), before);
});

test('D55-P04 多章节：各章 idx 各自从 1 起，互不影响', () => {
  const { p, ch, ch2, keys } = mk({ scenes: ['S01'], chapter2: true });
  const uid = sceneUidOf(p.id, keys[0]);
  addShot(p.id, ch.id, { no: 1, sceneKey: 'S01', sceneUid: uid, visual: '一章甲' });
  addShot(p.id, ch.id, { no: 2, sceneKey: 'S01', sceneUid: uid, visual: '一章乙' });
  db.prepare('INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss-ch2-1', p.id, ch2.id, 'S01', uid, 1, 3, '二章甲', 3, 'manual', 1, 1);

  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  projectChapterUnits({ projectId: p.id, chapterId: ch2.id });

  assert.deepEqual(segsOfCh(p.id, ch.title).map((s) => Number(s.idx)), [1, 2]);
  assert.deepEqual(segsOfCh(p.id, ch2.title).map((s) => Number(s.idx)), [1], '新章重新从 1 起');
  assert.deepEqual(segsOfCh(p.id, ch2.title).map((s) => s.visual), ['二章甲']);
});

test('D55-P05 场次镜被删空：章级投影不清理 0 镜段（已登记边界），场次级清理后序号前移且身份不变', () => {
  const { p, ch, keys } = mk({ scenes: ['S01', 'S02'] });
  const uidA = sceneUidOf(p.id, keys[0]);
  const uidB = sceneUidOf(p.id, keys[1]);
  addShot(p.id, ch.id, { no: 1, sceneKey: 'S01', sceneUid: uidA, visual: '甲' });
  addShot(p.id, ch.id, { no: 2, sceneKey: 'S02', sceneUid: uidB, visual: '乙' });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const idA = shot(p.id, ch.id, 1).segment_id;
  const idB = shot(p.id, ch.id, 2).segment_id;

  // 直接删掉第一场次的镜（模拟"该场次被清空"）
  db.prepare('DELETE FROM story_shots WHERE project_id = ? AND chapter_id = ? AND shot_no = 1').run(p.id, ch.id);

  // ① 章级投影：**不会**清理 0 镜场次的旧段 —— 这是 D52-04 文档里写明的边界
  //    （章级按"存在的场次"遍历，没有镜的场次根本不会被访问到）。
  //    这里把它作为**已登记行为**固定下来，而不是假装它被清理了。
  const r1 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r1.deleted.length, 0, '章级投影不删 0 镜场次的段（已知边界）');
  const orphan = db.prepare('SELECT * FROM shots WHERE id = ?').get(idA);
  assert.ok(orphan, '旧段仍在（它有可能是候选的宿主，不能被静默删除）');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE segment_id = ?').get(idA).n, 0, '它已经没有任何镜归属');
  // D55-R1：遗留段必须让出独占 idx —— 章内不允许两条段共用一个序号
  {
    const idxs = segsOf(p.id).map((x) => Number(x.idx));
    assert.equal(new Set(idxs).size, idxs.length, '章内 idx 必须唯一，实际=' + idxs.join(','));
    assert.equal(Number(orphan.idx), 2, '遗留段被排到有效段之后');
  }
  // 活着的段身份不变，序号按当前场次顺序重排为 1
  assert.equal(shot(p.id, ch.id, 2).segment_id, idB, '段身份不变（只是 idx 变了）');
  assert.equal(Number(db.prepare('SELECT idx FROM shots WHERE id = ?').get(idB).idx), 1);

  // ② 回到**场次级**投影才是清理 0 镜段的正确入口（同一个 txProject 内、按 idx 派生范围）
  const r2 = projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: uidA });
  assert.deepEqual(db.prepare('SELECT id FROM shots WHERE id = ?').get(idA), undefined, '场次级清理掉了 0 镜段');
  assert.equal(shot(p.id, ch.id, 2).segment_id, idB, '清理别的场次不影响本段身份');
  assert.equal(Number(db.prepare('SELECT idx FROM shots WHERE id = ?').get(idB).idx), 1);
  void r2;
});
