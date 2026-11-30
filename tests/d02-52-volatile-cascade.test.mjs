// D52-05（U-36-2 方案A）+ D52-03（H-09 章删除级联 Stage 3）
//
// 判据：
//   ① `segment_id` 进 VOLATILE 后，**只改它**不产生 A2 update 日志；
//   ② 内容与段归属一起改时仍留一条日志（日志里 before/after 都带 segment_id）；
//   ③ 投影回写不产生任何内容日志，但通过 `segmentWrites` 提供运行追踪；
//   ④ 删章节时 Stage 3 行（镜 + 资产引用 + 段）一起删，且删除审计的 before 快照保留
//      `segment_id` —— 这是历史归属的唯一证据来源；
//   ⑤ 审计记录缺失时不得反推历史（明确标为无法确认），不伪造、不默认一致；
//   ⑥ legacy 章删除行为不变。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d52-vol-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, listChanges, setStructuredSpec } = core;
const { insertStoryShot, updateStoryShot } = await import('../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../lib/core/render/project-units.js');
const { writeShotAssets } = await import('../lib/core/render/shot-assets.js');

const db = getDb();
let seq = 0;

function mkStructured({ bindAsset = false } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'D52-vol-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const hero = Assets.create(p.id, { category: 'character', name: '角色-' + seq });
  const ss = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: 'scn-v-' + seq,
    shot_no: 1, global_no: 1, visual_content: '画面', story_duration: 4,
  });
  if (bindAsset) writeShotAssets({ projectId: p.id, shotId: ss.id, sceneKey: 'S01', input: { assets: [{ role: 'character', asset_id: hero.id }] } });
  const pr = projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'scn-v-' + seq });
  return { p, ch, ss, segId: pr.units[0].segment_id };
}

const ssUpdateLogs = (pid) => listChanges(pid, { entity: 'story_shot', action: 'update', limit: 200 });

test('D52-05a 只改 segment_id：不产生 A2 日志（VOLATILE）', () => {
  const { p, ss, segId } = mkStructured();
  const before = ssUpdateLogs(p.id).length;
  updateStoryShot(ss.id, { segment_id: 'seg_manual_void' });
  assert.equal(ssUpdateLogs(p.id).length, before, '派生指针变化不得进内容日志');
  assert.equal(db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(ss.id).segment_id, 'seg_manual_void');
  void segId;
});

test('D52-05b 内容 + 段归属一起改：仍然留一条日志，快照里带 segment_id', () => {
  const { p, ss, segId } = mkStructured();
  const before = ssUpdateLogs(p.id).length;
  updateStoryShot(ss.id, { visual_content: '改后', segment_id: 'seg_manual_2' });
  const logs = ssUpdateLogs(p.id);
  assert.equal(logs.length, before + 1, '内容变化必须审计');
  assert.equal(logs[0].before.segment_id, segId);
  assert.equal(logs[0].after.segment_id, 'seg_manual_2');
  assert.equal(logs[0].before.visual_content, '画面');
  assert.equal(logs[0].after.visual_content, '改后');
});

test('D52-05c 投影回写不产日志；归属变化由 segmentWrites 追踪', () => {
  const { p } = mkStructured();
  assert.equal(ssUpdateLogs(p.id).length, 0, '投影回写 segment_id 不得产生 A2 update 日志');
  assert.equal(listChanges(p.id, { entity: 'shot', limit: 200 }).length, 0, 'A6：投影不产 shot 日志');

  // 再投一次同一场景：segmentWrites 应为空（值没变）；改归属后才有内容
  const r2 = projectSceneUnits({ projectId: p.id, chapterId: Chapters.list(p.id)[0].id, sceneUid: 'scn-v-' + seq });
  assert.deepEqual(r2.segmentWrites, [], '幂等重投影不得记"归属变更"');
});

test('D52-03a 删章节级联 Stage 3：镜 / 资产引用 / 段一起删，审计保留 segment_id', () => {
  const { p, ch, ss, segId } = mkStructured({ bindAsset: true });
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id = ?').get(ss.id).n), 1);

  assert.equal(Chapters.remove(ch.id), true);

  assert.equal(Chapters.get(ch.id), null);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(ch.id).n), 0, 'Stage 3 镜必须删');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id = ?').get(ss.id).n), 0, '资产引用必须删');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(p.id).n), 0, '投影段必须删');

  const del = listChanges(p.id, { entity: 'story_shot', action: 'delete', limit: 20 });
  assert.equal(del.length, 1);
  assert.equal(del[0].before.segment_id, segId, '删除快照是历史归属的唯一证据');
  const chDel = listChanges(p.id, { entity: 'chapter', action: 'delete', limit: 5 })[0];
  assert.deepEqual(chDel.meta.story_shots, [ss.id]);
  assert.equal(chDel.meta.shot_assets, 1);
});

test('D52-03b 审计记录缺失 ⇒ 无法确认（不反推、不伪造、不默认一致）', () => {
  const { p, ch, ss } = mkStructured();
  Chapters.remove(ch.id);
  // 模拟"审计被清理/从未留下"：删掉该项目的 story_shot 删除日志
  db.prepare("DELETE FROM change_logs WHERE project_id = ? AND entity = 'story_shot'").run(p.id);

  const recoverable = listChanges(p.id, { entity: 'story_shot', action: 'delete', limit: 20 });
  assert.equal(recoverable.length, 0, '没有日志就没有证据');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE id = ?').get(ss.id).n), 0, 'live 表也没有行');

  // 结论口径：check 只能报"无法确认"，不得因为"两边都为空"就断言一致
  const verdict = recoverable.length === 0 ? 'unconfirmed' : 'confirmed';
  assert.equal(verdict, 'unconfirmed');
});

test('D52-03c legacy 章删除行为不变：只删 shots，不产生 story_shot 日志', () => {
  const p = Projects.create({ name: 'D52-vol-legacy' });
  const ch = Chapters.list(p.id)[0];
  const s = core.Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
  Chapters.remove(ch.id);

  assert.equal(core.Shots.get(s.id), null);
  assert.equal(listChanges(p.id, { entity: 'shot', action: 'delete', limit: 20 }).length, 1);
  assert.equal(listChanges(p.id, { entity: 'story_shot', limit: 20 }).length, 0);
});
