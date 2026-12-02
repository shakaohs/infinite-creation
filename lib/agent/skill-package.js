// 阶段级 Skill 执行包（D02-62-R1 §二/§三）
//
// 与 skill-router 的分工：
//   skill-router  只回答「这个阶段该用哪个 Skill」（名字、版本、fail-closed 校验）
//   本模块        真正把**正文**读进内存，分成三层交给 prompt 构造器：
//                 ① controller/stage/conditional 的 SKILL.md 正文
//                 ② 框架适配规则（H3 = 00-framework-adapter.md；Seedance = 总控 SKILL.md 自身约定）
//                 ③ 本阶段必读 reference 全文
//
// 三条不许让步的规则：
//   · 只从仓库 skills/ 读，越界/缺失/空文件/skill 名不匹配一律抛错（fail-closed）。
//   · 不把整个 skills/ 塞进 prompt：只加载本阶段的 controller + stage + 本阶段 refs。
//   · 每个文件都记 path/sha256/chars，日志与 checkpoint 只存这些元数据，**不存正文**。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SKILLS_DIR } from '../core/config.js';
import { resolveSkillBundle, normalizeModel, MODEL_TRACKS, assertLocalSkill } from './skill-router.js';
import { requiredRefsFor } from './agent-subtasks.js';

/**
 * taskType → stage（**集中、显式**，不再用 if 链兜底）。
 *
 * 为什么必须显式：旧实现把未识别的任务默认当 storyboard，导致 asset_design/scene_state
 * 拿到分镜 Skill、music_plan 直接被当成写分镜。未知任务必须报错而不是"猜一个"。
 */
export const STAGE_OF_TASK = Object.freeze({
  chapter_analysis: 'script',
  story_context: 'script',
  asset_design: 'asset',
  scene_state: 'asset',
  storyboard_plan: 'storyboard',
  storyboard_beat: 'storyboard',
  storyboard_repair: 'storyboard',
  storyboard_audit: 'audit',
  video_prompt: 'feed',
  // 音乐设计没有独立子技能：由**总控**的项目级规则统筹（H3=forest-laoli-h3 / Seedance=short-drama-director）。
  // 显式登记，避免落到分镜 Skill 上。
  music_plan: 'music',
});

export function stageOfTask(taskType) {
  const s = STAGE_OF_TASK[String(taskType)];
  if (!s) {
    const e = new Error('未知子任务没有登记生产阶段：' + taskType + '（不允许默认落到分镜阶段）');
    e.code = 'SKILL_ROUTE_UNKNOWN_STAGE';
    e.detail = { taskType, known: Object.keys(STAGE_OF_TASK) };
    throw e;
  }
  return s;
}

// 文件缓存必须感知磁盘变化（D02-64 P0）：
// 原来只按路径缓存正文，进程内改了 skills/ 下的规则文件仍然读到旧内容 ——
// 与"每个新会话重载当前完整规则"直接冲突，而且会让人误以为新规则已经生效。
// 现在每次读都 stat 一次（毫秒级），mtime/size 任一变化就重读。
const cache = new Map(); // path -> { text, sha256, chars, mtimeMs, size }

function readRepoFile(relPath) {
  const root = path.resolve(SKILLS_DIR);
  const abs = path.resolve(root, relPath);
  if (!abs.startsWith(root + path.sep)) {
    const e = new Error('拒绝读取 skills/ 之外的文件：' + relPath);
    e.code = 'SKILL_ROUTE_OUTSIDE_REPO';
    throw e;
  }
  let st = null;
  try { st = fs.statSync(abs); } catch { st = null; }

  const hit = cache.get(relPath);
  if (hit && st && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;

  let text = '';
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    const e = new Error('Skill 文件缺失：' + relPath + '（已 fail-closed，不会用通用提示词顶替）');
    e.code = 'SKILL_ROUTE_MISSING';
    e.detail = { path: relPath };
    throw e;
  }
  if (!text.trim()) {
    const e = new Error('Skill 文件为空：' + relPath);
    e.code = 'SKILL_ROUTE_EMPTY';
    e.detail = { path: relPath };
    throw e;
  }
  const rec = {
    text,
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    chars: text.length,
    mtimeMs: st ? st.mtimeMs : 0,
    size: st ? st.size : text.length,
  };
  cache.set(relPath, rec);
  return rec;
}

/** 只给测试用：清掉文件缓存（改了 skills/ 下的文件后需要重读） */
export function clearSkillPackageCache() {
  cache.clear();
}

/** H3 的框架适配权威文件（已在仓库内、由 H3 原 Skill 维护） */
const H3_FRAMEWORK_ADAPTER = 'forest-laoli-h3/references/00-framework-adapter.md';

function doc(relPath, kind) {
  const f = readRepoFile(relPath);
  return { kind, path: relPath, sha256: f.sha256, chars: f.chars, text: f.text };
}

/**
 * 加载一个阶段真正要注入模型的内容包。
 *
 * @param {{videoModel:string, taskType:string, combatKind?:string, refs?:string[]}} p
 * @returns {{track:string, videoModel:string, stage:string, taskType:string,
 *            controllerSkill:string, stageSkill:string, conditionalSkills:string[],
 *            frameworkAdapter:object|null, skillDocuments:Array, referenceDocuments:Array,
 *            skillFiles:string[], skillVersion:object, chars:{skill:number, refs:number, total:number}}}
 */
