// 章节级 LLM 子任务编排器（D02-59-R1 §3；D02-62-R1 §三/§四 把 Skill 正文与 Gate 接进来）
//
// 一个章节不再交给「一个长 Agent 会话」，而是按 agent-subtasks 的表逐个跑独立子任务：
//   每个子任务 = 新 sessionId + 只属于它的 system prompt / 输入快照 / 工具白名单 / 注入规则。
// 子任务之间**只通过数据库与结构化中间产物**交接，不传 messages、不传 tool_result。
//
// 本轮新增的三件事：
//   ① 每个子任务加载**完整 Skill 执行包**（总控正文 + 阶段正文 + 框架适配 + 必读 reference），
//      由 skill-package 真实读文件；缺一份就拒绝启动模型（fail-closed）。
//   ② 模型用 request_gate 提出交互请求 → 服务端落库 → `GatePauseSignal` 中断 query →
//      本函数返回 status=waiting_input/awaiting_confirmation/needs_repair，Job 进入等待态（不占槽位）。
//   ③ 用户处理 Gate 后再跑一次本函数：已完成且 inputHash 未变的子任务整段跳过，
//      只重跑被暂停的那一个（用户决定随输入快照注入，模型不必重新提问）。
//
// 断点状态写在父 Job 的 checkpoint.pipeline（不新增表），按 taskType 做**安全合并不覆盖**。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Chapters, Projects, Assets, Jobs, projectDir, listAuthoritativeShots, listSceneStates, getDb,
  buildStateCardAt, compactStateCard,
  dialogueSpeed, logger,
} from '../core/index.js';
import { SUBTASKS, PIPELINE_VERSION, subtaskDef } from './agent-subtasks.js';
import { buildSubtaskSystemPrompt, buildSubtaskUserInput, buildRuleText } from './subtask-prompt.js';
import { loadSkillPackage, stageOfTask, packageAudit, skillSignature } from './skill-package.js';
import { summaryOf } from './context-ledger.js';
import { pendingGates, decisionsFor, invalidateGatesOfTask, GatePauseSignal, GATE_STATUS, saveGate, normalizeGateRequest } from './production-gate.js';
import { registerFindings, bumpAttempts, markStopped } from './audit-repair.js';

const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

/**
 * 该子会话的真实用量汇总（D02-64 P0）。
 * 拿不到账本就明确说"不可用"并给原因 —— 绝不折算字符数冒充 token。
 */
function usageOf(sessionId) {
  const s = summaryOf(sessionId);
  if (!s) {
    return { source: 'unavailable', reason: 'runtime 未提供账本（external runtime 或非 openclaude 路径）' };
  }
  return {
    source: 'provider',
    granularity: s.granularity,
    api_calls: s.totals.api_calls,
    input_tokens: s.totals.input_tokens,
    output_tokens: s.totals.output_tokens,
    cache_read_input_tokens: s.totals.cache_read_input_tokens,
    cache_creation_input_tokens: s.totals.cache_creation_input_tokens,
    context_window: s.contextWindow,
    compactions: s.compactionCount,
    // ↓ 以下全部是**估算**（字符启发式），与上面的 provider 真实值分开命名
    estimated: {
      estimator: s.estimator,
      request_parts: s.request.parts,
      request_total_tokens: s.request.parts_total_estimated_tokens,
      tool_results: s.toolResults,
    },
    ledger_file: s.ledgerFile,
  };
}

/** 把该子会话的账本汇总并进 job.checkpoint.contextLedger（只存数字，明细在 JSONL） */
function recordLedger(jobId, sessionId, taskType, taskId) {
  const s = summaryOf(sessionId);
  if (!s) return;
  const cp = Jobs.get(jobId)?.checkpoint || {};
  const prev = (cp.contextLedger && typeof cp.contextLedger === 'object') ? cp.contextLedger : {};
  const sessions = Array.isArray(prev.sessions) ? prev.sessions.filter((x) => x.sessionId !== sessionId) : [];
  sessions.push({
    sessionId, taskType, taskId,
    granularity: s.granularity,
    api_calls: s.totals.api_calls,
    input_tokens: s.totals.input_tokens,
    output_tokens: s.totals.output_tokens,
    cache_read_input_tokens: s.totals.cache_read_input_tokens,
    cache_creation_input_tokens: s.totals.cache_creation_input_tokens,
    tool_result_chars: s.toolResults.chars,
    tool_result_estimated_tokens: s.toolResults.estimated_tokens,
    request_total_estimated_tokens: s.request.parts_total_estimated_tokens,
    compactions: s.compactionCount,
    context_window: s.contextWindow,
    ledger_file: s.ledgerFile,
  });
  const KEYS = ['api_calls', 'input_tokens', 'output_tokens', 'cache_read_input_tokens',
    'cache_creation_input_tokens', 'tool_result_chars', 'tool_result_estimated_tokens'];
  const totals = {};
  for (const k of KEYS) totals[k] = sessions.reduce((n, x) => n + (Number(x[k]) || 0), 0);
  try {
    Jobs.update(jobId, {
      checkpoint: { ...cp, contextLedger: { version: 1, estimator: s.estimator, sessions, totals, updatedAt: Date.now() } },
    });
  } catch (e) { logger.warn('contextLedger 写入 checkpoint 失败：' + e.message); }
}

/** 读 checkpoint 里的 pipeline 段（永远返回新对象，避免调用方改到缓存） */
function readPipeline(jobId) {
  let cp = {};
  try { cp = Jobs.get(jobId)?.checkpoint || {}; } catch { cp = {}; }
  const p = cp.pipeline && typeof cp.pipeline === 'object' ? cp.pipeline : {};
  return { pipelineVersion: PIPELINE_VERSION, subtasks: {}, ...p, subtasks: { ...(p.subtasks || {}) } };
}

/** 安全合并：只改自己那一个 taskType，绝不整体覆盖其他任务状态 */
function mergeTask(jobId, taskType, patch) {
  const cur = readPipeline(jobId);
  const prev = cur.subtasks[taskType] || {};
  cur.subtasks[taskType] = { ...prev, ...patch };
  const cp = Jobs.get(jobId)?.checkpoint || {};
  try { Jobs.update(jobId, { checkpoint: { ...cp, pipeline: cur } }); } catch (e) { logger.warn('pipeline checkpoint 写入失败：' + e.message); }
  return cur.subtasks[taskType];
}

/**
 * 加载某子任务的 Skill 执行包。任何缺失都抛（fail-closed），不会退回"只给文件名"。
 *
 * 缓存身份（D02-64 P0 修正）：**必须包含真实文件内容哈希**。
 * 原实现只用 `video_model|taskType` 作 key，注释却说"按文件哈希"—— 那意味着改了
 * skills/ 下的规则、只要进程不重启，新会话仍然注入旧正文。用户要求"新会话重载当前完整规则"，
 * 这一条不成立就等于规则包是陈的。现在 key 由每个文件的 sha256 组成：文件一变，键就变。
 */
const pkgMemo = new Map();      // shaKey -> entry
const pkgLatest = new Map();    // model|taskType -> shaKey（只留最新一版，防无限增长）

