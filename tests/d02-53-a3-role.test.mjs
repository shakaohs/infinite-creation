// D53-04：A3 `shot_assets` 按 role 增量更新（D53-DEC-02）
//
// 语义（写死）：
//   · 请求未出现的 role ⇒ 原绑定保持；
//   · 出现的 role ⇒ 该 role 集合以本次提交为准；空数组 = 清空该 role；
//   · 不是"逐条追加"；同一 role 内仍是集合更新；
//   · 差集审计照旧：只有真实变化的行产生日志，未提交 role 绝不记成删除。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d53-a3-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import('../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, listChanges, setStructuredSpec } = core;
const { insertStoryShot } = await import('../lib/core/render/global-no.js');
const { writeShotAssets } = await import('../lib/core/render/shot-assets.js');

const db = getDb();
let seq = 0;

function mk() {
  seq += 1;
  const p = Projects.create({ name: 'D53-A3-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  core.upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  const A = Assets.create(p.id, { category: 'character', name: '甲-' + seq });
  const B = Assets.create(p.id, { category: 'character', name: '乙-' + seq });
  const P1 = Assets.create(p.id, { category: 'prop', name: '输液架-' + seq });
  const P2 = Assets.create(p.id, { category: 'prop', name: '病历-' + seq });
  const V1 = Assets.create(p.id, { category: 'voice', name: '低沉-' + seq });
  const V2 = Assets.create(p.id, { category: 'voice', name: '清亮-' + seq });
  const ss = insertStoryShot({
    project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: 'scn-' + seq,
    shot_no: 1, global_no: 1, visual_content: 'v', story_duration: 4,
  });
  return { p, ch, scene, A, B, P1, P2, V1, V2, ss, shotId: ss.id };
}

const rows = (shotId) => db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ? ORDER BY role, order_no').all(shotId)
  .map((r) => `${r.role}:${r.asset_id}`).sort();
const assetLogs = (pid) => listChanges(pid, { entity: 'shot_asset', limit: 200 });

test('D53-A3-01 只更新 voice：character / prop 原样保留', () => {
  const { p, A, B, P1, P2, V1, V2, shotId } = mk();
  writeShotAssets({
    projectId: p.id, shotId, sceneKey: 'S01',
    input: { characters: [{ asset_id: A.id }, { asset_id: B.id }], props: [{ asset_id: P1.id }, { asset_id: P2.id }], voices: [{ asset_id: V1.id }] },
  });
  const r = writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { voices: [{ asset_id: V2.id }] } });
  assert.deepEqual(rows(shotId), [
    `character:${A.id}`, `character:${B.id}`, `prop:${P1.id}`, `prop:${P2.id}`, `voice:${V2.id}`,
  ].sort());
  assert.deepEqual(r.roles, ['voice']);
  assert.deepEqual(r.voice_ids, [V2.id]);
});

test('D53-A3-02 只更新 character：voice / prop 原样保留', () => {
  const { p, A, B, P1, V1, shotId } = mk();
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { props: [{ asset_id: P1.id }], voices: [{ asset_id: V1.id }] } });
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: A.id }, { asset_id: B.id }] } });
  assert.deepEqual(rows(shotId), [`character:${A.id}`, `character:${B.id}`, `prop:${P1.id}`, `voice:${V1.id}`].sort());
});

test('D53-A3-03 显式空数组只清空指定 role', () => {
  const { p, A, P1, V1, shotId } = mk();
  writeShotAssets({
    projectId: p.id, shotId, sceneKey: 'S01',
    input: { characters: [{ asset_id: A.id }], props: [{ asset_id: P1.id }], voices: [{ asset_id: V1.id }] },
  });
  const r = writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { voices: [] } });
  assert.deepEqual(rows(shotId), [`character:${A.id}`, `prop:${P1.id}`].sort());
  assert.deepEqual(r.voice_ids, [], 'voice_ids 派生列随之为空');
});

test('D53-A3-04 多 role 同时更新', () => {
  const { p, A, P1, V1, V2, shotId } = mk();
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: A.id }], props: [{ asset_id: P1.id }] } });
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { props: [], voices: [{ asset_id: V1.id }, { asset_id: V2.id }] } });
  assert.deepEqual(rows(shotId), [`character:${A.id}`, `voice:${V1.id}`, `voice:${V2.id}`].sort());
});

