#!/usr/bin/env node
// D52 · PostgreSQL 专项（跨库排序 / 回滚保护 / 章级投影 / VOLATILE / 章删除级联）
//
// 七项（逐项 PASS/FAIL）：
//   PG52-01 listChanges 在 PG 可读，且同一 ts 下按 id DESC 稳定排序（F1）
//   PG52-02 结构化项目回滚：logId / force / sinceTs 三入口一律 STRUCTURED_ROLLBACK_FORBIDDEN（F2）
//   PG52-03 legacy 项目回滚仍可用（不被误伤）
//   PG52-04 章级投影：两场次四镜 → 4 段，各自 idx 从 1 起，重复调用幂等
//   PG52-05 章级投影原子性：第二个场次候选冲突 ⇒ 整章零写入
//   PG52-06 VOLATILE：只改 segment_id 不产生 A2 日志（D52-05）
//   PG52-07 章删除级联 Stage 3：镜/资产引用/段清零，删除审计保留 segment_id（H-09）
//
// 安全前置：只连 infinite_creation_test，库名不对立即 exit 2。
// 用法：IC_DB=postgres DATABASE_URL=postgres://…/infinite_creation_test node scripts/verify/tst-d52-pg.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXPECT_DB = 'infinite_creation_test';
const u = (() => { try { return new URL(process.env.DATABASE_URL); } catch { return null; } })();
const dbName = u ? u.pathname.replace(/^\//, '') : '';
if (!u || dbName !== EXPECT_DB) {
  console.log(`[安全事件] 连到的库是 ${dbName || '(未知)'}，不是 ${EXPECT_DB}。立即停止。`);
  process.exit(2);
}
delete process.env.NODE_TEST_CONTEXT;
if (!process.env.IC_DATA_DIR) process.env.IC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d52-pg-'));

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}

const core = await import('../../lib/core/index.js');
const { getDb, Projects, Chapters, Assets, Shots, listChanges, rollbackLogs, setStructuredSpec } = core;
const { insertStoryShot, updateStoryShot } = await import('../../lib/core/render/global-no.js');
const { projectSceneUnits, projectChapterUnits } = await import('../../lib/core/render/project-units.js');
const { writeShotAssets } = await import('../../lib/core/render/shot-assets.js');

const db = getDb();
const num = (v) => Number(v);
const segCount = (pid) => num(db.prepare('SELECT COUNT(*) AS n FROM shots WHERE project_id = ?').get(pid).n);
const ssCount = (pid) => num(db.prepare('SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ?').get(pid).n);

function mkStructured(name, { scenes = 1, shotsPerScene = 1 } = {}) {
  const p = Projects.create({ name });
  setStructuredSpec(p.id, true);
  const ch = Chapters.list(p.id)[0];
  const shotIds = [];
  let g = 0;
  for (let s = 1; s <= scenes; s++) {
    for (let i = 1; i <= shotsPerScene; i++) {
      g += 1;
      const r = insertStoryShot({
        project_id: p.id, chapter_id: ch.id, scene_key: 'S0' + s, scene_uid: name + '-scn' + s,
        shot_no: g, global_no: g, visual_content: `S${s}-画面${i}`, story_duration: 3,
      });
      shotIds.push(r.id);
    }
  }
  return { p, ch, shotIds };
}

