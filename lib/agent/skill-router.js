// 老李体系 Skill 固定路由（D02-60-R2 §二）
//
// 唯一允许的 Skill 来源：本仓库 `skills/`。服务端按「视频模型 + 生产阶段」定死 Skill 组合，
// 写进不可由模型修改的 skillBundle；模型没有自由挑选/临时换用 Skill 的入口。
//
// 三层（Seedance 与 H3 各自一套，绝不混用）：
//   剧本   sd-script-engine（海外赛道可叠加 sd-overseas-engine，但必须由项目锁决定，不看台词语言）
//   分镜   sd-storyboard-engine（打戏按剧情条件路由 sd-real/sd-combat/sd-xuanhuan）
//   提示词 Seedance → short-drama-director 总控 + sd-feed-engine 投喂层
//          H3       → forest-laoli-h3 总控 + 其自带 H3 规则库（不碰 sd-feed-engine 的 Seedance 规则）
//
// 禁止 fallback：文件缺失 / 目录越界 / name 不匹配 / reference 缺失 → 抛错（fail-closed），
// 绝不"自动匹配另一个技能"继续跑。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SKILLS_DIR } from '../core/config.js';
import { parseFrontmatter } from './skill-engine.js';

export const SKILL_SOURCE = 'repo';

/** 阶段 → 固定 Skill（不随模型/对话变化） */
export const STAGE_SKILLS = Object.freeze({
  script: { stage: 'sd-script-engine', controllerByModel: false },
  storyboard: { stage: 'sd-storyboard-engine', controllerByModel: false },
  feed: { stageByModel: { h3: 'forest-laoli-h3', seedance: 'sd-feed-engine' }, controllerByModel: true },
  audit: { stage: 'sd-storyboard-engine', controllerByModel: true },
});

/** 打戏条件路由：只有剧情确实是该类才加载（由调用方显式传 combatKind） */
export const COMBAT_ENGINES = Object.freeze({
  real: 'sd-real-engine',
  wuxia: 'sd-combat-engine',
  xuanhuan: 'sd-xuanhuan-engine',
});

function routeError(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  e.detail = detail || {};
  return e;
}

/** 视频模型 → 总控 Skill（H3 / Seedance 只能二选一） */
export function controllerOf(videoModel) {
  const m = String(videoModel || 'h3').toLowerCase();
  if (m.startsWith('seedance')) return 'short-drama-director';
  if (m === 'h3' || m.startsWith('h3')) return 'forest-laoli-h3';
  throw routeError('SKILL_ROUTE_UNKNOWN_MODEL', '未知视频模型「' + videoModel + '」：无法确定老李总控 Skill（只接受 h3 / seedance20 / seedance25）', { videoModel });
}

/** Skill 必须落在本仓库 skills/ 下，且 SKILL.md 存在、非空、frontmatter.name 与指定名一致 */
export function assertLocalSkill(name) {
  const root = path.resolve(SKILLS_DIR);
  const dir = path.resolve(root, name);
  if (!dir.startsWith(root + path.sep)) {
    throw routeError('SKILL_ROUTE_OUTSIDE_REPO', 'Skill「' + name + '」不在仓库 skills/ 目录内，拒绝加载', { name, root, dir });
  }
  const md = path.join(dir, 'SKILL.md');
  let text = '';
  try { text = fs.readFileSync(md, 'utf8'); } catch {
    throw routeError('SKILL_ROUTE_MISSING', 'Skill「' + name + '」缺少 SKILL.md（已 fail-closed，不会改用别的技能）', { name, path: md });
  }
  if (!text.trim()) {
    throw routeError('SKILL_ROUTE_EMPTY', 'Skill「' + name + '」的 SKILL.md 为空', { name });
  }
  const fm = parseFrontmatter(text);
  if (fm && fm.name && String(fm.name) !== String(name)) {
    throw routeError('SKILL_ROUTE_NAME_MISMATCH',
      'Skill 目录名与 SKILL.md name 不一致：目录「' + name + '」声明为「' + fm.name + '」', { name, declared: fm.name });
  }
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  return { name, dir, version: fm?.version || '', hash, chars: text.length };
}

/**
 * 解析某个生产阶段的 skillBundle。
 *
 * @param {{projectId?:string, videoModel:string, stage:'script'|'storyboard'|'feed'|'audit', combatKind?:'real'|'wuxia'|'xuanhuan', refs?:string[]}} p
 * @returns {{controllerSkill:string, stageSkill:string, conditionalSkills:string[], referenceFiles:string[],
 *            skillSource:string, skillVersion:object, videoModel:string, stage:string}}
 */
export function resolveSkillBundle({ videoModel, stage, combatKind = '', refs = [], refSkill = '' } = {}) {
  const s = String(stage);
  if (!STAGE_SKILLS[s]) throw routeError('SKILL_ROUTE_UNKNOWN_STAGE', '未知生产阶段：' + stage, { stage });
  const ctrl = controllerOf(videoModel);
  const isSd = ctrl === 'short-drama-director';

  let stageSkill;
  if (s === 'feed') {
    // H3 的提示词主技能就是总控自己；Seedance 才走 sd-feed-engine 投喂层
    stageSkill = isSd ? STAGE_SKILLS.feed.stageByModel.seedance : STAGE_SKILLS.feed.stageByModel.h3;
  } else if (s === 'storyboard' || s === 'audit') {
    stageSkill = STAGE_SKILLS.storyboard.stage;
  } else {
    stageSkill = STAGE_SKILLS.script.stage;
  }

  const conditional = [];
  if (combatKind) {
    const eng = COMBAT_ENGINES[combatKind];
    if (!eng) throw routeError('SKILL_ROUTE_UNKNOWN_COMBAT', '未知打戏类型：' + combatKind, { combatKind });
    conditional.push(eng);
  }

  const refOwnerSkill = refSkill || stageSkill;
  const checked = [...new Set([ctrl, stageSkill, ...conditional, ...(refs.length ? [refOwnerSkill] : [])])].map((n) => assertLocalSkill(n));

  // reference 必须属于**指定 Skill 自己**的 references/（同名文件跨技能不能互认）
  const files = [];
  for (const ref of refs) {
    const owner = refOwnerSkill;   // 规则归属可以不是 stageSkill（如 H3 分镜用 forest-laoli-h3 的规则）
    const abs = path.join(path.resolve(SKILLS_DIR, owner), 'references', ref);
    let st = null;
    try { st = fs.statSync(abs); } catch { /* 缺失 */ }
    if (!st || !st.isFile() || st.size < 32) {
      throw routeError('SKILL_ROUTE_REF_MISSING',
        '「' + owner + '」缺少必读 reference：' + ref + '（拒绝开始，不会回退到通用提示词）', { skill: owner, ref });
    }
    files.push(owner + '/references/' + ref);
  }

  return {
    controllerSkill: ctrl,
    stageSkill,
    conditionalSkills: conditional,
    referenceFiles: files,
    skillSource: SKILL_SOURCE,
    skillVersion: Object.fromEntries(checked.map((c) => [c.name, c.hash])),
    refSkill: refs.length ? refOwnerSkill : '',
    videoModel: String(videoModel || 'h3'),
    stage: s,
  };
}

/** 给日志/任务记录用的一行摘要（可追溯每个子任务到底用了哪些 Skill） */
export function describeBundle(b) {
  return 'controller=' + b.controllerSkill + ' stage=' + b.stageSkill
    + (b.conditionalSkills.length ? ' conditional=' + b.conditionalSkills.join(',') : '')
    + ' refs=' + b.referenceFiles.length + ' source=' + b.skillSource;
}
