// 章节创作子任务注册表（D02-59-R1 §3.1）
//
// 目的：把「一个章节一个长 Agent 会话」拆成**任务级**的独立执行单元。
// 每个任务只声明三件事：读什么、能写什么（工具白名单）、必须注入哪些规则文件。
// 编排器（chapter-pipeline.js）只按本表调度，不在这里写业务分支。
//
// 三条硬约束（写死，违反即等于拆任务失败）：
//   ① 工具名必须真实存在于 `TOOL_DEFINITIONS`：拼错一个名字就等于「模型以为有这个权限、实际调不到」，
//      或者更糟 —— 白名单判空后变成「没有任何限制」。所以本模块**加载时**就校验，错一个直接抛。
//   ② 必读规则必须是磁盘上真实存在的文件：缺文件时 `assertRefsAvailable()` 抛错，任务拒绝开始，
//      不允许用「只传文件名/只传摘要」冒充已加载（D02-59-R1 §4.2）。
//   ③ 必读清单按视频模型分档：H3 八份、Seedance 六份，不共用一份（两套语法不同源）。
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DEFINITIONS } from './tools.js';
import { skillDir } from './skill-engine.js';

export const PIPELINE_VERSION = 1;

/** 任何子任务都可用的最小只读/汇报工具 */
// D02-60-R2 §2.6：创作子任务**不再**开放 skill / skill_reference —— 规则由服务端按阶段注入，
// 模型没有"自己挑一个技能"的入口。只留 report。
const BASE_TOOLS = ['report'];

/**
 * 子任务定义。
 * `tools` 里的名字**不带** mcp 前缀（与 TOOL_DEFINITIONS 的 function.name 一致）。
 */