function loadPkg(taskType, project) {
  // 先按当前磁盘内容装包（skill-package 内部按 mtime+size 校验文件缓存，
  // 所以这里读到的一定是"现在这一版"）。再用它的 sha 身份决定能否复用同一个对象。
  const loaded = loadSkillPackage({ videoModel: project.video_model, taskType });
  const sig = skillSignature(loaded);
  const key = String(project.video_model) + '|' + taskType + '|' + sig;
  if (pkgMemo.has(key)) return pkgMemo.get(key);

  const audit = packageAudit(loaded);
  logger.info('skill-package ' + taskType
    + ' → controller=' + loaded.controllerSkill + ' stage=' + loaded.stageSkill + ' stageOfTask=' + loaded.stage
    + ' files=' + audit.files.length + ' chars=' + loaded.chars.total
    + ' sig=' + sig.slice(0, 12)
    + ' (' + audit.files.map((f) => f.path + '#' + f.sha256).join(',') + ')', { projectId: project.id });

  const out = { pkg: loaded, audit, signature: sig };
  const slot = String(project.video_model) + '|' + taskType;
  const prevKey = pkgLatest.get(slot);
  if (prevKey && prevKey !== key) pkgMemo.delete(prevKey);  // 旧版正文不再复用
  pkgLatest.set(slot, key);
  pkgMemo.set(key, out);
  return out;
}

function readPlan(projectId, chapterTitle) {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(projectDir(projectId), 'context', 'storyboard-plan.json'), 'utf8'));
    return all && all[chapterTitle] ? all[chapterTitle] : null;
  } catch { return null; }
}

function parseRange(raw) {
  const m = String(raw || '').match(/^\s*(\d+)\s*(?:[-–~至到]\s*(\d+))?\s*$/);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] == null ? from : Number(m[2]);
  return from >= 1 && to >= from ? { from, to } : null;
}

function shotsOfChapter(projectId, chapterId) {
  return listAuthoritativeShots(projectId)
    .filter((r) => String(r.chapter_id) === String(chapterId))
    .sort((a, b) => Number(a.shot_no) - Number(b.shot_no));
}

/**
 * 上一节拍结束时的连续性状态卡（D02-65 P1）。
 *
 * 以前只从 `story_shots` 取最后一镜的 8 个画面字段 —— 人物位置、朝向、手部、道具状态全都没有，
 * 因为那时的站位根本没落库。现在改为**确定性状态卡**：从 story_shots + shot_blockings +
 * scene_states + shot_assets 提取事实，缺失字段明确标 unknown，**不让模型替数据库补造**。
 */
function prevBeatEndState(projectId, chapterId, fromShotNo, targetSceneKey = '') {
  if (!Number.isFinite(fromShotNo) || fromShotNo <= 1) {
    return { available: false, reason: '本节拍是本章第一拍，起幅按锁档 anchors 起' };
  }
  return compactStateCard(buildStateCardAt({ projectId, chapterId, beforeShotNo: fromShotNo, targetSceneKey }));
}

/** 每个任务的输入快照：只放它需要的，不放整章历史 */
/** 审计/修复共用的"每镜结构化事实"投影（站位 + 动作 + 时间轴 + 资产引用） */
function shotFactsForAudit(shots) {
  const db = getDb();
  const qBlock = db.prepare(
    'SELECT b.character_id, a.name AS name, b.position_abs, b.anchor_object, b.behind_object, b.facing,'
    + ' b.gaze_target, b.posture, b.hand_state, b.current_task, b.in_frame'
    + ' FROM shot_blockings b LEFT JOIN assets a ON a.id = b.character_id WHERE b.shot_id = ?',
  );
  const qAct = db.prepare(
    'SELECT actor_id, action_type, is_primary, t_from, t_to, end_state FROM shot_actions WHERE shot_id = ? ORDER BY t_from',
  );
  const qSlice = db.prepare('SELECT time_slices FROM story_shots WHERE id = ?');
  const qAsset = db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ?');
  return shots.map((s) => {
    const actions = qAct.all(s.id).map((a) => ({
      actor_id: a.actor_id, action_type: a.action_type, is_primary: Number(a.is_primary) === 1,
      t_from: Number(a.t_from) || 0, t_to: Number(a.t_to) || 0,
      end_state: (() => { try { return JSON.parse(a.end_state || '{}'); } catch { return null; } })(),
    }));
    return {
      shot_no: s.shot_no, scene_key: s.scene_key, scene_uid: s.scene_uid, scene_id: s.scene_id,
      shot_size: s.shot_size, cam_direction: s.cam_direction, movement: s.movement,
      visual_content: s.visual_content, dialogue: s.dialogue, narration: s.narration,
      story_duration: s.story_duration, cam_note: s.cam_note,
      blockings: qBlock.all(s.id),
      actions,
      // 时间切片给审核看"动作发生在第几秒"（listAuthoritativeShots 行被裁剪，必须直查）
      time_slices: (() => {
        try { return JSON.parse(qSlice.get(s.id)?.time_slices || '[]'); } catch { return []; }
      })(),
      assets: qAsset.all(s.id),
    };
  });
}

function snapshotFor({ taskType, chapter, project, plan, beat, beats, shots, assets, prevEndState }) {
  const base = { project: { id: project.id, name: project.name, videoModel: project.video_model, aspect: project.video_aspect_ratio } };
  switch (taskType) {
    case 'chapter_analysis':
      return { ...base, chapter: { title: chapter.title, script: chapter.script } };
    case 'scene_state':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, sceneAssets: assets.filter((a) => a.category === 'scene').map((a) => ({ id: a.id, name: a.name, category: a.category })) };
    case 'story_context':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, context: project.context || {} };
    case 'asset_design':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, assets: assets.map((a) => ({ id: a.id, category: a.category, name: a.name, hasPrompt: !!String(a.prompt || '').trim() })) };
    case 'storyboard_plan':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, assets: assets.map((a) => ({ id: a.id, category: a.category, name: a.name })) };
    case 'storyboard_beat':
      return {
        ...base,
        chapter: { title: chapter.title },
        beat: beat ? {
          id: beat.id, shotRange: beat.shotRange, emotion: beat.emotion, type: beat.type,
          intensity: beat.intensity, durationSec: beat.durationSec, beatFunction: beat.beatFunction, seam: beat.seam,
        } : null,
        beatsTotal: beats.length,
        locks: plan ? { mode: plan.mode, aspect: plan.aspect, base: plan.base, assetMode: plan.assetMode, seam: plan.seam, anchors: plan.anchors } : null,
        // 当前节拍只拿自己的剧情来源；拿不到精确前缀时明确标注 sourceMode=full-script（不编造偏移）
        source: beat && beat.sourceExcerpt ? { mode: 'excerpt', text: beat.sourceExcerpt } : { mode: 'full-script', text: chapter.script },
        prevBeatEndState: prevEndState || {},
        existingShots: shots.filter((s) => {
          const r = parseRange(beat && beat.shotRange);
          return r && Number(s.shot_no) >= r.from && Number(s.shot_no) <= r.to;
        }).map((s) => ({ shot_no: s.shot_no, id: s.id })),
        assets: assets.map((a) => ({ id: a.id, category: a.category, name: a.name })),
      };
    case 'storyboard_audit':
      return {
        ...base,
        chapter: { title: chapter.title },
        locks: plan ? { mode: plan.mode, aspect: plan.aspect, base: plan.base, seam: plan.seam, anchors: plan.anchors } : null,
        beats: ((plan && plan.beats) || []).map((b) => ({
          id: b.id, shotRange: b.shotRange, emotion: b.emotion, beatFunction: b.beatFunction,
        })),
        // 跨节拍边界状态（精简）：审核要能看出"上一拍结束时人在哪、朝哪"，
        // 但不需要整张卡 —— 整章十几拍各塞一张全卡会把审计输入撑爆。
        beatBoundaries: ((plan && plan.beats) || []).map((b) => {
          const r = parseRange(b.shotRange);
          if (!r) return { beat: b.id, shotRange: b.shotRange, endState: { available: false, reason: 'shotRange 无法解析' } };
          // 边界状态 = "这一拍结束时人和物在哪"，所以目标场景**就是这一拍最后一镜所在的场次**：
          // 只有把节拍自己的场景身份传进去，状态卡才会做真实比较（否则按 R2 的硬边界会拒绝交出状态）。
          const last = shots.filter((s) => Number(s.shot_no) >= r.from && Number(s.shot_no) <= r.to).pop();
          const card = buildStateCardAt({
            projectId: project.id, chapterId: chapter.id, beforeShotNo: r.to + 1,
            targetSceneKey: String((last && last.scene_key) || ''),
          });
          if (!card || !card.available) return { beat: b.id, shotRange: b.shotRange, endState: card || { available: false } };
          return {
            beat: b.id,
            shotRange: b.shotRange,
            endShotNo: card.shot.shot_no,
            scene_key: card.shot.scene_key,
            characters: card.characters.map((c) => ({
              name: c.name, position: c.position_abs, facing: c.facing, hand: c.hand_state,
            })),
            unknowns: card.unknowns,
          };
        }),
        scenes: listSceneStates(project.id).map((s) => ({
          scene_key: s.scene_key, scene_id: s.scene_id || '', axis_lock: s.axis_lock || null, fixtures: s.fixtures || [],
        })),
        // D02-65 P1-2 §六：审计必须读**结构化**站位与动作，不能只看画面文本。
        // 原来只给 story_shots 的画面字段 + 资产 role，审核看不到"人物在哪、朝哪、手上有什么"，
        // 只能从 visual 里猜 —— 这样的连续性审核等于没有依据。
        shots: shotFactsForAudit(shots),
      };
    case 'storyboard_repair':
      return {
        ...base,
        chapter: { title: chapter.title },
        locks: plan ? { mode: plan.mode, aspect: plan.aspect, base: plan.base, seam: plan.seam, anchors: plan.anchors } : null,
        beats: ((plan && plan.beats) || []).map((b) => ({ id: b.id, shotRange: b.shotRange, emotion: b.emotion })),
        // 只给被点名的镜 + 各一侧邻镜：修复要看衔接，但不许顺手重写整章
        findings: Array.isArray(prevEndState && prevEndState.findings) ? prevEndState.findings : [],
        shots: shotFactsForAudit(shots),
        scenes: listSceneStates(project.id).map((s) => ({
          scene_key: s.scene_key, scene_id: s.scene_id || '', axis_lock: s.axis_lock || null,
        })),
      };
    case 'video_prompt':
      return { ...base, chapter: { title: chapter.title }, shots: shots.map((s) => ({ shot_no: s.shot_no, id: s.id, hasPrompt: !!String(s.video_prompt || '').trim() })) };
    case 'music_plan':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, bgm: !!project.enable_bgm };
    default:
      return base;
  }
}

