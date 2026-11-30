#!/usr/bin/env node
// D54-R1-R2 · 浏览器验证用的隔离数据（**只写 IC_DATA_DIR 指定的库**，绝不碰生产库）
//
// 用法：
//   IC_DATA_DIR=<临时目录> node scripts/verify/seed-d54-r1-r2-ui.mjs
// 输出：JSON（结构化项目 / legacy 项目 / 结构化项目的第 2 章），同时写到 IC_UI_IDS_OUT（默认 %TEMP%/ic-r2-ids.json）
//
// 为什么要有它：浏览器验证需要"两个模式不同的项目 + 一个可切章的结构化项目"。
// 造在临时库里、跑完即弃，避免任何对 data/ic.db 的读写。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = process.env.IC_DATA_DIR;
if (!dataDir || !path.isAbsolute(dataDir)) {
  console.error('必须显式给 IC_DATA_DIR（绝对路径）。本脚本拒绝在未隔离的环境里建项目。');
  process.exit(2);
}
if (process.env.DATABASE_URL) {
  console.error('检测到 DATABASE_URL：本脚本只用于 SQLite 隔离库，请先 unset。');
  process.exit(2);
}

const core = await import('../../lib/core/index.js');

function seed(name, structured) {
  const p = core.Projects.create({ name });
  core.setStructuredSpec(p.id, structured);
  const ch = core.Chapters.list(p.id)[0];
  const scene = core.Assets.create(p.id, { category: 'scene', name: '病房' });
  core.upsertSceneStates(p.id, ch, [{ scene_key: '病房', scene_id: scene.id }]);
  return { id: p.id, chapterId: ch.id, chapterTitle: ch.title, structured, sceneId: scene.id };
}

const S = seed('R2-结构化项目', true);
// 结构化项目再建一章：用于"章节快速切换"竞态
const ch2 = core.Chapters.create(S.id, { title: '第2章' });
core.upsertSceneStates(S.id, ch2, [{ scene_key: '病房', scene_id: S.sceneId }]);
const L = seed('R2-legacy项目', false);

const out = { S, L, SChapter2: ch2.id };
const outPath = process.env.IC_UI_IDS_OUT || path.join(os.tmpdir(), 'ic-r2-ids.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
console.error('ids written to ' + outPath);
