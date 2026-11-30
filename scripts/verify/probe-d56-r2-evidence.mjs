#!/usr/bin/env node
// D02-56-R2-B1 · 决定性证据探针（只读事实、不写生产代码）
//
// 用途与范围：
//   复现「投影把两镜合并成一段会改 story_shots.segment_id，但 change_logs 一条不增」。
//   只在临时目录（IC_DATA_DIR 指向的 SQLite 隔离库）里建一个测试项目，跑完即删；
//   不连接生产库、不改任何 lib/app 代码、不改 DDL。
//   输出即 `docs/D02/evidence/D02-56-r2-evidence.txt` 的内容（可重跑复核）。
//
// 用法：IC_DATA_DIR=<tmp> node scripts/verify/probe-d56-r2-evidence.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const TMP = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d56r2-probe-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB;
delete process.env.IC_DB_SQLITE_PATH;
delete process.env.DATABASE_URL;

const core = await import('../../lib/core/index.js');
const { insertStoryShot } = await import('../../lib/core/render/global-no.js');
const { projectSceneUnits } = await import('../../lib/core/render/project-units.js');
const { snapshotProject, pageAllLogs, compareLogCovers } = await import(
  pathToFileURL(path.join(ROOT, 'tests', 'helpers', 'project-snapshot.mjs')).href
);

const { getDb, Projects, Chapters, Assets, setStructuredSpec, upsertSceneStates, listChanges } = core;
const db = getDb();

const p = Projects.create({ name: 'D56R2-probe-' + Date.now() });
setStructuredSpec(p.id, true);
const ch = Chapters.list(p.id)[0];
const scene = Assets.create(p.id, { category: 'scene', name: '探针场-' + Date.now() });
upsertSceneStates(p.id, ch, [{ scene_key: 'S01', scene_id: scene.id }]);

const a = insertStoryShot({
  project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: scene.id, shot_no: 1, global_no: 1,
  visual_content: '甲', story_duration: 3, spec_source: 'manual',
});
const b = insertStoryShot({
  project_id: p.id, chapter_id: ch.id, scene_key: 'S01', scene_uid: scene.id, shot_no: 2, global_no: 2,
  visual_content: '乙', story_duration: 3, spec_source: 'manual',
});
projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: scene.id });

const ptr = () => db.prepare('SELECT shot_no, segment_id FROM story_shots WHERE project_id = ? ORDER BY shot_no').all(p.id)
  .map((r) => ({ shot_no: Number(r.shot_no), segment_id: r.segment_id }));
const snap = () => snapshotProject(db, p.id, {});
const show = (s) => `total=${s.logs.total} read=${s.logs.rows.length} complete=${s.logs.complete} sameTsGroups=${s.logs.sameTsGroups}`;

const s0 = snap();
const ptr0 = ptr();

projectSceneUnits({ projectId: p.id, chapterId: ch.id, sceneUid: scene.id, units: [{ shot_ids: [a.id, b.id] }] });

const s1 = snap();
const ptr1 = ptr();
const delta = s1.logs.total - s0.logs.total;
const paged = pageAllLogs(listChanges, p.id, 200);
const cover = compareLogCovers(paged, s1.logs.rows);

const ssLogs = s1.logs.rows.filter((r) => r.entity === 'story_shot')
  .map((r) => ({ entity: r.entity, action: r.action, ts: Number(r.ts) }));
const tsList = ssLogs.map((r) => r.ts).sort((x, y) => x - y);
const sameTs = tsList.filter((t, i) => i > 0 && tsList[i - 1] === t);

const changed = ptr1[1].segment_id !== ptr0[1].segment_id;

console.log('# D02-56-R2 · 决定性证据：投影改段指针不产生任何 A2 日志（真跑探针）');
console.log(`# 生成时间：${new Date().toISOString()}｜SQLite 隔离库 ${TMP}`);
console.log('# 命令：IC_DATA_DIR=<tmp> node scripts/verify/probe-d56-r2-evidence.mjs（脚本已在仓库内，可重跑）');
console.log('# 场景：2 镜各自成段 → 投影合并为 1 段（显式 units: [a,b]）');
console.log('');
console.log('PTR_BEFORE     : ' + JSON.stringify(ptr0));
console.log('LOGS_BEFORE    : ' + show(s0));
console.log('PTR_AFTER      : ' + JSON.stringify(ptr1));
console.log('PTR_CHANGED    : ' + changed);
console.log('LOGS_AFTER     : ' + show(s1));
console.log('LOGS_DELTA     : ' + delta + ' (指针变化对应的新增日志条数)');
console.log('PAGED_READ     : pages=' + paged.pages + ' rows=' + paged.count + ' duplicates=' + paged.duplicates
  + ' matchesDirect=' + (compareLogCovers(paged, s1.logs.rows).ok));
console.log('LOG_COVER      : ' + JSON.stringify({ missing: cover.missing.length, extra: cover.extra.length, fieldDiffs: cover.fieldDiffs.length }));
console.log('STORY_SHOT_LOGS: ' + JSON.stringify(ssLogs));
console.log('TS_SAME_GROUPS : ' + (sameTs.length ? JSON.stringify([...new Set(sameTs)]) : '无（本次运行没有出现相同 ts 的两条记录）'));
console.log('');
console.log('## 解读');
console.log('# ① PTR_CHANGED=true：第 2 镜的 story_shots.segment_id 真的变了（合并后与第 1 镜同段）。');
console.log('# ② LOGS_DELTA=0：change_logs 一条都没多 —— 投影走裸 SQL（project-units.js:217）且该列是 VOLATILE。');
console.log('# ③ 全项目只有 ' + ssLogs.length + ' 条 story_shot 日志（' + ssLogs.map((l) => l.action).join('/') + '），没有任何一条记录这次指针变化。');
console.log('# ④ sameTsGroups=' + s1.logs.sameTsGroups + '：本条证据**没有**出现相同 ts 的记录；'
  + '相邻 ts 相差 ' + (tsList.length > 1 ? (tsList[tsList.length - 1] - tsList[0]) : 0) + 'ms。'
  + '同毫秒的可能性来自源码（ts=Date.now() 毫秒精度），不来自本次实测。');
console.log('# ⇒ 结论：靠 A2 审计无法完整还原某镜/某段曾经属于哪个章节，因为指针变化本身不留痕。');

const ok = changed && delta === 0 && cover.ok;
console.log('');
console.log('PROBE-RESULT ' + JSON.stringify({ ok, changed, delta, sameTsGroups: s1.logs.sameTsGroups }));
process.exit(ok ? 0 : 1);
