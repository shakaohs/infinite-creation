// D02-55-R1 · 章级投影「遗留段」章内段序唯一（SQLite）
//
// 背景：章级投影只遍历「还有镜的场次」，被清空的场次不会被访问 ⇒ 它的旧段停在原 idx 上，
// 而有效段 idx 从 1 重排 ⇒ 章内出现重复 idx，`listInNarrativeOrder`（章序 → idx）只能退化到
// 数据库返回顺序。本轮把遗留段统一排到有效段之后（只改 idx，不动 id / 归属 / 候选）。
//
// 覆盖任务书 A~G：清空首场次 / 清空中间场次 / 有候选 / 无候选 / 场次恢复 / 重复投影 / 多章节隔离。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d55r1-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges } = core;
const { projectChapterUnits } = await import('../lib/core/render/project-units.js');

const db = getDb();
let seq = 0;

const segsOfCh = (pid, title) => db.prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ? ORDER BY idx ASC, id ASC').all(pid, title);
const segById = (id) => db.prepare('SELECT * FROM shots WHERE id = ?').get(id);
const shotRow = (pid, cid, no) => db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? AND shot_no = ?').get(pid, cid, no);
const uidOf = (pid, key) => db.prepare('SELECT id FROM scene_states WHERE project_id = ? AND scene_key = ?').get(pid, key).id;

/** 章内 idx 必须唯一（这是本轮的核心断言） */
function assertUniqueIdx(pid, title) {
  const segs = segsOfCh(pid, title);
  const idxs = segs.map((s) => Number(s.idx));
  assert.equal(new Set(idxs).size, idxs.length, `章内 idx 出现重复：${idxs.join(',')}`);
  assert.deepEqual(idxs, idxs.slice().sort((a, b) => a - b), 'idx 必须已按升序落库');
  return segs;
}

function mk({ scenes = ['S01'], chapters = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd55r1-' + seq });
  setStructuredSpec(p.id, true);
  const list = Chapters.list(p.id);
  const ch = list[0];
  for (const key of scenes) {
    const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-' + seq });
    upsertSceneStates(p.id, ch, [{ scene_key: key, scene_id: a.id }]);
  }
  const extra = [];
  for (let i = 1; i < chapters; i += 1) {
    const c = Chapters.create(p.id, { title: '第' + (i + 1) + '章' });
    for (const key of scenes) {
      const a = Assets.create(p.id, { category: 'scene', name: '场-' + key + '-c' + i + '-' + seq });
      upsertSceneStates(p.id, c, [{ scene_key: key, scene_id: a.id }]);
    }
    extra.push(c);
  }
  return { p, ch, extra };
}

let gno = 0;
function addShot(pid, cid, { sceneKey, visual, no }) {
  gno += 1;
  const id = `ss-${pid}-${cid}-${no}`;
  db.prepare(
    'INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, pid, cid, sceneKey, uidOf(pid, sceneKey), no, gno, visual, 3, 'manual', 1, 1);
  return id;
}

const delShot = (id) => db.prepare('DELETE FROM story_shots WHERE id = ?').run(id);

function addCandidate(pid, segId, tag = 'c1') {
  const id = `v-${pid}-${tag}-${Math.random().toString(16).slice(2, 8)}`;
  db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,input_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, pid, segId, 0, '/c-' + tag + '.mp4', 7, 1, 'hash-' + tag, 1, 1);
  return id;
}

// ── A. 清空首场次 ─────────────────────────────────────────────────────────
test('R1-A 清空首场次：旧段保留但被排到有效段之后，章内 idx 唯一', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const a1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章甲', no: 1 });
  const a2 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章乙', no: 2 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '二章甲', no: 3 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '二章乙', no: 4 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segA1 = shotRow(p.id, ch.id, 1).segment_id;
  const segA2 = shotRow(p.id, ch.id, 2).segment_id;

  delShot(a1); delShot(a2);
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs = assertUniqueIdx(p.id, ch.title);
  assert.equal(segs.length, 4, '四条段都在（S01 的两条旧段不得被删）');
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2, 3, 4]);
  // 有效段（S02）排在前面，且顺序 = 镜序
  assert.deepEqual(segs.slice(0, 2).map((s) => s.visual), ['二章甲', '二章乙']);
  assert.deepEqual(segs.slice(0, 2).map((s) => s.scene_name), ['S02', 'S02']);
  // 遗留段（S01）按原相对顺序排在后面，段 id 不变
  assert.deepEqual([segs[2].id, segs[3].id].sort(), [segA1, segA2].sort(), '遗留段 id 必须原样保留');
  assert.deepEqual(segs.slice(2).map((s) => s.visual).sort(), ['一章乙', '一章甲'].sort());
  assert.equal(r.leftovers, 2);
  assert.equal(r.leftover_reindexed.length, 2, '两条遗留段都要回报重排');
  assert.deepEqual(r.leftover_reindexed.map((x) => [x.from, x.to]).sort(), [[1, 3], [2, 4]]);
});