/** 从审计输出里抠出结构化 findings（不认"我觉得没问题"这种自然语言 PASS） */
export function parseAuditFindings(out) {
  const text = typeof out === 'string' ? out : JSON.stringify(out || '');
  const m = text.match(/\{[\s\S]*"findings"[\s\S]*\}/);
  if (!m) return { ok: false, parseError: '审计输出里没有 findings 结构化结果（不允许用自然语言 PASS 放行）', findings: [] };
  let parsed = null;
  try { parsed = JSON.parse(m[0]); } catch (e) { return { ok: false, parseError: 'findings JSON 解析失败：' + e.message, findings: [] }; }
  const findings = (Array.isArray(parsed.findings) ? parsed.findings : []).map((f) => ({
    code: String(f.code || 'CONTINUITY'),
    severity: String(f.severity) === 'blocking' ? 'blocking' : 'warning',
    shotNos: Array.isArray(f.shotNos) ? f.shotNos.map(Number).filter(Number.isFinite) : [],
    description: String(f.description || ''),
    expectedFix: String(f.expectedFix || ''),
  }));
  return { ok: true, findings, blocking: findings.filter((f) => f.severity === 'blocking'), warning: findings.filter((f) => f.severity === 'warning') };
}

/** 全章确定性校验：分开报，不合并成一个 PASS */
export function verifyChapter({ project, shots, plan }) {
  const nos = shots.map((s) => Number(s.shot_no));
  const continuous = nos.length > 0 && nos.every((n, i) => n === i + 1);
  const duplicate = nos.length !== new Set(nos).size;
  const lastRange = plan && Array.isArray(plan.beats) && plan.beats.length ? parseRange(plan.beats[plan.beats.length - 1].shotRange) : null;
  const expected = lastRange ? lastRange.to : nos.length;

  const states = listSceneStates(project.id);
  const keySet = new Set(states.map((s) => String(s.scene_key)));
  const idSet = new Set(states.map((s) => String(s.scene_id || '')).filter(Boolean));
  const missingSceneKey = shots.filter((s) => !s.scene_key || !keySet.has(String(s.scene_key))).map((s) => s.shot_no);
  const badSceneId = shots.filter((s) => s.scene_id && !idSet.has(String(s.scene_id))).map((s) => s.shot_no);
  // 有真实场景资产的镜，shot_assets 里必须真有 scene 引用
  const missingSceneRef = [];
  const q = getDb().prepare("SELECT COUNT(*) AS n FROM shot_assets WHERE shot_id = ? AND role = 'scene'");
  for (const s of shots) {
    if (!s.scene_id) continue;
    const n = Number(q.get(s.id)?.n || 0);
    if (n === 0) missingSceneRef.push(s.shot_no);
  }

  const over = [];
  for (const s of shots) {
    const dur = Number(s.story_duration) > 0 ? Number(s.story_duration) : 5;
    for (const field of ['dialogue', 'narration']) {
      const text = String(s[field] || '');
      if (!text.trim()) continue;
      const sp = dialogueSpeed(text, dur);
      if (sp.count && sp.count > sp.limit) over.push({ shot_no: s.shot_no, field, count: sp.count, unit: sp.unit, durationSec: dur, limit: sp.max });
    }
  }

  return {
    shots: nos.length,
    dataIntegrity: { ok: continuous && !duplicate, shotNoContinuous: continuous, duplicate, shotNos: nos },
    shotCoverage: { ok: continuous && nos.length === expected, expected, actual: nos.length },
    assetReferenceIntegrity: { ok: !missingSceneKey.length && !badSceneId.length && !missingSceneRef.length, missingSceneKey, badSceneId, missingSceneRef },
    speechRateIntegrity: { ok: over.length === 0, over },
    // 由 pipeline 在审计任务完成后回填
    continuityAudit: { ok: true, blocking: [], warning: [], parsed: false },
    coverageComplete: continuous && !duplicate && nos.length === expected,
  };
}

/**
 * 分镜门禁（D02-65 P1-2 R1 §二）：站位完整性 + **本轮新生成识别**。
 *
 * 旧实现只看"全章有没有 blocking 行"来推测历史数据 —— 新项目全章漏写也会被当成历史放行。
 * 现在以 checkpoint/Job 的**本轮生成起点**为依据：本轮创建或改过的镜 = 新生成，必须完整。
 * 来源无法判定时**不默认放行**。
 *
 * 人物完整性（§二）：`shot_blockings.character_id` 必须与该镜角色资产引用一一对应；
 * `in_frame=0` 仍算"存在"（画外不等于不存在）。
 */