export const SUBTASKS = Object.freeze([
  {
    taskType: 'chapter_analysis',
    label: '章节分析',
    deps: [],
    tools: [...BASE_TOOLS, 'get_project', 'get_chapter', 'list_chapters', 'request_gate'],
    writes: [],
    // 只读分析：不写分镜、不生成素材、不改剧本
    forbid: ['set_storyboard', 'create_asset', 'update_asset', 'set_chapter_script'],
    prompt: '读取本章剧本，提取剧情结构：场次划分、出场人物、关键动作与转折、可用于镜头的画面信息。'
      + '只输出结构化分析结论（供后续任务使用），不要写分镜、不要建资产、不要改剧本。',
  },  {
    taskType: 'story_context',
    label: '人物圣经',
    deps: ['chapter_analysis'],
    tools: [...BASE_TOOLS, 'get_project', 'save_context', 'request_gate'],
    writes: ['projects.context'],
    forbid: ['create_asset', 'set_storyboard'],
    prompt: '依据本章分析与既有设定，更新人物圣经（bible）与风格指南（style）：人物外形锚点、服装基调、'
      + '场景站位表、连续性约束。已存在且未被剧情推翻的内容保持原样，只做增量与必要修订。',
  },  {
    taskType: 'asset_design',
    label: '资产设定',
    deps: ['story_context'],
    tools: [...BASE_TOOLS, 'list_chapters', 'get_chapter', 'list_assets', 'create_asset', 'update_asset', 'request_gate'],
    writes: ['assets'],
    forbid: ['set_storyboard', 'generate_asset_image'],
    prompt: '按本章出场人物/场景/道具，核对已有资产：缺的创建、缺提示词的补提示词。'
      + '不要重复创建同义资产，不要触发图片生成（出图属于渲染阶段）。',
  },  {
    taskType: 'scene_state',
    label: '场次基线',
    // 必须在 asset_design 之后：场次基线要填真实场景资产 id，而场景资产是上一步才建的
    deps: ['chapter_analysis', 'asset_design'],
    tools: [...BASE_TOOLS, 'list_chapters', 'get_chapter', 'list_assets', 'set_scene_state', 'request_gate'],
    writes: ['scene_states'],
    forbid: ['set_storyboard'],
    prompt: '按本章场次建立/更新场次基线：每个场次的场景资产、空间锚点（家具/门窗/方位词）、'
      + '人物默认站位与轴线。只写场次基线，不要写分镜。',
  },  {
    taskType: 'storyboard_plan',
    label: '分镜锁档',
    deps: ['asset_design', 'scene_state'],
    tools: [...BASE_TOOLS, 'get_project', 'get_chapter', 'list_assets', 'set_storyboard_plan', 'request_gate'],
    writes: ['storyboard_plan'],
    forbid: ['set_storyboard'],
    prompt: '为本项目模型产出本章 G0 六项锁 + 空间锚点 + 情绪节拍与拆段表（每个节拍给 shotRange，'
      + '从镜 1 连续覆盖）。只写锁档，不写镜头正文 —— 镜头由后续节拍任务分批写入。',
  },  {
    taskType: 'storyboard_beat',
    label: '节拍分镜',
    deps: ['storyboard_plan'],
    // 不给 get_chapter：节拍任务只该看服务端切好的本段剧本，能读整章就等于切片白做
    tools: [...BASE_TOOLS, 'get_project', 'list_assets', 'list_shots', 'set_storyboard', 'update_shot', 'request_gate'],
    writes: ['story_shots', 'shots'],
    forbid: ['set_chapter_script', 'generate_shot_video', 'assemble_video'],
    prompt: '只写**当前节拍 shotRange 内**的镜头，逐条给 idx；clear 传 false，不要删别的节拍的镜；'
      + '起幅接上一节拍的结束状态（未知就写未知，不许自动补全）。',
  },  {
    taskType: 'storyboard_repair',
    label: '分镜局部修复',
    // 只由审计 findings 回传触发，**不在默认执行顺序里**（编排器只在修复循环中显式调用）
    manual: true,
    deps: ['storyboard_audit'],
    tools: [...BASE_TOOLS, 'get_project', 'list_assets', 'list_shots', 'set_storyboard', 'update_shot', 'request_gate'],
    writes: ['story_shots', 'shots'],
    forbid: ['set_storyboard_plan', 'set_chapter_script', 'generate_shot_video', 'assemble_video'],
    prompt: '只修**审计指名的那几镜**：逐条读 findings（code / shotNos / description / expectedFix），'
      + '在不改变剧情、台词、镜号顺序、场景归属的前提下，把该问题改到消失。'
      + '写法与节拍分镜一致：用 set_storyboard 按原 idx 更新（clear 传 false）；'
      + 'blocking 仍写完整六要素段首声明，sub_shots 仍是段内时间轴；'
      + '动作有变化时必须同步 actions（actor_id / action_type / t_from / t_to 与时间轴一致）。'
      + '不要重写没被点名的镜，不要为了让检查通过而删除台词或必需动作，不要新造场景/资产。'
      + '修完简述改了哪几镜、对应哪条 finding。',
  },  {
    taskType: 'storyboard_audit',
    label: '连续性审计',
    // 必须在全部节拍写入之后：单节拍的局部机检不能代替跨节拍检查
    deps: ['storyboard_beat'],
    // 只读：不能改分镜/资产/锁档。发现 blocking 问题时只能通过 request_gate 交回服务端
    tools: [...BASE_TOOLS, 'get_project', 'list_shots', 'request_gate'],
    writes: [],
    forbid: ['set_storyboard', 'set_storyboard_plan', 'create_asset', 'update_asset', 'set_scene_state'],
    prompt: '对全章已写入的镜头做跨镜连续性审计（作者与审核必须是两个独立会话，写库成功不等于连续性合格）：'
      + '方位锁是否与镜内方位矛盾、相邻镜是否重复已完成动作、人物是否无走位过程就换位置、'
      + '道具是否无约定跳位、手部姿态/接触关系是否突变、场景是否匹配场次基线、特写是否缺身份锚点。'
      // D02-65 P1-2 R1 §七：输入已包含结构化站位/动作/时间轴，审核必须以它们为事实来源
      + '【事实来源 · 必须按结构化数据判，不许从 visual 自由推测】'
      + '每镜的 blockings（位置 position_abs / 依托物 anchor / 背景 behind / 朝向 facing / 视线 gaze / 姿态 posture / 手部 hand / 事务 task / in_frame）'
      + '是这一镜的人物调度事实；actions 是已确认动作（含 t_from/t_to 与 end_state）；'
      + 'time_slices 是段内时间轴（action/hold/dialogue）；beatBoundaries 是每个节拍结束时的场景与人物位置。'
      + 'visual 只作补充，不得用它覆盖 blockings/actions 里的事实。'
      + '【必审项】'
      + '① 人物位置突变：相邻镜同一人物的 position/anchor 变化是否在 actions 或 time_slices 里有过程依据（无依据=blocking）；'
      + '② 朝向/视线突变：facing/gaze 变化是否与动作或对话对象一致；'
      + '③ 轴线冲突：同一场景内左右关系是否与 scene_states.axis_lock 一致；'
      + '④ 手部/道具：hand_state 与手上物件是否无原因变化、是否与 asset 引用一致；'
      + '⑤ 跨节拍：beatBoundaries 里上一拍结束状态与本拍首镜是否衔接；'
      + '⑥ 场景切换：若相邻镜 scene_key 不同，不得沿用上一场景的人物位置（沿用即 blocking）；'
      + '⑦ 时间轴：actions 的 t_from/t_to 是否落在 time_slices 覆盖范围内，动作顺序是否与时间轴一致；'
      + '⑧ 站位完整性：本镜角色资产引用与 blockings 人物是否一一对应（缺人/多人、in_frame=0 但被当成不存在）；'
      + '⑨ 位移约束：若 blocking 里声明了"位移仅限"，镜内是否有超出该范围的位置变化。'
      + '输入缺失（某镜没有 blockings/actions/time_slices 且本应有时）时不得判 PASS，必须作为 finding 报出。'
      + '输出 JSON：{"findings":[{"code","severity":"blocking|warning","shotNos":[],"description","expectedFix"}]}；'
      + '合理维持同一状态（持续扶栏、持续持物）不算重复动作。'
      // 关键：blocking 只写进 findings，由**服务端**决定修复/暂停。
      // 以前这里让模型自己 request_gate(needs_repair)，结果它一提 Gate 就中断，
      // 有限修复循环根本没机会执行（D02-65 R2 真实模型调用实测踩到）。
      + '发现 blocking **只写进 findings JSON**，不要自行 request_gate 阻断 —— '
      + '有没有问题、要不要局部修复，由服务端按 findings 判定并回传；'
      + '只有确实缺少必要信息（剧本里根本没有该情节）才用 request_gate(kind=waiting_input)。'
      + '不要自己改镜头。',
  },  {
    taskType: 'video_prompt',
    label: '视频提示词',
    // 依赖审计：blocking 未清时不允许进入提示词（避免把错的镜头写成提示词）
    deps: ['storyboard_audit'],
    tools: [...BASE_TOOLS, 'list_shots', 'write_video_prompts_batch', 'write_shot_video_prompt', 'request_gate'],
    writes: ['shots.video_prompt'],
    forbid: ['set_storyboard', 'set_storyboard_plan'],
    prompt: '按当前视频模型规范为本章镜头写视频提示词。已有且仍有效的提示词不要覆盖；'
      + '按批次连续写，保持站位/朝向/手部道具/机位侧不断裂。',
  },  {
    taskType: 'music_plan',
    label: '音乐设计',
    deps: ['storyboard_beat'],
    tools: [...BASE_TOOLS, 'get_chapter', 'list_assets', 'set_chapter_music', 'request_gate'],
    writes: ['chapters.music_prompt'],
    forbid: ['generate_music', 'set_storyboard'],
    prompt: '为本章设计背景音乐参数（caption/lyrics/duration），贴合剧情情绪曲线；只写参数，不生成音频。',
    when: (env) => !!env.project?.enable_bgm,
    skipReason: '项目未开启背景音乐',
  },
]);