// ── B. 清空中间场次 ───────────────────────────────────────────────────────
test('R1-B 清空中间场次：S03 不与 S02 旧段撞 idx，三场次全部唯一', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02', 'S03'] });
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1 });
  const b1 = addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2 });
  const b2 = addShot(p.id, ch.id, { sceneKey: 'S02', visual: '丙', no: 3 });
  addShot(p.id, ch.id, { sceneKey: 'S03', visual: '丁', no: 4 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segB1 = shotRow(p.id, ch.id, 2).segment_id;
  const segB2 = shotRow(p.id, ch.id, 3).segment_id;

  delShot(b1); delShot(b2);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs = assertUniqueIdx(p.id, ch.title);
  assert.equal(segs.length, 4);
  assert.deepEqual(segs.map((s) => s.visual), ['甲', '丁', '乙', '丙'], '有效段按叙事序在前，遗留段按原序在后');
  assert.deepEqual([segs[2].id, segs[3].id].sort(), [segB1, segB2].sort());
});

// ── C. 有候选的遗留段 ─────────────────────────────────────────────────────
test('R1-C 有候选的遗留段：段与候选完整保留，只调 idx，绝不删段消冲突', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const c1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '旧甲', no: 1 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '新乙', no: 2 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segOld = shotRow(p.id, ch.id, 1).segment_id;
  const candId = addCandidate(p.id, segOld, 'keep');
  const before = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId);

  delShot(c1);
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs = assertUniqueIdx(p.id, ch.title);
  assert.equal(segs.length, 2, '有候选的旧段不得被删除');
  const old = segById(segOld);
  assert.ok(old, '旧段仍在');
  assert.equal(Number(old.idx), 2, '旧段被排到有效段之后');
  assert.equal(old.visual, '旧甲', '旧段内容一字不改');
  const after = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId);
  assert.deepEqual({ ...after }, { ...before }, '候选逐列不变（shot_id / selected / input_hash 全等）');
  assert.equal(r.leftover_reindexed.length, 1);
  assert.equal(r.leftover_reindexed[0].segment_id, segOld);
});

// ── D. 无候选的遗留段 ─────────────────────────────────────────────────────
test('R1-D 无候选的遗留段：章级仍保留（既有边界），但必须让出独占 idx', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const d1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segD = shotRow(p.id, ch.id, 1).segment_id;

  delShot(d1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs = assertUniqueIdx(p.id, ch.title);
  assert.equal(segs.length, 2, '章级投影不清理 0 镜场次的段（D52-04 已登记边界）');
  assert.ok(segs.some((s) => s.id === segD), '无候选也保留（清理入口在场次级）');
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2]);
});

