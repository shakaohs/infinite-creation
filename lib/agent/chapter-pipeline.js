// 章节级 LLM 子任务编排器（D02-59-R1 §3）
//
// 一个章节不再交给「一个长 Agent 会话」，而是按 agent-subtasks 的表逐个跑独立子任务：
//   每个子任务 = 新 sessionId + 只属于它的 system prompt / 输入快照 / 工具白名单 / 注入规则。
// 子任务之间**只通过数据库与结构化中间产物**交接，不传 messages、不传 tool_result。
//
// 断点续跑：状态写在父 Job 的 checkpoint.pipeline（不新增表），按 taskType 做**安全合并不覆盖**；
// 已完成且 inputHash 未变的任务跳过，失败任务只重跑自己。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Chapters, Projects, Assets, Jobs, projectDir, listAuthoritativeShots, logger } from '../core/index.js';
import { SUBTASKS, PIPELINE_VERSION, assertRefsAvailable, subtaskDef } from './agent-subtasks.js';
import { buildSubtaskSystemPrompt, buildSubtaskUserInput } from './subtask-prompt.js';
import { skillDir } from './skill-engine.js';
import { resolveSkillBundle, describeBundle } from './skill-router.js';

const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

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

/** 服务端真实读取必读规则全文（读不到就抛，不降级成"只给文件名"） */
function loadRefs(taskType, videoModel) {
  const { skill, files } = assertRefsAvailable(taskType, videoModel);
  const injected = files.map((f) => ({
    ref: `${skill}/references/${f.ref}`,
    text: fs.readFileSync(path.join(skillDir(skill), 'references', f.ref), 'utf8'),
  }));
  // 老李固定路由：阶段 → Skill 由服务端定死（剧本/分镜/提示词/审计各一套），不允许模型换
  const stage = taskType === 'video_prompt' ? 'feed'
    : (taskType === 'storyboard_plan' || taskType === 'storyboard_beat') ? 'storyboard'
      : (taskType === 'storyboard_audit') ? 'audit'
        : (taskType === 'chapter_analysis' || taskType === 'story_context') ? 'script' : 'storyboard';
  const bundle = resolveSkillBundle({ videoModel, stage, refSkill: skill, refs: files.map((f) => f.ref) });
  logger.info('skill-route ' + taskType + ' → ' + describeBundle(bundle), { projectId: null });
  return { skill, injected, bundle };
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

/** 每个任务的输入快照：只放它需要的，不放整章历史 */
function snapshotFor({ taskType, chapter, project, plan, beat, beats, shots, assets }) {
  const base = { project: { id: project.id, name: project.name, videoModel: project.video_model, aspect: project.video_aspect_ratio } };
  switch (taskType) {
    case 'chapter_analysis':
      return { ...base, chapter: { title: chapter.title, script: chapter.script } };
    case 'scene_state':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, sceneAssets: assets.filter((a) => a.category === 'scene').map((a) => ({ id: a.id, name: a.name })) };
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
        beat: beat ? { id: beat.id, shotRange: beat.shotRange, emotion: beat.emotion, type: beat.type, intensity: beat.intensity, durationSec: beat.durationSec, beatFunction: beat.beatFunction, seam: beat.seam } : null,
        beatsTotal: beats.length,
        locks: plan ? { mode: plan.mode, aspect: plan.aspect, base: plan.base, assetMode: plan.assetMode, seam: plan.seam, anchors: plan.anchors } : null,
        // 当前节拍只拿自己的剧情来源；拿不到精确前缀时明确标注 sourceMode=full-script（不编造偏移）
        source: beat && beat.sourceExcerpt ? { mode: 'excerpt', text: beat.sourceExcerpt } : { mode: 'full-script', text: chapter.script },
        prevBeatEndState: beat && beat.prevEndState ? beat.prevEndState : {},
        existingShots: shots.filter((s) => {
          const r = parseRange(beat && beat.shotRange);
          return r && Number(s.shot_no) >= r.from && Number(s.shot_no) <= r.to;
        }).map((s) => ({ shot_no: s.shot_no, id: s.id })),
        assets: assets.map((a) => ({ id: a.id, category: a.category, name: a.name })),
      };
    case 'video_prompt':
      return { ...base, chapter: { title: chapter.title }, shots: shots.map((s) => ({ shot_no: s.shot_no, id: s.id, hasPrompt: !!String(s.video_prompt || '').trim() })) };
    case 'music_plan':
      return { ...base, chapter: { title: chapter.title, script: chapter.script }, bgm: !!project.enable_bgm };
    default:
      return base;
  }
}