test('D53-A3-05 完全幂等提交：零审计、绑定不变', () => {
  const { p, A, P1, shotId } = mk();
  const input = { characters: [{ asset_id: A.id }], props: [{ asset_id: P1.id }] };
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input });
  const before = rows(shotId);
  const logs = assetLogs(p.id).length;
  const r = writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input });
  assert.deepEqual(rows(shotId), before);
  assert.equal(assetLogs(p.id).length, logs, '同内容重写不得产生差集日志');
  assert.deepEqual(r.audit, { added: 0, removed: 0, changed: 0 });
});

test('D53-A3-06 非法 role 拒绝（music 不进 shot_assets）', () => {
  const { p, shotId } = mk();
  assert.throws(
    () => writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { assets: [{ role: 'music', asset_id: 'x' }] } }),
    (e) => e.code === 'ASSET_ROLE_INVALID',
  );
  assert.deepEqual(rows(shotId), []);
});

test('D53-A3-07 不存在的 asset_id 拒绝', () => {
  const { p, shotId } = mk();
  assert.throws(
    () => writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: 'no-such-asset' }] } }),
    (e) => e.code === 'ASSET_NOT_FOUND',
  );
  assert.deepEqual(rows(shotId), []);
});

test('D53-A3-08 跨项目资产引用拒绝', () => {
  const { p, shotId } = mk();
  const other = Projects.create({ name: 'D53-A3-other' });
  const alien = Assets.create(other.id, { category: 'character', name: '外人' });
  assert.throws(
    () => writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: alien.id }] } }),
    (e) => e.code === 'ASSET_NOT_IN_PROJECT',
  );
  assert.deepEqual(rows(shotId), []);
});

test('D53-A3-09 中途失败无部分写入（合法+非法混合）', () => {
  const { p, A, P1, shotId } = mk();
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { props: [{ asset_id: P1.id }] } });
  const before = rows(shotId);
  const logs = assetLogs(p.id).length;
  assert.throws(
    () => writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: A.id }, { asset_id: 'ghost' }] } }),
    (e) => e.code === 'ASSET_NOT_FOUND',
  );
  assert.deepEqual(rows(shotId), before, '校验失败不得先写一部分');
  assert.equal(assetLogs(p.id).length, logs, '失败不得留审计');
});

test('D53-A3-10 审计差集与最终数据一致：只记该 role 的增删', () => {
  const { p, A, P1, V1, V2, shotId } = mk();
  writeShotAssets({
    projectId: p.id, shotId, sceneKey: 'S01',
    input: { characters: [{ asset_id: A.id }], props: [{ asset_id: P1.id }], voices: [{ asset_id: V1.id }] },
  });
  const base = assetLogs(p.id).length;
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { voices: [{ asset_id: V2.id }] } });
  const added = assetLogs(p.id).slice(0, assetLogs(p.id).length - base);
  assert.equal(added.filter((l) => l.action === 'create').length, 1, '新增 1 条 voice');
  assert.equal(added.filter((l) => l.action === 'delete').length, 1, '删除 1 条旧 voice');
  assert.equal(added.filter((l) => l.action === 'update').length, 0);
  // 未提交 role 的绑定既没被删也没被重建
  assert.ok(added.every((l) => JSON.parse(l.entity_id)[1] === 'voice'), '日志只涉及 voice');
});

test('D53-A3-11 同一 role 内重复引用拒绝', () => {
  const { p, A, shotId } = mk();
  assert.throws(
    () => writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: A.id }, { asset_id: A.id }] } }),
    (e) => e.code === 'ASSET_DUPLICATE',
  );
});

test('D53-A3-12 form A 支持 name 与 asset_id 混用；未提交 role 保持', () => {
  const { p, A, P1, shotId } = mk();
  writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { props: [{ asset_id: P1.id }] } });
  // 用名称绑定角色（form A 允许字符串）
  const r = writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [A.name] } });
  assert.deepEqual(rows(shotId), [`character:${A.id}`, `prop:${P1.id}`].sort());
  assert.deepEqual(r.roles, ['character']);
});
