#!/usr/bin/env node
// D53 · PostgreSQL 专项：删章锁与候选保护 / 运行追踪时序 / A3 role 增量 / Agent 接线 / HTTP 入口
//
// 八项：
//   PG53-01 结构化删章有候选 ⇒ CHAPTER_HAS_RENDER_CANDIDATES，零变化
//   PG53-02 结构化删章无候选 ⇒ 完整级联（在 txProject 内）
//   PG53-03 运行追踪：章级成功=1 条、失败=0 条（提交后才输出）
//   PG53-04 A3 只提交 voice ⇒ character/prop 保留
//   PG53-05 A3 跨项目资产 ⇒ ASSET_NOT_IN_PROJECT
//   PG53-06 Agent set_storyboard 写 shot_assets；update_shot 只带 voice 保留角色
//   PG53-07 HTTP 入口（真实 Next 路由 handler）：删章有候选 ⇒ 409
//   PG53-08 legacy 删章仍可用（库级 tx，不受结构化保护影响）
//
// 安全前置：只连 infinite_creation_test。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
if (!process.env.IC_DATA_DIR) process.env.IC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d53-pg-'));

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const core = await import('../../lib/core/index.js');
const { createToolRuntime, runTool } = await import('../../lib/agent/tools.js');
const { getDb, Projects, Chapters, Assets, Shots, listChanges, setStructuredSpec } = core;
const { insertStoryShot } = await import('../../lib/core/render/global-no.js');
const { projectChapterUnits } = await import('../../lib/core/render/project-units.js');
const { writeShotAssets } = await import('../../lib/core/render/shot-assets.js');

const db = getDb();
const num = (v) => Number(v);
let seq = 0;