/**
 * 跑一个章节的整条 LLM 子任务链。
 *
 * @param {object} p
 * @param {(args:object)=>Promise<any>} [p.runner] 注入点：测试传 stub，生产用 runAgent
 * @returns {Promise<{chapter:string, status:string, subtasks:object, metrics:Array, verification:object}>}
 */
export async function runChapterPipeline({
  projectId, chapter, jobId, onProgress, isAborted, runner, renderDisabled = true,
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

  for (const def of SUBTASKS) {
    if (isAborted && isAborted()) return { chapter: row.title, status: 'aborted', subtasks: readPipeline(jobId).subtasks, metrics, verification: null };
    const taskType = def.taskType;
    const cp = readPipeline(jobId).subtasks[taskType] || {};

    // 条件执行：不满足条件就明确 skipped，不调模型
    if (def.when && !def.when({ project })) {
      mergeTask(jobId, taskType, { status: 'skipped', reason: def.skipReason || '条件不满足', finishedAt: Date.now() });
      results[taskType] = { skipped: def.skipReason || '条件不满足' };
      continue;
    }
    // 剧本变了 ⇒ 下游全部失效（sourceHash 不一致就不许复用）
    if (cp.status === 'done' && cp.sourceHash && cp.sourceHash !== sourceHash) {
      mergeTask(jobId, taskType, { status: 'pending', invalidated: 'source-changed' });
    }

    let snap;
    const shotsBefore = shotsOfChapter(projectId, row.id);
    const assets = Assets.list(projectId);

    if (taskType === 'storyboard_beat') {
      // 节拍任务：按 plan 的 beats 逐个独立会话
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
        const sessionId = crypto.randomUUID();
        const startedAt = Date.now();
        report({ phase: '节拍 ' + (i + 1) + '/' + beats.length, detail: '镜 ' + beat.shotRange + ' · ' + (beat.emotion || '') });
        mergeTask(jobId, taskType, { status: 'running', attempt: Number(beatCp[key]?.attempt || 0) + 1, sessionId, startedAt, sourceHash });
        const { injected, bundle } = loadRefs(taskType, project.video_model);
        const snapshot = snapshotFor({ taskType, chapter: row, project, plan, beat, beats, shots: shotsOfChapter(projectId, row.id), assets });
        const systemPrompt = buildSubtaskSystemPrompt({ taskType, injected, meta: { videoModel: project.video_model, chapter: row.title } });
        const userInput = buildSubtaskUserInput({ taskType, snapshot, injectedRefs: injected.map((x) => x.ref) });
        const out = await runner({
          projectId, chapter: row.title, jobId,
          taskType, taskId: key, sessionId,
          taskInput: userInput,
          taskSnapshot: snapshot,
          systemPrompt,
          skillBundle: { ...bundle, injected: injected.map((x) => x.ref) },
          toolSet: def.tools,
          renderDisabled, isAborted,
          onProgress: report,
        });
        const shotsAfter = shotsOfChapter(projectId, row.id);
        const r = parseRange(beat.shotRange);
        const covered = r ? shotsAfter.filter((s) => Number(s.shot_no) >= r.from && Number(s.shot_no) <= r.to).length : 0;
        const ok = covered > 0;
        const outputHash = sha(shotsAfter.map((s) => s.shot_no + '|' + s.id).join(','));
        // §B6：每次写之前读**最新** checkpoint，只合并当前这一格。
        // 用循环外读到的 cp.beats 会把这轮之前已完成的节拍覆盖掉（断点续跑直接失效）。
        const freshBeats = (readPipeline(jobId).subtasks[taskType] || {}).beats || {};
        mergeTask(jobId, taskType, {
          ...(ok ? { status: 'running' } : { status: 'failed', error: '该节拍没有写出任何镜头（shotRange ' + beat.shotRange + '）' }),
          beats: {
            ...freshBeats,
            [key]: { status: ok ? 'done' : 'failed', sessionId, inputHash, outputHash, covered, finishedAt: Date.now() },
          },
        });
        metrics.push({
          taskType: taskType + ':' + key, sessionId,
          systemPromptChars: systemPrompt.length, userPromptChars: userInput.length,
          injectedRefs: injected.map((x) => x.ref), shotsWritten: covered,
          ms: Date.now() - startedAt,
          usage: (out && out.usage) || 'unavailable',   // 没有真实 usage 就标 unavailable，不换算冒充
        });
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

    // 普通任务：一次独立会话
    const inputHash = sha(JSON.stringify({ taskType, sourceHash }));
    if (cp.status === 'done' && cp.inputHash === inputHash) {
      results[taskType] = { resumed: true };
      continue;
    }
    const sessionId = crypto.randomUUID();
    const startedAt = Date.now();
    report({ phase: def.label, detail: def.prompt.slice(0, 40) });
    mergeTask(jobId, taskType, { status: 'running', attempt: Number(cp.attempt || 0) + 1, sessionId, startedAt, sourceHash, inputHash });

    const { injected, bundle } = loadRefs(taskType, project.video_model);
    const plan = taskType === 'storyboard_plan' ? null : readPlan(projectId, row.title);
    snap = snapshotFor({ taskType, chapter: row, project, plan, shots: shotsBefore, assets });
    const systemPrompt = buildSubtaskSystemPrompt({ taskType, injected, meta: { videoModel: project.video_model, chapter: row.title } });
    const userInput = buildSubtaskUserInput({ taskType, snapshot: snap, injectedRefs: injected.map((x) => x.ref) });

    let out;
    try {
      out = await runner({
        projectId, chapter: row.title, jobId,
        taskType, taskId: taskType, sessionId,
        taskInput: userInput, taskSnapshot: snap, systemPrompt,
        skillBundle: { ...bundle, injected: injected.map((x) => x.ref) },
        toolSet: def.tools,
        renderDisabled, isAborted, onProgress: report,
      });
    } catch (e) {
      mergeTask(jobId, taskType, { status: 'failed', error: e.message, finishedAt: Date.now() });
      throw e;
    }
    mergeTask(jobId, taskType, { status: 'done', finishedAt: Date.now(), error: '', outputHash: sha(typeof out === 'string' ? out : JSON.stringify(out || '')) });
    results[taskType] = { ok: true, summary: String(typeof out === 'string' ? out : JSON.stringify(out || '')).slice(0, 300) };
    metrics.push({
      taskType, sessionId,
      systemPromptChars: systemPrompt.length, userPromptChars: userInput.length,
      injectedRefs: injected.map((x) => x.ref),
      ms: Date.now() - startedAt,
      usage: (out && out.usage) || 'unavailable',
    });
  }

  // 全章最终校验（单个节拍的局部机检不能代替它）
  const finalShots = shotsOfChapter(projectId, row.id);
  const nos = finalShots.map((s) => Number(s.shot_no));
  const continuous = nos.length > 0 && nos.every((n, i) => n === i + 1);
  const plan = readPlan(projectId, row.title);
  const lastRange = plan && Array.isArray(plan.beats) && plan.beats.length ? parseRange(plan.beats[plan.beats.length - 1].shotRange) : null;
  const covered = lastRange ? lastRange.to : nos.length;
  const verification = {
    shots: nos.length,
    shotNoContinuous: continuous,
    expectedCoverage: covered,
    coverageComplete: continuous && nos.length === covered,
    missing: continuous ? [] : nos.filter((n, i) => n !== i + 1).map((n, i) => '位置 ' + (i + 1) + ' 应为 ' + (i + 1) + '，实际 ' + n),
    duplicate: nos.length !== new Set(nos).size,
  };
  if (!verification.coverageComplete) {
    const e = new Error('全章校验不通过：镜号 ' + nos.join(',') + '（期望 1..' + covered + '）');
    e.code = 'CHAPTER_VERIFY_FAILED';
    e.detail = verification;
    throw e;
  }
  return { chapter: row.title, status: 'done', subtasks: readPipeline(jobId).subtasks, metrics, verification };
}

export { readPipeline, mergeTask };