// ── E. 场次恢复 ───────────────────────────────────────────────────────────
test('R1-E 场次恢复：旧段仍在时重新加镜，不复用有候选的历史身份、不覆盖其他场次', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const e1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '旧甲', no: 1 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segOld = shotRow(p.id, ch.id, 1).segment_id;
  const candId = addCandidate(p.id, segOld, 'restore');

  delShot(e1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(Number(segById(segOld).idx), 2, '先成为末尾遗留段');

  // 场次恢复：S01 重新有镜（同场次、同段序 ⇒ 段序 base id 恰好等于旧段 id）
  addShot(p.id, ch.id, { sceneKey: 'S01', visual: '恢复甲', no: 3 });
  const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs = assertUniqueIdx(p.id, ch.title);
  const owner = shotRow(p.id, ch.id, 3);
  assert.notEqual(owner.segment_id, segOld, '旧段还有候选 ⇒ 新内容不得复用它的身份');
  assert.equal(segById(segOld).visual, '旧甲', '旧段内容不得被新镜覆盖');
  const cand = db.prepare('SELECT * FROM shot_videos WHERE id = ?').get(candId);
  assert.equal(cand.shot_id, segOld, '候选仍挂在旧段上');
  assert.equal(Number(cand.selected), 1);
  assert.ok(r.conflicts.length >= 1, '换身份必须显式回报冲突原因');
  assert.deepEqual(segs.map((s) => Number(s.idx)), [1, 2, 3]);

  // 再跑一次必须幂等
  const before = segs.map((s) => ({ ...s }));
  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.leftover_reindexed.length, 0, '已经排好的不用再动');
  assert.deepEqual(segsOfCh(p.id, ch.title).map((s) => ({ ...s })), before);
});

// ── F. 重复投影 ───────────────────────────────────────────────────────────
test('R1-F 重复投影：idx 不漂移、段 id 不变、候选不变、无无意义审计', () => {
  const { p, ch } = mk({ scenes: ['S01', 'S02'] });
  const f1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '甲', no: 1 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '乙', no: 2 });
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  const segF = shotRow(p.id, ch.id, 1).segment_id;
  addCandidate(p.id, segF, 'f');
  delShot(f1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const before = segsOfCh(p.id, ch.title).map((s) => ({ ...s }));
  const candBefore = db.prepare("SELECT * FROM shot_videos WHERE shot_id = ?").all(segF).map((x) => ({ ...x }));
  const logsBefore = listChanges(p.id, { limit: 500 }).length;

  const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.leftover_reindexed.length, 0);
  assert.deepEqual(segsOfCh(p.id, ch.title).map((s) => ({ ...s })), before, 'idx 与内容都不得漂移');
  assert.deepEqual(db.prepare("SELECT * FROM shot_videos WHERE shot_id = ?").all(segF).map((x) => ({ ...x })), candBefore);
  assert.equal(listChanges(p.id, { limit: 500 }).length, logsBefore, '重复投影不得产审计');
});

// ── G. 多章节隔离 ─────────────────────────────────────────────────────────
test('R1-G 多章节隔离：各章段序独立，一章的遗留段不影响另一章', () => {
  const { p, ch, extra } = mk({ scenes: ['S01', 'S02'], chapters: 2 });
  const ch2 = extra[0];
  const g1 = addShot(p.id, ch.id, { sceneKey: 'S01', visual: '一章甲', no: 1 });
  addShot(p.id, ch.id, { sceneKey: 'S02', visual: '一章乙', no: 2 });
  db.prepare('INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss-g2-1', p.id, ch2.id, 'S01', uidOf(p.id, 'S01'), 1, 900, '二章甲', 3, 'manual', 1, 1);
  db.prepare('INSERT INTO story_shots (id,project_id,chapter_id,scene_key,scene_uid,shot_no,global_no,visual_content,story_duration,spec_source,created_at,updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ss-g2-2', p.id, ch2.id, 'S02', uidOf(p.id, 'S02'), 2, 901, '二章乙', 3, 'manual', 1, 1);

  projectChapterUnits({ projectId: p.id, chapterId: ch.id });
  projectChapterUnits({ projectId: p.id, chapterId: ch2.id });
  const ch2Before = segsOfCh(p.id, ch2.title).map((s) => ({ ...s }));

  delShot(g1);
  projectChapterUnits({ projectId: p.id, chapterId: ch.id });

  const segs1 = assertUniqueIdx(p.id, ch.title);
  assert.deepEqual(segs1.map((s) => Number(s.idx)), [1, 2]);
  assert.deepEqual(segsOfCh(p.id, ch2.title).map((s) => ({ ...s })), ch2Before, '另一章的段序与内容一字不动');
  assert.deepEqual(segsOfCh(p.id, ch2.title).map((s) => Number(s.idx)), [1, 2]);
});