const BY_TYPE = new Map(SUBTASKS.map((s) => [s.taskType, s]));

export function subtaskDef(taskType) {
  const d = BY_TYPE.get(String(taskType));
  if (!d) throw new Error('未知子任务：' + taskType);
  return d;
}
export function subtaskOrder() {
  // manual 子任务（storyboard_repair）不在默认顺序里：它由审计回传显式触发
  return SUBTASKS.filter((s) => !s.manual).map((s) => s.taskType);
}

// ── ① 工具名校验（加载即校验）─────────────────────────────────────────────
const KNOWN_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));
const UNKNOWN_TOOL_REFS = [];
for (const s of SUBTASKS) {
  for (const t of s.tools) if (!KNOWN_TOOLS.has(t)) UNKNOWN_TOOL_REFS.push(s.taskType + ' → ' + t);
  for (const t of s.forbid || []) if (!KNOWN_TOOLS.has(t)) UNKNOWN_TOOL_REFS.push(s.taskType + '（forbid） → ' + t);
}
if (UNKNOWN_TOOL_REFS.length) {
  // 宁可启动就炸，也不要带着一个「白名单里写了不存在的工具」跑起来
  throw new Error('agent-subtasks：以下工具在 TOOL_DEFINITIONS 里不存在，请核对真实工具名：\n- ' + UNKNOWN_TOOL_REFS.join('\n- '));
}

export function toolsOf(taskType) {
  return [...subtaskDef(taskType).tools];
}
export function unknownToolRefs() {
  return [...UNKNOWN_TOOL_REFS];
}

