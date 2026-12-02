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
import { SUBTASKS, PIPELINE_VERSION } from './agent-subtasks.js';
import { buildSubtaskSystemPrompt, buildSubtaskUserInput, buildRuleText } from './subtask-prompt.js';
import { loadSkillPackage, stageOfTask, packageAudit, skillSignature } from './skill-package.js';
import { summaryOf } from './context-ledger.js';
import { pendingGates, decisionsFor, invalidateGatesOfTask, GatePauseSignal, GATE_STATUS } from './production-gate.js';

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
          const card = buildStateCardAt({ projectId: project.id, chapterId: chapter.id, beforeShotNo: r.to + 1 });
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
        shots: shots.map((s) => {
          const db = getDb();
          const blockings = db.prepare(
            'SELECT b.character_id, a.name AS name, b.position_abs, b.anchor_object, b.behind_object, b.facing,'
            + ' b.gaze_target, b.posture, b.hand_state, b.current_task, b.in_frame'
            + ' FROM shot_blockings b LEFT JOIN assets a ON a.id = b.character_id WHERE b.shot_id = ?',
          ).all(s.id);
          const actions = db.prepare(
            'SELECT actor_id, action_type, is_primary, t_from, t_to, end_state FROM shot_actions WHERE shot_id = ? ORDER BY t_from',
          ).all(s.id).map((a) => ({
            actor_id: a.actor_id, action_type: a.action_type, is_primary: Number(a.is_primary) === 1,
            t_from: Number(a.t_from) || 0, t_to: Number(a.t_to) || 0,
            end_state: (() => { try { return JSON.parse(a.end_state || '{}'); } catch { return null; } })(),
          }));
          return {
            shot_no: s.shot_no, scene_key: s.scene_key, scene_uid: s.scene_uid, scene_id: s.scene_id,
            shot_size: s.shot_size, cam_direction: s.cam_direction, movement: s.movement,
            visual_content: s.visual_content, dialogue: s.dialogue, narration: s.narration,
            story_duration: s.story_duration, cam_note: s.cam_note,
            blockings,
            actions,
            // 时间切片给审核看"动作发生在第几秒"（listAuthoritativeShots 行被裁剪，必须直查）
            time_slices: (() => {
              try {
                const row = db.prepare('SELECT time_slices FROM story_shots WHERE id = ?').get(s.id);
                return JSON.parse(row?.time_slices || '[]');
              } catch { return []; }
            })(),
            assets: db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ?').all(s.id),
          };
        }),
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

  const taskList = Array.isArray(only) && only.length ? SUBTASKS.filter((d) => only.includes(d.taskType)) : SUBTASKS;
  for (const def of taskList) {
    if (isAborted && isAborted()) return { chapter: row.title, status: 'aborted', subtasks: readPipeline(jobId).subtasks, metrics, verification: null };
    const taskType = def.taskType;
    const cp = readPipeline(jobId).subtasks[taskType] || {};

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

    let out;
    try {
      out = await runner({
        projectId, chapter: row.title, jobId,
        taskType, taskId: taskType, sessionId,
        taskInput: userInput, taskSnapshot: snap, taskInputHash: inputHash,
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

    // 审计任务：必须解析出结构化 findings 才算过；blocking 不许进 video_prompt
    if (taskType === 'storyboard_audit') {
      const auditResult = parseAuditFindings(out);
      mergeTask(jobId, taskType, {
        status: 'done', finishedAt: Date.now(), error: '',
        audit: { parsed: auditResult.ok, parseError: auditResult.parseError || '', findings: auditResult.findings || [] },
      });
      results[taskType] = { ok: true, audit: auditResult };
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
      if (auditResult.blocking.length) {
        report({ phase: '连续性审计', detail: 'blocking ' + auditResult.blocking.length + ' 条，已停止进入提示词阶段' });
        return {
          chapter: row.title, status: 'needs_repair', paused: true, gates,
          audit: auditResult, subtasks: readPipeline(jobId).subtasks, metrics, verification: null,
        };
      }
      continue;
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