async function main() {
  log('=== D52 · PostgreSQL 专项 ===');

  // ── 01 listChanges 可读 + 稳定排序 ───────────────────────────────────
  {
    const p = Projects.create({ name: 'd52-list' });
    const c = Chapters.create(p.id, { title: '第2章', novel: 'v0' });
    Chapters.update(c.id, { novel: 'v1' });
    Chapters.update(c.id, { novel: 'v2' });
    const logs = listChanges(p.id, { entity: 'chapter', limit: 50 });
    const ts = 1700000009000;
    for (const l of logs) db.prepare('UPDATE change_logs SET ts = ? WHERE id = ?').run(ts, l.id);
    const a = listChanges(p.id, { entity: 'chapter', limit: 50 }).map((l) => l.id);
    const b = listChanges(p.id, { entity: 'chapter', limit: 50 }).map((l) => l.id);
    const sorted = [...a].sort((x, y) => (x < y ? 1 : x > y ? -1 : 0));
    record('PG52-01', 'listChanges 在 PG 可读且同一 ts 下按 id DESC 稳定', JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) === JSON.stringify(sorted),
      `count=${a.length} stable=${JSON.stringify(a) === JSON.stringify(b)}`);
    Projects.remove(p.id);
  }

  // ── 02 结构化回滚三入口全拒 ──────────────────────────────────────────
  {
    const { p, ch } = mkStructured('d52-rb', { scenes: 1, shotsPerScene: 1 });
    projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'd52-rb-scn1' });
    const before = { ss: ssCount(p.id), seg: segCount(p.id), logs: listChanges(p.id, { limit: 500 }).length };
    const lg = listChanges(p.id, { limit: 50 })[0];
    const codes = [];
    for (const args of [{ logId: lg.id }, { logId: lg.id, force: true }, { sinceTs: 0, force: true }]) {
      try { rollbackLogs({ projectId: p.id, ...args }); codes.push('NO_THROW'); } catch (e) { codes.push(e.code); }
    }
    const after = { ss: ssCount(p.id), seg: segCount(p.id), logs: listChanges(p.id, { limit: 500 }).length };
    record('PG52-02', '结构化项目回滚：logId/force/sinceTs 三入口全部拒绝且零副作用',
      codes.every((c) => c === 'STRUCTURED_ROLLBACK_FORBIDDEN') && JSON.stringify(before) === JSON.stringify(after),
      `codes=${codes.join(',')} same=${JSON.stringify(before) === JSON.stringify(after)}`);
    Projects.remove(p.id);
  }

  // ── 03 legacy 回滚不受影响 ───────────────────────────────────────────
  {
    const p = Projects.create({ name: 'd52-rb-legacy' });
    const ch = Chapters.list(p.id)[0];
    const shot = Shots.create(p.id, { chapter: ch.title, visual: 'legacy', duration: 4 }, { writer: 'creative' });
    const lg = listChanges(p.id, { entity: 'shot', action: 'create', limit: 10 })[0];
    let ok = false; let detail = '';
    try {
      const r = rollbackLogs({ projectId: p.id, logId: lg.id });
      ok = r.applied.length === 1 && Shots.get(shot.id) === null;
      detail = `applied=${r.applied.length} gone=${Shots.get(shot.id) === null}`;
    } catch (e) { detail = 'err=' + (e.code || e.message); }
    record('PG52-03', 'legacy 项目回滚仍可用', ok, detail);
    Projects.remove(p.id);
  }

  // ── 04 章级投影（两场次四镜）─────────────────────────────────────────
  {
    const { p, ch, shotIds } = mkStructured('d52-ch', { scenes: 2, shotsPerScene: 2 });
    const r = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
    const segs = db.prepare('SELECT idx FROM shots WHERE project_id = ? ORDER BY idx').all(p.id).map((x) => num(x.idx));
    const segIds = shotIds.map((id) => db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(id).segment_id);
    const r2 = projectChapterUnits({ projectId: p.id, chapterId: ch.id });
    record('PG52-04', '章级投影：2 场次 4 镜 → 4 段、各场次 idx 从 1 起、重复调用幂等',
      r.scenes === 2 && r.created === 4 && r2.created === 0 && r2.unchanged === 4
      && segIds.every(Boolean) && JSON.stringify(segs) === JSON.stringify([1, 1, 2, 2]),
      `scenes=${r.scenes} created=${r.created} idx=${segs.join(',')} idem=${r2.unchanged}`);
    Projects.remove(p.id);
  }

  // ── 05 章级投影原子性 ────────────────────────────────────────────────
  {
    const { p, ch, shotIds } = mkStructured('d52-ch-atomic', { scenes: 2, shotsPerScene: 2 });
    projectChapterUnits({ projectId: p.id, chapterId: ch.id });
    const beforeSegs = db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY id').all(p.id).map((x) => ({ ...x }));
    const beforeIds = shotIds.map((id) => db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(id).segment_id);
    const sceneBSeg = db.prepare("SELECT id FROM shots WHERE project_id = ? AND scene_name = 'S02' ORDER BY idx").get(p.id).id;
    db.prepare('INSERT INTO shot_videos (id,project_id,shot_id,idx,video_path,seed,selected,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('d52-pg-cand', p.id, sceneBSeg, 0, '/c.mp4', 1, 1, 1, 1);
    db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改A', shotIds[0]);
    db.prepare('UPDATE story_shots SET visual_content = ? WHERE id = ?').run('改B', shotIds[2]);
    let code = '';
    try { projectChapterUnits({ projectId: p.id, chapterId: ch.id }); } catch (e) { code = e.code; }
    const afterSegs = db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY id').all(p.id).map((x) => ({ ...x }));
    const afterIds = shotIds.map((id) => db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(id).segment_id);
    record('PG52-05', '章级投影原子性：第二场次候选冲突 ⇒ 整章零写入',
      code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT'
      && JSON.stringify(beforeSegs) === JSON.stringify(afterSegs)
      && JSON.stringify(beforeIds) === JSON.stringify(afterIds),
      `code=${code} segsSame=${JSON.stringify(beforeSegs) === JSON.stringify(afterSegs)}`);
    Projects.remove(p.id);
  }

  // ── 06 VOLATILE：只改 segment_id 不产日志 ────────────────────────────
  {
    const { p, ch, shotIds } = mkStructured('d52-vol', { scenes: 1, shotsPerScene: 1 });
    projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'd52-vol-scn1' });
    const before = listChanges(p.id, { entity: 'story_shot', action: 'update', limit: 200 }).length;
    updateStoryShot(shotIds[0], { segment_id: 'seg_pg_d52' });
    const after = listChanges(p.id, { entity: 'story_shot', action: 'update', limit: 200 }).length;
    record('PG52-06', 'VOLATILE：只改 segment_id 不产生 A2 update 日志',
      after === before && db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(shotIds[0]).segment_id === 'seg_pg_d52',
      `before=${before} after=${after}`);
    Projects.remove(p.id);
  }

  // ── 07 章删除级联 Stage 3 ────────────────────────────────────────────
  {
    const { p, ch, shotIds } = mkStructured('d52-cascade', { scenes: 1, shotsPerScene: 1 });
    const hero = Assets.create(p.id, { category: 'character', name: '角色-d52' });
    writeShotAssets({ projectId: p.id, shotId: shotIds[0], sceneKey: 'S01', input: { assets: [{ role: 'character', asset_id: hero.id }] } });
    const r = projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: 'd52-cascade-scn1' });
    const segId = r.units[0].segment_id;
    Chapters.remove(ch.id);
    const del = listChanges(p.id, { entity: 'story_shot', action: 'delete', limit: 20 });
    const assets = num(db.prepare('SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id = ?').get(shotIds[0]).n);
    record('PG52-07', '章删除级联：镜/资产引用/段清零，删除审计保留 before.segment_id',
      ssCount(p.id) === 0 && segCount(p.id) === 0 && assets === 0
      && del.length === 1 && del[0].before.segment_id === segId,
      `ss=${ssCount(p.id)} seg=${segCount(p.id)} assets=${assets} delBefore=${del[0] && del[0].before.segment_id}`);
    Projects.remove(p.id);
  }

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  log('');
  log(`D52-PG-RESULT ${JSON.stringify({ dialect: db.dialect, total: results.length, pass, fail, ok: fail === 0, cases: results.map((r) => ({ id: r.id, ok: r.ok })) })}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  log('脚本异常：' + (e && e.message ? e.message : String(e)));
  if (e && e.stack) log(e.stack.split('\n').slice(0, 8).join('\n'));
  log(`D52-PG-RESULT ${JSON.stringify({ ok: false, error: String(e && e.message || e), cases: results })}`);
  process.exit(1);
});