function blockingGate({ projectId, chapterId, shots, jobId }) {
  if (!shots.length) return { ok: true, empty: true };
  const db = getDb();

  const cp = jobId ? (readPipeline(jobId).subtasks.storyboard_beat || {}) : {};
  let job = null;
  try { job = jobId ? Jobs.get(jobId) : null; } catch { job = null; }
  const roundStart = Number(cp.startedAt)
    || Number(job?.startedAt) || Number(job?.started_at)
    || Number(job?.createdAt) || Number(job?.created_at) || 0;
  if (!roundStart) {
    return {
      ok: false,
      message: '分镜门禁无法判定：找不到本轮生成的起始时间（checkpoint/Job 均无记录），'
        + '不能把缺站位的镜头当成历史数据放行。请重新运行本章节拍任务后再试。',
    };
  }

  const qMeta = db.prepare('SELECT created_at, updated_at FROM story_shots WHERE id = ?');
  const qBlocking = db.prepare('SELECT character_id, position_abs, facing, posture, in_frame FROM shot_blockings WHERE shot_id = ?');
  const qChars = db.prepare("SELECT asset_id FROM shot_assets WHERE shot_id = ? AND role = 'character'");

  const problems = [];
  const legacyShots = [];
  const sourceUnknown = [];
  let freshCount = 0;
  let verifiedCount = 0;

  for (const s of shots) {
    const meta = qMeta.get(s.id) || {};
    const created = Number(meta.created_at) || 0;
    const updated = Number(meta.updated_at) || 0;
    if (!created) { sourceUnknown.push(s.shot_no); }
    const isFresh = created >= roundStart || updated >= roundStart;
    if (isFresh) freshCount += 1;

    const rows = qBlocking.all(s.id);
    if (!rows.length) {
      if (isFresh) problems.push({ shot_no: s.shot_no, code: 'FRESH_NO_BLOCKING', message: '本轮生成的镜没有结构化站位' });
      else if (!created) problems.push({ shot_no: s.shot_no, code: 'SOURCE_UNKNOWN', message: '无法判定该镜来源，不能按历史数据放行' });
      else legacyShots.push(s.shot_no);
      continue;
    }

    // 人物完整性：以该镜真实角色资产引用为基准做双向比对。
    // 若该镜**没有任何角色资产引用**（异常数据/stub 直写库），这里不判"多角色"，
    // 只要求 blocking 行本身有效 —— 否则会把"资产绑定缺失"误报成"站位混入角色"。
    const want = new Set(qChars.all(s.id).map((x) => String(x.asset_id)));
    const got = new Set(rows.map((r) => String(r.character_id)));
    const missing = want.size ? [...want].filter((x) => !got.has(x)) : [];
    const extra = want.size ? [...got].filter((x) => !want.has(x)) : [];
    const empty = rows
      .filter((r) => !String(r.position_abs || '').trim() && !String(r.facing || '').trim() && !String(r.posture || '').trim())
      .map((r) => r.character_id);

    if (missing.length) {
      problems.push({ shot_no: s.shot_no, code: 'CHARACTER_MISSING', ids: missing, message: '本镜角色缺少站位行' });
    }
    if (extra.length) {
      problems.push({ shot_no: s.shot_no, code: 'CHARACTER_UNEXPECTED', ids: extra, message: '站位里出现了不属于本镜的角色' });
    }
    if (empty.length) {
      problems.push({ shot_no: s.shot_no, code: 'BLOCKING_EMPTY_FIELDS', ids: empty, message: '站位行位置/朝向/姿态全空' });
    }
    if (!missing.length && !extra.length && !empty.length) verifiedCount += 1;
  }

  if (problems.length) {
    const brief = problems.slice(0, 8).map((p) => '镜' + p.shot_no + '[' + p.code + ']' + (p.message || '')).join('；');
    return {
      ok: false,
      problems,
      message: '分镜门禁未通过（' + problems.length + ' 项）：' + brief
        + (problems.length > 8 ? ' 等' : '')
        + '。请回到对应 storyboard_beat 补齐/修正 blocking 后重跑；不得带病生成视频提示词。',
    };
  }

  if (!freshCount && legacyShots.length) {
    return {
      ok: true, legacy: true, legacyShots,
      warning: '本章 ' + legacyShots.length + ' 镜均为历史数据（创建/更新早于本轮生成起点），本次不阻断；'
        + '但提示词阶段拿不到结构化站位，只能按文字推断 —— 建议先补 blocking。',
    };
  }

  return { ok: true, verified: verifiedCount, fresh: freshCount };
}

/**
 * 位移限制门禁（D02-65 R2 任务 C）。
 *
 * `set_storyboard` 把无法落库的「位移仅限：…」记进 `checkpoint.pendingDisplacements`，
 * 但"记下来"不等于"挡住了"。这里把它变成真门禁：
 *   · 只看**本章**、状态为 `unresolved_blocking` 的记录；
 *   · 记录对应的镜若已被删除 ⇒ 视为自动解除（不留永久死锁）；
 *   · 只拦受影响的镜，不冻结整章（返回 shotNos 由调用方精确处置）。
 *
 * @returns {{ok:boolean, records:Array, blockedShotNos:number[], blockedShotIds:string[], autoResolved:number}}
 */
function displacementGate({ chapterId, jobId }) {
  if (!jobId) return { ok: true, records: [], blockedShotNos: [], blockedShotIds: [], autoResolved: 0 };
  const cp = Jobs.get(jobId)?.checkpoint || {};
  const all = Array.isArray(cp.pendingDisplacements) ? cp.pendingDisplacements : [];
  const db = getDb();
  const exists = db.prepare('SELECT id, shot_no FROM story_shots WHERE id = ?');
  const records = [];
  const autoResolved = [];
  for (const item of all) {
    if (item.status !== 'unresolved_blocking') continue;
    if (String(item.chapter_id || '') !== String(chapterId)) continue;
    if (item.shot_id) {
      const row = exists.get(item.shot_id);
      if (!row) { autoResolved.push(item); continue; }
      records.push({ ...item, shot_no: Number(row.shot_no) || item.shot_no });
      continue;
    }
    // 老记录没有 shot_id：按镜号匹配本章（兼容 R1 之前写的记录）
    const row = db.prepare('SELECT id FROM story_shots WHERE chapter_id = ? AND shot_no = ?')
      .get(chapterId, Number(item.shot_no));
    if (!row) { autoResolved.push(item); continue; }
    records.push({ ...item, shot_id: row.id });
  }
  if (autoResolved.length) {
    // 镜已不存在 ⇒ 该约束失去对象，落一个解除态（有依据，不是静默清空）
    const next = all.map((x) => (autoResolved.some((a) => a === x)
      ? { ...x, status: 'resolved', resolvedBy: 'shot-deleted', resolvedAt: Date.now() }
      : x));
    try { Jobs.update(jobId, { checkpoint: { ...cp, pendingDisplacements: next } }); } catch { /* 观测失败不误停机 */ }
  }
  return {
    ok: records.length === 0,
    records,
    blockedShotNos: [...new Set(records.map((r) => Number(r.shot_no)).filter((n) => Number.isFinite(n)))],
    blockedShotIds: records.map((r) => String(r.shot_id || '')).filter(Boolean),
    autoResolved: autoResolved.length,
  };
}

/** 修复轮次与历史写进 checkpoint.repair（重启/换 Session 都按这个计数） */
function persistRepair(jobId, patch) {
  try {
    const cp = Jobs.get(jobId)?.checkpoint || {};
    Jobs.update(jobId, { checkpoint: { ...cp, repair: { ...(cp.repair || {}), ...patch, at: Date.now() } } });
  } catch { /* 观测失败不中断主流程 */ }
}