export function loadSkillPackage({ videoModel, taskType, combatKind = '', refs = null } = {}) {
  const model = normalizeModel(videoModel);
  const track = MODEL_TRACKS[model];
  const stage = stageOfTask(taskType);

  // 必读 reference 以 agent-subtasks 的表为准；调用方可以显式覆盖（测试/特殊阶段）
  const spec = requiredRefsFor(taskType, model);
  const wantedRefs = Array.isArray(refs) ? refs : spec.refs;
  const refOwner = spec.skill || '';

  const bundle = resolveSkillBundle({
    videoModel: model,
    stage,
    combatKind,
    refs: wantedRefs,
    refSkill: refOwner,
  });

  // ① 正文：总控 + 阶段（同一 Skill 只读一次）+ 条件技能
  const skillDocs = [];
  const seen = new Set();
  const pushSkill = (name, kind) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    assertLocalSkill(name); // 再校一次：目录内、非空、frontmatter.name 一致
    skillDocs.push(doc(name + '/SKILL.md', kind));
  };
  pushSkill(bundle.controllerSkill, 'controller');
  pushSkill(bundle.stageSkill, 'stage');
  for (const c of bundle.conditionalSkills) pushSkill(c, 'conditional');

  // ② 框架适配
  let frameworkAdapter = null;
  if (track === 'h3') {
    frameworkAdapter = doc(H3_FRAMEWORK_ADAPTER, 'framework-adapter');
  } else {
    // Seedance 没有独立的 adapter 文件：适配约定就写在总控 SKILL.md 里（不虚构一个不存在的文件）
    frameworkAdapter = {
      kind: 'framework-adapter',
      path: bundle.controllerSkill + '/SKILL.md',
      sha256: (skillDocs.find((d) => d.path === bundle.controllerSkill + '/SKILL.md') || {}).sha256 || '',
      chars: 0,
      text: '',
      fromController: true,
      note: 'Seedance 的框架适配约定内嵌在总控 short-drama-director/SKILL.md，已随总控正文注入，不重复一遍',
    };
  }

  // ③ reference 全文
  const refDocs = [];
  for (const rel of bundle.referenceFiles) {
    refDocs.push(doc(rel, 'reference'));
  }

  // 去重：H3 的分镜必读里本来就含 00-framework-adapter.md；同一份文件不注入两遍
  const already = [...skillDocs, ...refDocs].some((d) => d.path === frameworkAdapter.path);
  if (already) {
    frameworkAdapter = { ...frameworkAdapter, text: '', chars: 0, deduped: true };
  }

  const skillChars = skillDocs.reduce((n, d) => n + d.chars, 0) + (frameworkAdapter.fromController || frameworkAdapter.deduped ? 0 : frameworkAdapter.chars);
  const refChars = refDocs.reduce((n, d) => n + d.chars, 0);
  const skillVersion = {};
  for (const d of [...skillDocs, ...refDocs]) skillVersion[d.path] = String(d.sha256).slice(0, 16);
  if (frameworkAdapter.sha256 && !frameworkAdapter.fromController) skillVersion[frameworkAdapter.path] = String(frameworkAdapter.sha256).slice(0, 16);

  return {
    track,
    videoModel: model,
    stage,
    taskType,
    controllerSkill: bundle.controllerSkill,
    stageSkill: bundle.stageSkill,
    conditionalSkills: [...bundle.conditionalSkills],
    frameworkAdapter,
    skillDocuments: skillDocs,
    referenceDocuments: refDocs,
    skillFiles: [...skillDocs.map((d) => d.path), ...refDocs.map((d) => d.path)],
    skillVersion,
    chars: { skill: skillChars, refs: refChars, total: skillChars + refChars },
  };
}

/**
 * 规则包的内容身份：由每份文件真实 sha256 组成。
 * 任何缓存（pkgMemo / stableCache）都必须用它做 key —— 文件名相同不等于内容相同。
 */
export function skillSignature(pkg) {
  if (!pkg || !pkg.skillVersion) return '';
  return Object.keys(pkg.skillVersion).sort()
    .map((k) => k + '#' + pkg.skillVersion[k]).join(',');
}

/**
 * 注入审计记录：真正进入 system prompt 的文件清单 + 哈希 + 字符数。
 * 写日志/写 checkpoint 只用这个，不写正文。
 */
export function packageAudit(pkg) {
  if (!pkg) return null;
  return {
    track: pkg.track,
    videoModel: pkg.videoModel,
    stage: pkg.stage,
    controllerSkill: pkg.controllerSkill,
    stageSkill: pkg.stageSkill,
    conditionalSkills: pkg.conditionalSkills,
    files: [
      ...pkg.skillDocuments.map((d) => ({ path: d.path, kind: d.kind, sha256: String(d.sha256).slice(0, 16), chars: d.chars })),
      ...(pkg.frameworkAdapter && !pkg.frameworkAdapter.fromController && !pkg.frameworkAdapter.deduped
        ? [{ path: pkg.frameworkAdapter.path, kind: 'framework-adapter', sha256: String(pkg.frameworkAdapter.sha256).slice(0, 16), chars: pkg.frameworkAdapter.chars }]
        : []),
      ...pkg.referenceDocuments.map((d) => ({ path: d.path, kind: d.kind, sha256: String(d.sha256).slice(0, 16), chars: d.chars })),
    ],
    chars: pkg.chars,
  };
}