// ── ② 必读规则（按视频模型分档）───────────────────────────────────────────
const H3_SKILL = 'forest-laoli-h3';
const SD_SKILL = 'short-drama-director';

/** H3 分镜必读八份（D02-59-R1 §4.2 逐字列出） */
export const H3_STORYBOARD_REFS = Object.freeze([
  '00-framework-adapter.md',
  'pipeline.md',
  'camera-four-axis-h3.md',
  'h3-shot-grammar.md',
  'spatial-anchor-and-hold.md',
  'dialogue-density.md',
  'checklist.md',
  'h3-constraints-qc.md',
]);

/** Seedance 分镜必读六份（沿用现有 short-drama-director 硬门禁口径） */
export const SD_STORYBOARD_REFS = Object.freeze([
  'model-adapters.md',
  'camera-specs-15rules.md',
  'blocking-direction.md',
  'dialogue-speed-check.md',
  'segment-splicing.md',
  'prompt-feeding-checklist.md',
]);

/** 视频提示词任务：格式与机检必读（比写分镜少，仍然不许空手上阵） */
const H3_PROMPT_REFS = Object.freeze(['h3-format.md', 'h3-shot-grammar.md', 'h3-constraints-qc.md']);
const SD_PROMPT_REFS = Object.freeze(['model-adapters.md', 'prompt-feeding-checklist.md']);

export function isSeedance(videoModel) {
  return /seedance/i.test(String(videoModel || ''));
}

/**
 * 当前任务必须注入的规则文件清单。
 * @returns {{skill:string, refs:string[]}}
 */
export function requiredRefsFor(taskType, videoModel) {
  const sd = isSeedance(videoModel);
  if (taskType === 'storyboard_plan' || taskType === 'storyboard_beat' || taskType === 'storyboard_repair') {
    return sd ? { skill: SD_SKILL, refs: [...SD_STORYBOARD_REFS] } : { skill: H3_SKILL, refs: [...H3_STORYBOARD_REFS] };
  }
  if (taskType === 'video_prompt') {
    return sd ? { skill: SD_SKILL, refs: [...SD_PROMPT_REFS] } : { skill: H3_SKILL, refs: [...H3_PROMPT_REFS] };
  }
  if (taskType === 'storyboard_audit') {
    // 审计只需要"怎么判连续性"，不需要整套创作规则（不重复灌八份）
    return sd
      ? { skill: SD_SKILL, refs: ['blocking-direction.md', 'acting-direction.md'] }
      : { skill: H3_SKILL, refs: ['spatial-anchor-and-hold.md', 'checklist.md'] };
  }
  if (sd) {
    // Seedance：剧本/资产各用自己子技能的分层规则
    if (taskType === 'chapter_analysis' || taskType === 'story_context') return { skill: 'sd-script-engine', refs: ['six-stage-pipeline.md'] };
    if (taskType === 'asset_design') return { skill: 'sd-asset-engine', refs: ['scene-grid-template.md'] };
    return { skill: '', refs: [] };
  }
  // H3：剧本层/资产层都用 forest-laoli-h3 自己的分层文件（不去加载 sd-* 子技能）
  if (taskType === 'chapter_analysis' || taskType === 'story_context') return { skill: H3_SKILL, refs: ['script-layer.md'] };
  if (taskType === 'asset_design') return { skill: H3_SKILL, refs: ['asset-layer.md'] };
  if (taskType === 'scene_state') return { skill: H3_SKILL, refs: ['00-framework-adapter.md'] };
  return { skill: '', refs: [] };
}

/**
 * 校验必读文件确实在磁盘上，且非空。缺一个就抛 —— 调用方据此拒绝开始该任务。
 * @returns {{skill:string, files:Array<{ref:string, chars:number}>}}
 */
export function assertRefsAvailable(taskType, videoModel) {
  const { skill, refs } = requiredRefsFor(taskType, videoModel);
  if (!skill) return { skill: '', files: [] };
  const root = skillDir(skill);
  const missing = [];
  const files = [];
  for (const ref of refs) {
    const abs = path.join(root, 'references', ref);
    let st = null;
    try { st = fs.statSync(abs); } catch { /* 缺失 */ }
    if (!st || !st.isFile() || st.size < 32) { missing.push(ref); continue; }
    files.push({ ref, chars: st.size });
  }
  if (missing.length) {
    const e = new Error('必读规则缺失，拒绝开始「' + taskType + '」：' + skill + '/references 下找不到 ' + missing.join('、'));
    e.code = 'SUBTASK_REFS_MISSING';
    e.detail = { taskType, skill, missing };
    throw e;
  }
  return { skill, files };
}