/** 修复结束仍不通过 ⇒ 生成明确 Gate（等用户处理，不假装继续） */
function buildRepairGate({ jobId, projectId, chapterTitle, blockingNow, rounds, maxRounds, stopReason, skill }) {
  const nos = [...new Set(blockingNow.flatMap((f) => f.shotNos))].filter(Number.isFinite);
  const reason = '连续性审计仍有 ' + blockingNow.length + ' 条 blocking 未解决（'
    + (stopReason === 'no-progress' ? '连续修复无进展' : '已达修复上限 ' + rounds + '/' + maxRounds)
    + '），已停止自动修复';
  return normalizeGateRequest({
    jobId, projectId, chapter: chapterTitle,
    taskType: 'storyboard_audit', taskId: 'storyboard_audit',
    skill: skill || '',
    kind: GATE_STATUS.NEEDS_REPAIR,
    reason,
    requiredDecision: {
      options: ['按 finding 手工修改分镜后重跑', '放宽该规则（需说明理由）', '终止本次生产'],
    },
    affectedShotNos: nos,
    detail: blockingNow.map((f) => '[' + f.code + '] 镜' + (f.shotNos.join('、') || '?') + '：' + f.description
      + '（期望：' + (f.expectedFix || '') + '；已修 ' + f.attemptCount + ' 次）').join('\n'),
  });
}

/**
 * 跑一个章节的整条 LLM 子任务链。
 *
 * @param {object} p
 * @param {(args:object)=>Promise<any>} [p.runner] 注入点：测试传 stub，生产用 runAgent
 * @returns {Promise<{chapter:string, status:string, subtasks:object, metrics:Array, verification:object|null, paused?:boolean, gates?:Array}>}
 */
