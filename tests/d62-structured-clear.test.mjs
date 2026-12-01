// D02-62 修复回归：结构化项目「重新生成本章分镜」不再撞 legacy 删除保护
//
// 故障原文：任务失败：生成流水线 —
//   结构化项目不接受 Shots.remove：删镜走 Stage 3，删空段走投影专用删除路径
//
// 根因：`regenerate?mode=full` 的清空动作走的是 legacy `Shots.remove`（删 generation segment 行），
// 结构化项目上被硬拒。正确做法是删 `story_shots`（创作镜），段交给投影收拾。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-clear-'));
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);

function mk({ structured = true } = {}) {
  const p = core.createUserProject({ name: 'clear-' + Math.random().toString(16).slice(2, 8) });
  core.setStructuredSpec(p.id, structured);
  const ch0 = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch0.id, { title: '第1章 · 门口', script: '可可推门进来。' });
  const ch = core.Chapters.get(ch0.id);
  core.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const mkShot = (v, n) => core.createStructuredShot({
    projectId: p.id, chapterId: ch.id, chapterTitle: ch.title,
    sceneKey: 'S01', sceneUid: 'sc_1', patch: { visual: v, duration: 3 },
  });
  return { p, ch, mkShot };
}

test('结构化项目：legacy Shots.remove 被拒（这就是故障来源，保留该保护）', () => {
  const { p, mkShot } = mk();
  mkShot('镜1', 1);
  const seg = core.Shots.list(p.id)[0];
  assert.ok(seg, '应有一个生成段');
  // 显式给 writer（生产路径由 legacyShotWrite 提供），否则先撞 writer 校验，测不到目标保护
  assert.throws(() => core.Shots.remove(seg.id, { writer: 'creative' }), (e) => e.code === 'STRUCTURED_LEGACY_WRITE_FORBIDDEN');
});

test('clearChapterShots：删创作镜、段由投影收拾、候选不受影响', () => {
  const { p, ch, mkShot } = mk();
  mkShot('镜1', 1);
  mkShot('镜2', 2);
  assert.equal(core.listAuthoritativeShots(p.id).length, 2);
  const segsBefore = core.Shots.list(p.id).length;
  assert.equal(segsBefore, 2);

  const r = core.clearChapterShots({ projectId: p.id, chapterId: ch.id });
  assert.equal(r.deleted, 2);
  assert.equal(core.listAuthoritativeShots(p.id).length, 0, '创作镜应清空');
  // 删空段走投影专用删除路径：清完不该在库里留一堆 0 镜空段
  assert.equal(core.Shots.list(p.id).length, 0, '段应由投影清掉');
});

test('clearChapterShots：空章节不报错，返回 deleted=0', () => {
  const { p, ch } = mk();
  const r = core.clearChapterShots({ projectId: p.id, chapterId: ch.id });
  assert.equal(r.deleted, 0);
  assert.equal(r.projection, null);
});

test('clearChapterShots：候选保护整批拒绝，不会删一半', () => {
  const { p, ch, mkShot } = mk();
  mkShot('镜1', 1);
  mkShot('镜2', 2);
  const seg = core.Shots.list(p.id).sort((a, b) => a.idx - b.idx)[0];
  // 直接插一条候选（模拟真实生成产物）：段上已有产物时整章清空必须拒绝
  core.getDb().prepare(
    'INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run('cand_1', p.id, seg.id, 0, '/tmp/x.mp4', 1, 0, Date.now(), Date.now());

  assert.throws(
    () => core.clearChapterShots({ projectId: p.id, chapterId: ch.id }),
    (e) => e.code === 'SEGMENT_HAS_RENDER_CANDIDATES',
  );
  assert.equal(core.listAuthoritativeShots(p.id).length, 2, '被拒时一镜都不能少');
  assert.equal(core.Shots.list(p.id).length, 2, '段也不能少');
});

test('legacy 项目：Shots.remove 仍然可用（没有被新分派误伤）', () => {
  const p = core.createUserProject({ name: 'legacy-' + Date.now() });
  // 新建用户项目默认结构化（structured_spec=1），这里显式切成 legacy 才能测旧链路
  core.setStructuredSpec(p.id, false);
  const ch = core.Chapters.list(p.id)[0];
  const s = core.Shots.create(p.id, { chapter: ch.title, idx: 1, visual: '旧链路镜' }, { writer: 'creative' });
  assert.ok(s && s.id);
  core.Shots.remove(s.id, { writer: 'creative' });
  assert.equal(core.Shots.list(p.id).length, 0);
});