const H3_REFS = ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md'];
function ctxOf(pid) {
  const ctx = createToolRuntime({ projectId: pid });
  for (const r of H3_REFS) ctx.loadedRefs.add('forest-laoli-h3/' + r);
  return ctx;
}
const plan = () => ({
  chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M2', seam: 'hard_cut',
  anchors: { positions: ['甲：病床右侧'], directions: ['窗在画左'] },
  beats: [{ emotion: '紧张', type: '紧张上升', intensity: 6, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' }],
});

function mk({ scenes = 2, perScene = 1 } = {}) {
  seq += 1;
  const p = Projects.create({ name: 'd53-pg-' + Date.now() + '-' + seq });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const scene = Assets.create(p.id, { category: 'scene', name: '病房-' + seq });
  core.upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);
  const heroA = Assets.create(p.id, { category: 'character', name: '甲-' + seq });
  const heroB = Assets.create(p.id, { category: 'character', name: '乙-' + seq });
  const prop = Assets.create(p.id, { category: 'prop', name: '道具-' + seq });
  const voice = Assets.create(p.id, { category: 'voice', name: '音色-' + seq });
  const ids = [];
  let g = 0;
  for (let s = 1; s <= scenes; s++) {
    for (let i = 1; i <= perScene; i++) {
      g += 1;
      const r = insertStoryShot({
        project_id: p.id, chapter_id: ch.id, scene_key: 'S0' + s, scene_uid: 'scn-' + seq + '-' + s,
        shot_no: g, global_no: g, visual_content: `画面${g}`, story_duration: 3,
      });
      ids.push(r.id);
    }
  }
  return { p, ch, heroA, heroB, prop, voice, ids, scene };
}

const counts = (pid, chId) => ({
  chapters: num(db.prepare('SELECT COUNT(*) AS n FROM chapters WHERE id = ?').get(chId).n),
  ss: num(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE chapter_id = ?').get(chId).n),
  segs: num(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(pid).n),
  cands: num(db.prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE project_id = ?').get(pid).n),
  logs: listChanges(pid, { limit: 500 }).length,
});

function captureLogs() {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { lines.push(a.map(String).join(' ')); };
  return { restore: () => { console.log = orig; }, traces: () => lines.filter((l) => l.includes('投影段归属变更')) };
}

function main() {
  log('=== D53 · PostgreSQL 专项 ===');

  // 01 删章有候选
  {
    const { p, ch } = mk();
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
    const seg = db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY idx').get(p.id).id;
    db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('d53-pg-c1', p.id, seg, 0, '/c.mp4', 1, 1, 1, 1);
    const before = counts(p.id, ch.id);
    let code = '';
    try { Chapters.remove(ch.id); } catch (e) { code = e.code; }
    record('PG53-01', '结构化删章有候选 ⇒ 拒绝且零变化',
      code === 'CHAPTER_HAS_RENDER_CANDIDATES' && JSON.stringify(counts(p.id, ch.id)) === JSON.stringify(before),
      `code=${code}`);
    Projects.remove(p.id);
  }

  // 02 删章无候选
  {
    const { p, ch } = mk();
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
    const before = counts(p.id, ch.id);
    let ok = false; let detail = '';
    try {
      Chapters.remove(ch.id);
      const after = counts(p.id, ch.id);
      ok = after.chapters === 0 && after.ss === 0 && after.segs === 0 && after.logs > before.logs;
      detail = `after=${JSON.stringify(after)}`;
    } catch (e) { detail = 'err=' + e.code; }
    record('PG53-02', '结构化删章无候选 ⇒ 完整级联', ok, detail);
    Projects.remove(p.id);
  }

  // 03 运行追踪时序
  {
    const { p, ch, ids } = mk({ scenes: 2, perScene: 1 });
    const cap1 = captureLogs();
    try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } finally { cap1.restore(); }
    const okSuccess = cap1.traces().length === 1;

    const segB = db.prepare("SELECT id FROM shots WHERE project_id = ? AND scene_name = 'S02'").get(p.id).id;
    db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('d53-pg-c3', p.id, segB, 0, '/c3.mp4', 1, 1, 1, 1);
    db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改B', ids[1]);
    const cap2 = captureLogs();
    let code = '';
    try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } catch (e) { code = e.code; } finally { cap2.restore(); }
    record('PG53-03', '运行追踪只在提交后输出（成功 1 条 / 失败 0 条）',
      okSuccess && code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT' && cap2.traces().length === 0,
      `success=${cap1.traces().length} failCode=${code} failLogs=${cap2.traces().length}`);
    Projects.remove(p.id);
  }

  // 04/05 A3 role 增量 + 跨项目
  {
    const { p, heroA, prop, voice, ids } = mk({ scenes: 1, perScene: 1 });
    const shotId = ids[0];
    writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: heroA.id }], props: [{ asset_id: prop.id }] } });
    writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { voices: [{ asset_id: voice.id }] } });
    const roles = db.prepare('SELECT role FROM shot_assets WHERE shot_id = ? ORDER BY role').all(shotId).map((r) => r.role);
    record('PG53-04', 'A3 只提交 voice ⇒ character/prop 保留',
      JSON.stringify(roles) === JSON.stringify(['character', 'prop', 'voice']), `roles=${roles.join(',')}`);

    const other = Projects.create({ name: 'd53-pg-other-' + Date.now() });
    const alien = Assets.create(other.id, { category: 'character', name: '外人' });
    let code = '';
    try { writeShotAssets({ projectId: p.id, shotId, sceneKey: 'S01', input: { characters: [{ asset_id: alien.id }] } }); } catch (e) { code = e.code; }
    record('PG53-05', 'A3 跨项目资产 ⇒ ASSET_NOT_IN_PROJECT', code === 'ASSET_NOT_IN_PROJECT', `code=${code}`);
    Projects.remove(other.id);
    Projects.remove(p.id);
  }

  // 06 Agent set_storyboard + update_shot
  (async () => {
    {
      const { p, ch, heroA, voice } = mk({ scenes: 1, perScene: 0 });
      const ctx = ctxOf(p.id);
      await runTool(ctx, 'set_storyboard_plan', plan());
      await runTool(ctx, 'set_storyboard', {
        chapter: '第1章',
        shots: [{ idx: 1, scene_name: 'S01', visual: '病房', camera: '中景，正面平视', duration: 4, characters: [heroA.name] }],
      });
      const ss = db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no').get(p.id);
      const bound = db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ?').all(ss.id);
      projectChapterUnits({ projectId: p.id, chapterId: ch.id });
      const segId = db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(ss.id).segment_id;
      await runTool(ctxOf(p.id), 'update_shot', { shot_id: segId, story_shot_id: ss.id, audio_ids: [voice.id] });
      const after = db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ?').all(ss.id);
      record('PG53-06', 'Agent：set_storyboard 写资产；update_shot 只带 voice 保留角色',
        bound.some((b) => b.role === 'character' && b.asset_id === heroA.id)
        && after.some((b) => b.role === 'character' && b.asset_id === heroA.id)
        && after.some((b) => b.role === 'voice' && b.asset_id === voice.id),
        `before=${bound.length} after=${after.length}`);
      Projects.remove(p.id);
    }

    // 07 HTTP 入口（真实路由 handler，子进程里连同一个 PG）
    {
      const { p, ch } = mk();
      projectChapterUnits({ projectId: p.id, chapterId: ch.id });
      const seg = db.prepare('SELECT id FROM shots WHERE project_id = ? ORDER BY idx').get(p.id).id;
      db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('d53-pg-c7', p.id, seg, 0, '/c7.mp4', 1, 1, 1, 1);
      const job = {
        routePath: pathToFileURL(path.join(ROOT, 'app', 'api', 'projects', '[id]', 'chapters', '[cid]', 'route.js')).href,
        method: 'DELETE',
        url: 'http://localhost/api/projects/' + p.id + '/chapters/' + ch.id,
        params: { id: p.id, cid: ch.id },
      };
      const r = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'helpers', 'route-runner.mjs')], {
        cwd: ROOT,
        env: { ...process.env, IC_ROUTE_JOB: JSON.stringify(job) },
        encoding: 'utf8',
      });
      const line = String(r.stdout || '').split('\n').reverse().find((l) => l.startsWith('__ROUTE_RESULT__ '));
      const out = line ? JSON.parse(line.slice('__ROUTE_RESULT__ '.length)) : { status: 0 };
      record('PG53-07', 'HTTP 入口（真实路由）：删章有候选 ⇒ 409',
        out.status === 409 && out.body && out.body.code === 'CHAPTER_HAS_RENDER_CANDIDATES',
        `status=${out.status} err=${String(r.stderr || '').slice(0, 200)}`);
      Projects.remove(p.id);
    }

    // 08 legacy 删章
    {
      const p = Projects.create({ name: 'd53-pg-legacy-' + Date.now() });
      const ch = Chapters.list(p.id)[0];
      const s = Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
      let ok = false; let detail = '';
      try { Chapters.remove(ch.id); ok = Shots.get(s.id) === null; detail = 'removed'; } catch (e) { detail = 'err=' + e.code; }
      record('PG53-08', 'legacy 删章仍可用（不受结构化保护影响）', ok, detail);
      Projects.remove(p.id);
    }

    const pass = results.filter((r) => r.ok).length;
    const fail = results.length - pass;
    log('');
    log(`D53-PG-RESULT ${JSON.stringify({ dialect: db.dialect, total: results.length, pass, fail, ok: fail === 0, cases: results.map((r) => ({ id: r.id, ok: r.ok })) })}`);
    process.exit(fail === 0 ? 0 : 1);
  })().catch((e) => {
    log('脚本异常：' + (e && e.message ? e.message : String(e)));
    if (e && e.stack) log(e.stack.split('\n').slice(0, 8).join('\n'));
    log(`D53-PG-RESULT ${JSON.stringify({ ok: false, error: String(e && e.message || e), cases: results })}`);
    process.exit(1);
  });
}

main();