export async function runChapterPipeline({
  projectId, chapter, jobId, onProgress, isAborted, runner, renderDisabled = true,
  // only：只跑指定子任务（旧入口「剧本抽取」复用同一条 Skill/Gate 通道，不另起一套）
  // skipVerify：单任务模式下不做全章校验（它本来就不是"整章完成"）
  only = null, skipVerify = false,
} = {}) {
  const project = Projects.get(projectId);
  if (!project) throw new Error('项目不存在：' + projectId);
  const row = Chapters.list(projectId).find((c) => c.title === chapter || c.id === chapter);
  if (!row) throw new Error('章节不存在：' + chapter);

  const script = String(row.script || '');
  if (!script.trim()) {
    const e = new Error('章节「' + row.title + '」还没有剧本：LLM 子任务需要剧本作为唯一剧情蓝本（请先跑剧本生成/导入）');
    e.code = 'CHAPTER_SCRIPT_REQUIRED';
    throw e;
  }
  const sourceHash = sha(script);
  const report = (patch) => { if (onProgress) onProgress(patch); };
  const metrics = [];
  const results = {};
  const gates = [];

  const pauseWith = (gate) => {
    gates.push(gate);
    // Job 状态必须跟着走：否则界面把它当"运行中"，用户既看不到 Gate 面板、也等不到它结束
    // （D02-65 R2 实测：真实审计提出 needs_repair 后 Job 仍显示 running，等待态被当成在跑）
    try { Jobs.update(jobId, { status: gate.kind, phase: '等待处理', detail: String(gate.reason || '').slice(0, 200) }); } catch { /* 记录失败不影响返回 */ }
    return {
      chapter: row.title,
      status: gate.kind,
      paused: true,
      gates,
      subtasks: readPipeline(jobId).subtasks,
      metrics,
      verification: null,
    };
  };

  /**
   * 跑一次"临时会话"（修复 / 复审）：与主循环同一条 Skill 与工具通道，只是不进默认顺序。
   * 独立 sessionId、不接任何旧 messages —— 修复和复审不能共享上下文，否则等于自己审自己。
   */
  const runSubtaskSession = async (tt, { snapshot = null, extraInput = '' } = {}) => {
    const def2 = subtaskDef(tt);
    const { pkg: p2, audit: a2 } = loadPkg(tt, project);
    const snap = snapshot || snapshotFor({
      taskType: tt, chapter: row, project, plan: readPlan(projectId, row.title),
      shots: shotsOfChapter(projectId, row.id), assets: Assets.list(projectId),
    });
    const sysPrompt = buildSubtaskSystemPrompt({ taskType: tt, pkg: p2, meta: { videoModel: project.video_model, chapter: row.title } });
    const userInput2 = buildSubtaskUserInput({
      taskType: tt, snapshot: snap, injectedCount: p2.skillFiles.length, decisions: decisionsFor(jobId, tt, tt),
    }) + (extraInput ? '\n\n' + extraInput : '');
    const sid = crypto.randomUUID();
    const t0 = Date.now();
    report({ phase: def2.label, detail: '独立会话 ' + sid.slice(0, 8) });
    try {
      const out2 = await runner({
        projectId, chapter: row.title, jobId,
        taskType: tt, taskId: tt, sessionId: sid,
        taskInput: userInput2, taskSnapshot: snap,
        taskInputHash: sha(JSON.stringify({ tt, extra: extraInput, at: t0 })),
        systemPrompt: sysPrompt,
        skillText: buildRuleText({ taskType: tt, pkg: p2 }),
        skillBundle: {
          controllerSkill: p2.controllerSkill, stageSkill: p2.stageSkill,
          conditionalSkills: p2.conditionalSkills, referenceFiles: p2.skillFiles,
          injected: p2.skillFiles, audit: a2,
        },
        toolSet: def2.tools,
        renderDisabled, isAborted, onProgress: report,
      });
      metrics.push({
        taskType: tt, sessionId: sid,
        systemPromptChars: sysPrompt.length, userPromptChars: userInput2.length,
        injectedRefs: p2.skillFiles, injectedChars: p2.chars, skillSignature: skillSignature(p2),
        ms: Date.now() - t0, usage: usageOf(sid),
      });
      recordLedger(jobId, sid, tt, tt);
      return { out: out2, sessionId: sid, pkg: p2 };
    } catch (e) {
      recordLedger(jobId, sid, tt, tt);
      if (e && e.code === 'AGENT_GATE_PAUSE') {
        mergeTask(jobId, tt, { status: 'paused', gateId: e.gate.gateId, gateKind: e.gate.kind });
        return { paused: pauseWith(e.gate) };
      }
      mergeTask(jobId, tt, { status: 'failed', error: e.message, finishedAt: Date.now() });
      throw e;
    }
  };

  // manual 子任务（如 storyboard_repair）不进默认顺序：它只能被修复循环显式调用
  const runnable = SUBTASKS.filter((d) => !d.manual);
  const taskList = Array.isArray(only) && only.length ? SUBTASKS.filter((d) => only.includes(d.taskType)) : runnable;  for (const def of taskList) {
    if (isAborted && isAborted()) return { chapter: row.title, status: 'aborted', subtasks: readPipeline(jobId).subtasks, metrics, verification: null };
    const taskType = def.taskType;
    const cp = readPipeline(jobId).subtasks[taskType] || {};
    // 提示词阶段的位移门禁状态（只拦受影响镜，不冻结整章）
    let promptGuard = null;

    // 条件执行：不满足条件就明确 skipped，不调模型
    if (def.when && !def.when({ project })) {
      mergeTask(jobId, taskType, { status: 'skipped', reason: def.skipReason || '条件不满足', finishedAt: Date.now() });
      results[taskType] = { skipped: def.skipReason || '条件不满足' };
      continue;
    }
    // 剧本变了 ⇒ 下游全部失效（sourceHash 不一致就不许复用），同时旧 Gate 一并作废
    if (cp.status === 'done' && cp.sourceHash && cp.sourceHash !== sourceHash) {
      mergeTask(jobId, taskType, { status: 'pending', invalidated: 'source-changed' });
      invalidateGatesOfTask(jobId, taskType, 'source-changed');
    }

    const assets = Assets.list(projectId);

    // ── 分镜门禁（D02-65 P1-2 §七）：提示词阶段开始前，结构化站位必须完整 ──
    // 放在任务执行前（而不是审计里），因为它是"能不能进入下一阶段"的硬条件；
    // 存量项目（全章无站位）只 warning 不阻断，避免老数据被一刀切判死。
    if (taskType === 'video_prompt') {
      const g = blockingGate({ projectId, chapterId: row.id, shots: shotsOfChapter(projectId, row.id), jobId });
      if (!g.ok) {
        const e = new Error(g.message);
        e.code = 'BLOCKING_GATE_FAILED';
        e.detail = { missingShotNos: g.missing };
        throw e;
      }
      if (g.warning) report({ phase: '分镜门禁', detail: g.warning });

      // ── 位移门禁（D02-65 R2 任务 C）：未闭合的「位移仅限」不许进入提示词 ──
      const dg = displacementGate({ chapterId: row.id, jobId });
      if (dg.records.length) {
        const nos = dg.blockedShotNos;
        promptGuard = {
          blocked: nos,
          // video_prompt 在 legacy `shots`（段）上，不在 story_shots ⇒ 经 segment_id 反查；
          // 一段多镜时以段为单位拦（这正是"受影响生成段"的粒度）
          before: new Map(getDb().prepare(
            'SELECT s.shot_no, g.video_prompt FROM story_shots s LEFT JOIN shots g ON g.id = s.segment_id WHERE s.chapter_id = ?',
          ).all(row.id).map((s) => [Number(s.shot_no), sha(String(s.video_prompt || ''))])),
        };
        report({
          phase: '位移门禁',
          detail: '未闭合位移限制 ' + dg.records.length + ' 条（镜 ' + nos.join('、') + '）：这些镜本次不生成提示词',
        });
        try {
          const cpNow = Jobs.get(jobId)?.checkpoint || {};
          Jobs.update(jobId, {
            checkpoint: {
              ...cpNow,
              renderBlocked: { shotNos: nos, reason: 'unresolved displacement constraint', at: Date.now() },
            },
          });
        } catch { /* 观测失败不误停机 */ }
      } else if (dg.autoResolved) {
        report({ phase: '位移门禁', detail: dg.autoResolved + ' 条记录对应的镜已删除，自动解除' });
      }
    }

    // ── 节拍任务：按 plan 的 beats 逐个独立会话 ─────────────────────────────
    if (taskType === 'storyboard_beat') {
      const plan = readPlan(projectId, row.title);
      if (!plan || !Array.isArray(plan.beats) || !plan.beats.length) {
        const e = new Error('锁档里没有节拍表：无法按节拍拆分镜（先完成 storyboard_plan）');
        e.code = 'PIPELINE_PLAN_MISSING';
        throw e;
      }
      const beats = plan.beats;
      const beatCp = cp.beats && typeof cp.beats === 'object' ? cp.beats : {};
      const beatResults = [];
      for (let i = 0; i < beats.length; i += 1) {
        if (isAborted && isAborted()) break;
        const beat = beats[i];
        const key = 'beat_' + String(i + 1).padStart(3, '0');
        const inputHash = sha(JSON.stringify({ beat, sourceHash, locks: plan.seam }));
        if (beatCp[key] && beatCp[key].status === 'done' && beatCp[key].inputHash === inputHash) {
          beatResults.push({ beat: key, resumed: true });
          continue;
        }
        // 这个节拍上还有未处理的 Gate ⇒ 直接以等待态返回，不重新调模型
        const blocked = pendingGates(jobId).find((g) => g.taskType === taskType && g.taskId === key);
        if (blocked) return pauseWith(blocked);

        const shotList = shotsOfChapter(projectId, row.id);
        const r0 = parseRange(beat.shotRange);
        const decisions = decisionsFor(jobId, taskType, key);
        const sessionId = crypto.randomUUID();
        const startedAt = Date.now();
        report({ phase: '节拍 ' + (i + 1) + '/' + beats.length, detail: '镜 ' + beat.shotRange + ' · ' + (beat.emotion || '') });
        mergeTask(jobId, taskType, { status: 'running', attempt: Number(beatCp[key]?.attempt || 0) + 1, sessionId, startedAt, sourceHash });

        const { pkg, audit } = loadPkg(taskType, project);
        const snapshot = snapshotFor({
          taskType, chapter: row, project, plan, beat, beats, shots: shotList, assets,
          prevEndState: prevBeatEndState(projectId, row.id, r0 ? r0.from : NaN, String(beat.scene_key || beat.sceneKey || '')),
        });
        const systemPrompt = buildSubtaskSystemPrompt({ taskType, pkg, meta: { videoModel: project.video_model, chapter: row.title } });
        const userInput = buildSubtaskUserInput({ taskType, snapshot, injectedCount: pkg.skillFiles.length, decisions });
        let out;
        try {
          out = await runner({
            projectId, chapter: row.title, jobId,
            taskType, taskId: key, sessionId,
            taskInput: userInput,
            taskSnapshot: snapshot,
            taskInputHash: inputHash,
            systemPrompt,
            // D02-64 P0：把"规则正文"单独交给运行时，账本才能量出规则占多少（不改注入内容）
            skillText: buildRuleText({ taskType, pkg }),
            skillBundle: {
              controllerSkill: pkg.controllerSkill, stageSkill: pkg.stageSkill,
              conditionalSkills: pkg.conditionalSkills, referenceFiles: pkg.skillFiles,
              injected: pkg.skillFiles, audit,
            },
            toolSet: def.tools,
            renderDisabled, isAborted,
            onProgress: report,
          });
        } catch (e) {
          // 失败/暂停也要留账本：最该看的就是"异常那次用了多少、涨到哪一步"
          recordLedger(jobId, sessionId, taskType, key);
          if (e && e.code === 'AGENT_GATE_PAUSE') {
            mergeTask(jobId, taskType, { status: 'paused', gateId: e.gate.gateId, gateKind: e.gate.kind });
            metrics.push({ taskType: taskType + ':' + key, sessionId, gate: e.gate.gateId, ms: Date.now() - startedAt, usage: usageOf(sessionId) });
            return pauseWith(e.gate);
          }
          mergeTask(jobId, taskType, { status: 'failed', error: e.message, finishedAt: Date.now() });
          throw e;
        }

        const shotsAfter = shotsOfChapter(projectId, row.id);
        const covered = r0 ? shotsAfter.filter((s) => Number(s.shot_no) >= r0.from && Number(s.shot_no) <= r0.to).length : 0;
        const ok = covered > 0;
        const outputHash = sha(shotsAfter.map((s) => s.shot_no + '|' + s.id).join(','));
        // §B6：每次写之前读**最新** checkpoint，只合并当前这一格。
        const freshBeats = (readPipeline(jobId).subtasks[taskType] || {}).beats || {};
        mergeTask(jobId, taskType, {
          ...(ok ? { status: 'running', gateId: '', gateKind: '' } : { status: 'failed', error: '该节拍没有写出任何镜头（shotRange ' + beat.shotRange + '）' }),
          beats: {
            ...freshBeats,
            [key]: { status: ok ? 'done' : 'failed', sessionId, inputHash, outputHash, covered, finishedAt: Date.now() },
          },
        });
        metrics.push({
          taskType: taskType + ':' + key, sessionId,
          systemPromptChars: systemPrompt.length, userPromptChars: userInput.length,
          injectedRefs: pkg.skillFiles, injectedChars: pkg.chars, skillSignature: skillSignature(pkg),
          shotsWritten: covered,
          ms: Date.now() - startedAt,
          usage: usageOf(sessionId),
        });
        recordLedger(jobId, sessionId, taskType, key);
        if (!ok) {
          const e = new Error('节拍 ' + beat.shotRange + ' 未写入任何镜头，已停止后续节拍');
          e.code = 'BEAT_WRITE_EMPTY';
          throw e;
        }
        beatResults.push({ beat: key, covered, sessionId });
      }
      const doneAll = beatResults.filter((b) => b.resumed || b.covered > 0).length;
      mergeTask(jobId, taskType, { status: doneAll === beats.length ? 'done' : 'failed', sourceHash, sessionId: null, finishedAt: Date.now() });
      results[taskType] = beatResults;
      continue;
    }

    // ── 普通任务：一次独立会话 ──────────────────────────────────────────────
    const inputHash = sha(JSON.stringify({ taskType, sourceHash }));
    if (cp.status === 'done' && cp.inputHash === inputHash) {
      results[taskType] = { resumed: true };
      continue;
    }
    const blockedHere = pendingGates(jobId).find((g) => g.taskType === taskType);
    if (blockedHere) return pauseWith(blockedHere);

    const plan = taskType === 'storyboard_plan' ? null : readPlan(projectId, row.title);
    const decisions = decisionsFor(jobId, taskType, taskType);
    const sessionId = crypto.randomUUID();
    const startedAt = Date.now();
    report({ phase: def.label, detail: def.prompt.slice(0, 40) });
    mergeTask(jobId, taskType, { status: 'running', attempt: Number(cp.attempt || 0) + 1, sessionId, startedAt, sourceHash, inputHash });

    const { pkg, audit } = loadPkg(taskType, project);
    const snap = snapshotFor({ taskType, chapter: row, project, plan, shots: shotsOfChapter(projectId, row.id), assets });
    const systemPrompt = buildSubtaskSystemPrompt({ taskType, pkg, meta: { videoModel: project.video_model, chapter: row.title } });
    const userInput = buildSubtaskUserInput({ taskType, snapshot: snap, injectedCount: pkg.skillFiles.length, decisions });
    // 被位移门禁拦下的镜：把"禁止生成"作为硬约束写进输入（然后还会做事后核对，不只靠模型自觉）
    const promptInput = promptGuard && promptGuard.blocked.length
      ? userInput + '\n\n【硬约束 · 位移门禁】镜 ' + promptGuard.blocked.join('、')
        + ' 有未闭合的位移限制（现有 schema 无权威落点），本次**不得**为这些镜生成或修改视频提示词。'
        + '其余镜正常生成。'
      : userInput;

    let out;
    try {
      out = await runner({
        projectId, chapter: row.title, jobId,
        taskType, taskId: taskType, sessionId,
        taskInput: promptInput, taskSnapshot: snap, taskInputHash: inputHash,
        systemPrompt,
        skillText: buildRuleText({ taskType, pkg }),
        skillBundle: {
          controllerSkill: pkg.controllerSkill, stageSkill: pkg.stageSkill,
          conditionalSkills: pkg.conditionalSkills, referenceFiles: pkg.skillFiles,
          injected: pkg.skillFiles, audit,
        },
        toolSet: def.tools,
        renderDisabled, isAborted, onProgress: report,
      });
    } catch (e) {
      recordLedger(jobId, sessionId, taskType, taskType);   // 失败/暂停也要留账本
      if (e && e.code === 'AGENT_GATE_PAUSE') {
        mergeTask(jobId, taskType, { status: 'paused', gateId: e.gate.gateId, gateKind: e.gate.kind });
        metrics.push({ taskType, sessionId, gate: e.gate.gateId, ms: Date.now() - startedAt, usage: usageOf(sessionId) });
        return pauseWith(e.gate);
      }
      mergeTask(jobId, taskType, { status: 'failed', error: e.message, finishedAt: Date.now() });
      throw e;
    }

    // 审计任务：必须解析出结构化 findings 才算过；blocking 先尝试**有限局部修复**，修不好才停
    if (taskType === 'storyboard_audit') {
      const auditResult = parseAuditFindings(out);
      let reg = registerFindings(jobId, row.id, auditResult.findings, {
        parsed: auditResult.ok, parseError: auditResult.parseError || '',
      });
      mergeTask(jobId, taskType, {
        status: 'done', finishedAt: Date.now(), error: '',
        audit: {
          parsed: auditResult.ok, parseError: auditResult.parseError || '',
          findings: reg.findings, counts: reg.counts,
        },
      });
      results[taskType] = { ok: true, audit: auditResult, findings: reg.findings, counts: reg.counts };
      metrics.push({
        taskType, sessionId,
        systemPromptChars: systemPrompt.length, userPromptChars: userInput.length,
        injectedRefs: pkg.skillFiles, injectedChars: pkg.chars, skillSignature: skillSignature(pkg),
        ms: Date.now() - startedAt,
        usage: usageOf(sessionId),
      });
      recordLedger(jobId, sessionId, taskType, taskType);

      if (!auditResult.ok) {
        // 解析失败按未通过处理：不是 failed（不是崩溃），而是需要人看一眼的 needs_repair
        return {
          chapter: row.title, status: 'needs_repair', paused: true, gates,
          audit: auditResult, subtasks: readPipeline(jobId).subtasks, metrics, verification: null,
        };
      }

      // ── 任务 D：有限局部修复（默认 2 轮，可用 project.repairMaxRounds 调小/关闭）──
      const maxRounds = Math.max(0, Math.min(3, Number(project.repairMaxRounds ?? 2)));
      let blockingNow = reg.findings.filter((f) => f.severity === 'blocking' && f.status === 'open');
      const repairCp = readPipeline(jobId).repair || { rounds: 0, history: [] };
      let rounds = Number(repairCp.rounds || 0);
      const history = Array.isArray(repairCp.history) ? [...repairCp.history] : [];
      let stopReason = '';

      while (blockingNow.length && rounds < maxRounds) {
        rounds += 1;
        const round = rounds;
        bumpAttempts(jobId, blockingNow.map((f) => f.fingerprint));
        mergeTask(jobId, 'storyboard_repair', {
          status: 'running', round, at: Date.now(),
          findings: blockingNow.map((f) => ({ fingerprint: f.fingerprint, code: f.code, shotNos: f.shotNos })),
        });
        report({ phase: '分镜局部修复', detail: '第 ' + round + '/' + maxRounds + ' 轮，blocking ' + blockingNow.length + ' 条' });

        // 只把被点名的镜（±1 邻镜）交给修复会话
        const affected = [...new Set(blockingNow.flatMap((f) => f.shotNos))].filter((n) => Number.isFinite(n));
        const allShots = shotsOfChapter(projectId, row.id);
        const focus = new Set();
        for (const n of affected) { focus.add(n - 1); focus.add(n); focus.add(n + 1); }
        const repairShots = allShots.filter((s) => focus.has(Number(s.shot_no)));
        const repairSnap = snapshotFor({
          taskType: 'storyboard_repair', chapter: row, project, plan: readPlan(projectId, row.title),
          shots: repairShots, assets: Assets.list(projectId),
          prevEndState: {
            findings: blockingNow.map((f) => ({
              code: f.code, shotNos: f.shotNos, description: f.description,
              expectedFix: f.expectedFix, severity: f.severity,
            })),
          },
        });

        const repairCall = await runSubtaskSession('storyboard_repair', {
          snapshot: repairSnap,
          extraInput: '【本轮必须修的 findings】\n' + blockingNow.map((f, i) => (i + 1) + '. [' + f.code + '] 镜 '
            + (f.shotNos.join('、') || '?') + '：' + f.description + '（期望：' + (f.expectedFix || '按规则修正') + '）').join('\n'),
        });
        if (repairCall.paused) return repairCall.paused;
        mergeTask(jobId, 'storyboard_repair', {
          status: 'done', finishedAt: Date.now(), sessionId: repairCall.sessionId,
          output: String(repairCall.out || '').slice(0, 800),
        });

        // 修完必须**重新审计**（新会话）：不允许"修完就算过"
        const reAudit = await runSubtaskSession('storyboard_audit', {});
        if (reAudit.paused) return reAudit.paused;
        const reResult = parseAuditFindings(reAudit.out);
        if (!reResult.ok) {
          mergeTask(jobId, taskType, {
            status: 'done',
            audit: { parsed: false, parseError: reResult.parseError || '', findings: reg.findings, counts: reg.counts },
          });
          history.push({ round, findingsBefore: blockingNow.length, findingsAfter: null, progressed: false, parseError: reResult.parseError });
          persistRepair(jobId, { rounds, history, stopReason: 'reaudit-parse-failed' });
          return {
            chapter: row.title, status: 'needs_repair', paused: true, gates,
            audit: reResult, subtasks: readPipeline(jobId).subtasks, metrics, verification: null,
          };
        }
        const reReg = registerFindings(jobId, row.id, reResult.findings, { parsed: true });
        const reBlocking = reReg.findings.filter((f) => f.severity === 'blocking' && f.status === 'open');
        const progressed = reBlocking.length < blockingNow.length;
        history.push({
          round,
          findingsBefore: blockingNow.length,
          findingsAfter: reBlocking.length,
          before: blockingNow.map((f) => f.fingerprint),
          after: reBlocking.map((f) => f.fingerprint),
          progressed,
        });
        persistRepair(jobId, { rounds, history, stopReason: progressed ? '' : 'no-progress' });
        mergeTask(jobId, taskType, {
          status: 'done', finishedAt: Date.now(),
          audit: {
            parsed: true, parseError: '', findings: reReg.findings, counts: reReg.counts,
            rounds, lastRepairProgressed: progressed,
          },
        });
        results[taskType] = { ok: true, audit: reResult, findings: reReg.findings, counts: reReg.counts, rounds };
        if (!progressed) {
          stopReason = 'no-progress';
          blockingNow = reBlocking;
          break;
        }
        blockingNow = reBlocking;
      }

      if (blockingNow.length) {
        if (!stopReason) stopReason = rounds >= maxRounds ? 'max-rounds' : 'unknown';
        markStopped(jobId, blockingNow.map((f) => f.fingerprint), stopReason);
        const gate = buildRepairGate({
          jobId, projectId, chapterTitle: row.title,
          blockingNow, rounds, maxRounds, stopReason, skill: pkg.controllerSkill,
        });
        try { saveGate(jobId, gate); } catch { /* Gate 落库失败不吞掉主错误 */ }
        // 同上：停在 Gate 时 Job 必须是等待态，不能留在 running
        try {
          Jobs.update(jobId, { status: 'needs_repair', phase: '等待修复', detail: String(gate.reason || '').slice(0, 200) });
        } catch { /* noop */ }
        report({
          phase: '连续性审计',
          detail: 'blocking ' + blockingNow.length + ' 条未解决（' + stopReason + '，已修 ' + rounds + '/' + maxRounds
            + ' 轮），停止进入提示词阶段',
        });
        return {
          chapter: row.title, status: 'needs_repair', paused: true, gates: [gate],
          audit: { ok: true, blocking: blockingNow, warning: [], findings: blockingNow },
          repair: { rounds, maxRounds, stopReason, history },
          subtasks: readPipeline(jobId).subtasks, metrics, verification: null,
        };
      }
      continue;
    }

    // ── 位移门禁事后核对（任务 C）：模型可能不听话，必须查真实库 ─────────────
    if (promptGuard && promptGuard.blocked.length) {
      const after = getDb().prepare(
        'SELECT s.shot_no, s.segment_id, g.video_prompt FROM story_shots s LEFT JOIN shots g ON g.id = s.segment_id WHERE s.chapter_id = ?',
      ).all(row.id);
      const violated = [];
      for (const s of after) {
        const no = Number(s.shot_no);
        if (!promptGuard.blocked.includes(no)) continue;
        const before = promptGuard.before.get(no);
        const now = sha(String(s.video_prompt || ''));
        if (before !== now) violated.push(no);
      }
      if (violated.length) {
        mergeTask(jobId, taskType, {
          status: 'failed',
          error: '位移门禁被违反：镜 ' + violated.join('、') + ' 有未闭合位移限制却写了提示词',
        });
        const e = new Error('位移门禁被违反：镜 ' + violated.join('、')
          + ' 存在未闭合的位移限制，本次却被写入了视频提示词。已停止（不进入渲染）；'
          + '请补齐/解除该镜的位移约束后重跑提示词阶段。');
        e.code = 'DISPLACEMENT_GATE_VIOLATION';
        e.detail = { shotNos: violated, blocked: promptGuard.blocked };
        throw e;
      }
      report({ phase: '位移门禁', detail: '核对通过：被拦镜 ' + promptGuard.blocked.join('、') + ' 未被写入提示词' });
    }

    mergeTask(jobId, taskType, { status: 'done', finishedAt: Date.now(), error: '', outputHash: sha(typeof out === 'string' ? out : JSON.stringify(out || '')) });
    results[taskType] = { ok: true, summary: String(typeof out === 'string' ? out : JSON.stringify(out || '')).slice(0, 300) };
    metrics.push({
      taskType, sessionId,
      systemPromptChars: systemPrompt.length, userPromptChars: userInput.length,
      injectedRefs: pkg.skillFiles, injectedChars: pkg.chars, skillSignature: skillSignature(pkg),
      ms: Date.now() - startedAt,
      usage: usageOf(sessionId),
    });
    recordLedger(jobId, sessionId, taskType, taskType);
  }

  if (skipVerify) {
    return { chapter: row.title, status: 'done', subtasks: readPipeline(jobId).subtasks, metrics, verification: null };
  }

  // ── 全章最终校验：五个维度分开报，不合并成一个 PASS ──────────────────────
  const finalShots = shotsOfChapter(projectId, row.id);
  const plan = readPlan(projectId, row.title);
  const verification = verifyChapter({ project, shots: finalShots, plan });
  const auditCp = readPipeline(jobId).subtasks.storyboard_audit || {};
  const findings = (auditCp.audit && auditCp.audit.findings) || [];
  verification.continuityAudit = {
    ok: !!auditCp.audit && auditCp.audit.parsed === true && findings.filter((f) => f.severity === 'blocking').length === 0,
    parsed: !!(auditCp.audit && auditCp.audit.parsed),
    blocking: findings.filter((f) => f.severity === 'blocking'),
    warning: findings.filter((f) => f.severity === 'warning'),
    skipped: auditCp.status === 'skipped',
  };

  const failedDims = ['dataIntegrity', 'shotCoverage', 'assetReferenceIntegrity', 'speechRateIntegrity']
    .filter((k) => verification[k] && verification[k].ok === false);
  if (failedDims.length || !verification.continuityAudit.ok) {
    const e = new Error('全章校验不通过：' + [...failedDims, verification.continuityAudit.ok ? '' : 'continuityAudit'].filter(Boolean).join(', '));
    e.code = 'CHAPTER_VERIFY_FAILED';
    e.detail = verification;
    throw e;
  }
  return { chapter: row.title, status: 'done', subtasks: readPipeline(jobId).subtasks, metrics, verification };
}

/**
 * Gate 处理后的恢复入口：**不带任何旧的 messages**，只是把同一个 Job 再跑一遍。
 * 已完成且 inputHash 未变的子任务由 runChapterPipeline 自己跳过。
 */
export async function resumeChapterPipeline(opts = {}) {
  const pending = pendingGates(opts.jobId);
  if (pending.length) {
    return {
      chapter: opts.chapter || '', status: pending[0].kind, paused: true, gates: pending,
      subtasks: readPipeline(opts.jobId).subtasks, metrics: [], verification: null,
    };
  }
  return runChapterPipeline(opts);
}

export { readPipeline, mergeTask };
