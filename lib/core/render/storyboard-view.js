// 导演分镜工作台的读模型 + 双轨编译预览（D02-58 §3.2 / §3.4）
//
// 这里的每一行都来自 Stage 3 的真实表（`story_shots` / `shot_assets` / `shot_blockings` /
// `shot_actions` / `shots` / `shot_videos`），不拼 legacy `shots` 的展示字段：
//   · `Shot`        = `story_shots` 一行（创作镜头，人写的）
//   · `RenderUnit`  = `shots` 一行（模型生成单元，投影派生）
//   · `RenderTask`  = 生成任务（本轮只做编译预览，不伪造任务）
// 三者在这份返回里是**分开的字段**（shot / segment / compile），前端不允许再把它们混成一个。
import { getDb } from '../db.js';
import { isStructuredSpec } from '../structured-spec.js';
import { loadConfig } from '../config.js';
import { listAuthoritativeShots } from './global-no.js';
import { classifyProjectUnits, summarizeClassification, unresolvedOf } from './unit-ownership.js';
import { deriveVoiceIds } from './shot-assets.js';
import { listShotActions } from './shot-actions.js';
import { durationProfile, dialogueSpeed, SHOT_DURATION_DEFAULT } from '../shot-write.js';

const ASSET_ROLES = ['character', 'scene', 'prop', 'costume', 'age', 'voice'];

function safeJson(v, fallback) {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch { return fallback; }
}

/** 项目内全部资产（一次查完，按 id 建索引；避免每镜一次查询） */
function assetIndex(projectId) {
  const rows = getDb().prepare('SELECT id, category, name, image_path, audio_path, parent_id FROM assets WHERE project_id = ?')
    .all(projectId);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  return { rows, byId };
}

/**
 * 工作台读模型。
 *
 * @param {string} projectId
 * @returns {{
 *   projectId:string, structured:boolean, videoModel:string,
 *   chapters:Array, scenes:Array, shots:Array,
 *   units:object, unresolved:object, counts:object
 * }}
 */
export function getStoryboardView(projectId) {
  const db = getDb();
  const project = db.prepare('SELECT id, name, video_model, structured_spec FROM projects WHERE id = ?').get(projectId);
  if (!project) return null;
  const structured = isStructuredSpec(projectId);

  const chapters = db.prepare(
    'SELECT id, title, seq, volume, status FROM chapters WHERE project_id = ? ORDER BY seq ASC',
  ).all(projectId).map((c) => ({ ...c, shotCount: 0, duration: 0 }));

  const rows = db.prepare(
    'SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no ASC',
  ).all(projectId);

  // 段（shots）与候选数：编译与"候选保护"提示都要用
  const segRows = db.prepare('SELECT id, idx, status, video_path, duration, chapter FROM shots WHERE project_id = ?')
    .all(projectId);
  const segById = new Map(segRows.map((r) => [String(r.id), r]));
  const candRows = db.prepare('SELECT shot_id, COUNT(*) AS n FROM shot_videos WHERE project_id = ? GROUP BY shot_id')
    .all(projectId);
  const candBySeg = new Map(candRows.map((r) => [String(r.shot_id), Number(r.n)]));

  const assetRows = db.prepare('SELECT shot_id, role, asset_id, order_no, variant_of FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY role ASC, order_no ASC')
    .all(projectId);
  const assetsByShot = new Map();
  for (const r of assetRows) {
    const key = String(r.shot_id);
    if (!assetsByShot.has(key)) assetsByShot.set(key, []);
    assetsByShot.get(key).push({ role: r.role, asset_id: r.asset_id, order_no: Number(r.order_no), variant_of: r.variant_of || '' });
  }

  const blockingRows = db.prepare('SELECT * FROM shot_blockings WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY character_id ASC')
    .all(projectId);
  const blockingsByShot = new Map();
  for (const r of blockingRows) {
    const key = String(r.shot_id);
    if (!blockingsByShot.has(key)) blockingsByShot.set(key, []);
    blockingsByShot.get(key).push(r);
  }

  const ai = assetIndex(projectId);
  const chapterById = new Map(chapters.map((c) => [String(c.id), c]));

  const shots = rows.map((r) => {
    const segId = String(r.segment_id || '');
    const seg = segId ? segById.get(segId) : null;
    const assets = assetsByShot.get(String(r.id)) || [];
    const assetsNamed = assets.map((a) => {
      const meta = ai.byId.get(String(a.asset_id));
      return { ...a, name: meta?.name || '', category: meta?.category || '', image_path: meta?.image_path || '' };
    });
    const byRole = {};
    for (const role of ASSET_ROLES) byRole[role] = assetsNamed.filter((a) => a.role === role).map((a) => a.asset_id);
    return {
      id: r.id,
      project_id: r.project_id,
      chapter_id: r.chapter_id,
      chapter_title: chapterById.get(String(r.chapter_id))?.title || '',
      scene_key: r.scene_key,
      scene_uid: r.scene_uid || '',
      scene_id: r.scene_id || '',
      shot_no: Number(r.shot_no),
      global_no: Number(r.global_no),
      purpose: r.purpose || 'advance',
      dramatic_value: Number(r.dramatic_value || 0),
      info_delta: r.info_delta || '',
      dialogue_function: r.dialogue_function || '',
      is_insert: Number(r.is_insert || 0),
      visual_content: r.visual_content || '',
      composition: r.composition || '',
      lighting: r.lighting || '',
      shot_size: r.shot_size || '',
      cam_direction: r.cam_direction || '',
      cam_height: r.cam_height || '',
      cam_roll_deg: Number(r.cam_roll_deg || 0),
      cam_pos: safeJson(r.cam_pos, null),
      cam_target: r.cam_target || '',
      cam_distance_m: r.cam_distance_m == null ? null : Number(r.cam_distance_m),
      lens_mm: Number(r.lens_mm || 0),
      fov_deg: r.fov_deg == null ? null : Number(r.fov_deg),
      movement: r.movement || 'static',
      movement_amp: r.movement_amp || 'none',
      cam_path: safeJson(r.cam_path, []),
      composition_rule: r.composition_rule || '',
      cam_note: r.cam_note || '',
      dialogue: r.dialogue || '',
      speakers: safeJson(r.speakers, []),
      narration: r.narration || '',
      sfx: r.sfx || '',
      music_cue: r.music_cue || '',
      story_duration: Number(r.story_duration || 0),
      time_slices: safeJson(r.time_slices, []),
      speed_ramp: r.speed_ramp || 'none',
      is_cut_point: Number(r.is_cut_point || 0),
      time_jump: Number(r.time_jump || 0),
      spec_source: r.spec_source || '',
      qc_status: r.qc_status || '',
      voice_ids: safeJson(r.voice_ids, []),
      created_at: r.created_at,
      updated_at: r.updated_at,
      // ── 身份分离的三个字段，别混用 ──────────────────────────────
      segment: segId ? {
        id: segId,
        idx: seg ? Number(seg.idx) : null,
        status: seg?.status || '',
        has_video: !!(seg && seg.video_path),
        candidates: candBySeg.get(segId) || 0,
      } : null,
      assets: assetsNamed,
      assets_by_role: byRole,
      blockings: blockingsByShot.get(String(r.id)) || [],
      actions: listShotActions(r.id),
    };
  });

  // 章 / 场次索引（前端左栏用）
  const chapterShotCount = new Map();
  const chapterDuration = new Map();
  const scenes = [];
  const sceneSeen = new Map();
  for (const s of shots) {
    chapterShotCount.set(s.chapter_id, (chapterShotCount.get(s.chapter_id) || 0) + 1);
    chapterDuration.set(s.chapter_id, (chapterDuration.get(s.chapter_id) || 0) + (s.story_duration || 0));
    const key = s.chapter_id + '|' + s.scene_uid;
    if (!sceneSeen.has(key)) {
      const item = {
        chapter_id: s.chapter_id,
        scene_uid: s.scene_uid,
        scene_key: s.scene_key,
        shotCount: 0,
        duration: 0,
        first_global_no: s.global_no,
        scene_id: '',
      };
      sceneSeen.set(key, item);
      scenes.push(item);
    }
    const it = sceneSeen.get(key);
    it.shotCount += 1;
    it.duration += s.story_duration || 0;
    it.scene_id = s.scene_id || it.scene_id || '';
  }
  for (const c of chapters) {
    c.shotCount = chapterShotCount.get(String(c.id)) || 0;
    c.duration = Math.round((chapterDuration.get(String(c.id)) || 0) * 10) / 10;
  }

  const cls = classifyProjectUnits(projectId);
  return {
    projectId,
    projectName: project.name,
    videoModel: project.video_model || 'h3',
    structured,
    chapters,
    scenes,
    shots,
    units: { classification: cls, summary: summarizeClassification(cls) },
    unresolved: unresolvedOf(projectId),
    counts: {
      chapters: chapters.length,
      scenes: scenes.length,
      shots: shots.length,
      assets: ai.rows.length,
      with_dialogue: shots.filter((s) => s.dialogue).length,
      missing_visual: shots.filter((s) => !String(s.visual_content || '').trim()).length,
      no_character: shots.filter((s) => !(s.assets_by_role.character || []).length).length,
    },
  };
}

// ── 双轨编译（预览，不写任务、不调模型）──────────────────────────────────

const TRACKS = {
  // H3：单段硬上限 15s（与 shot-write 的 DURATION_PROFILES 同一份口径，不另立数字）
  h3: { id: 'h3', label: 'MiniMax H3', model: 'h3', max: durationProfile('h3').max, source: 'comfyui' },
  // Seedance：2.5 API 单次 4–30s；这里用 30 作上限
  seedance: { id: 'seedance', label: 'Seedance', model: 'seedance25', max: durationProfile('seedance25').max, source: 'engine' },
};

/** 该轨道现在能不能真生成（不探测网络，只看配置有没有） */
function trackStatus(trackId, config) {
  if (trackId === 'h3') {
    const c = config.comfyui || {};
    const ok = !!String(c.baseUrl || '').trim();
    return {
      configured: ok,
      detail: ok
        ? `ComfyUI 执行端：${c.provider || 'native'} @ ${c.baseUrl}（本轮只编译不提交；能否出片取决于本机 ComfyUI 与工作流）`
        : '未配置 ComfyUI 执行端（config.json → comfyui.baseUrl）',
    };
  }
  const engines = Array.isArray(config.engines) ? config.engines : [];
  const hit = engines.find((e) => /seedance/i.test(String(e?.id || '') + ' ' + String(e?.name || '') + ' ' + String(e?.label || '')));
  return {
    configured: !!hit,
    detail: hit
      ? `线上引擎：${hit.name || hit.label || hit.id}（本接口未做连通性探测）`
      : '未配置 Seedance 线上引擎（config.json → engines 里没有任何 seedance 引擎）；编译结果可看，生成按钮不可用',
  };
}

/** 一镜的画面描述：优先人写的 visual_content，其次构图/光位，都没有就明说缺什么 */
function shotLine(s) {
  const parts = [];
  if (s.visual_content) parts.push(s.visual_content.trim());
  else parts.push('[缺画面描述]');
  const tech = [s.shot_size, s.cam_direction, s.cam_height, s.movement && s.movement !== 'static' ? s.movement : '']
    .filter(Boolean).join(' / ');
  if (tech) parts.push('(' + tech + ')');
  if (s.lighting) parts.push('光：' + s.lighting);
  return parts.join(' ');
}

function namesOf(s, role, ai) {
  return (s.assets_by_role[role] || [])
    .map((id) => ai.byId.get(String(id))?.name || id)
    .filter(Boolean);
}

/**
 * 生成编译计划（纯计算，不写库）。
 *
 * 分段规则：**同一章、同一场次**的连续镜，累计时长不超过轨道上限就并成一段；
 * 超过就把当前镜起新段。单镜自身超上限 → 单独成段并给 `over_limit` 警告（不静默截断）。
 */
export function buildCompilePlan({ projectId, track = 'h3', chapterId = '' } = {}) {
  const db = getDb();
  const project = db.prepare('SELECT id, name, video_model FROM projects WHERE id = ?').get(projectId);
  if (!project) return null;
  const t = TRACKS[track] || TRACKS.h3;
  const config = loadConfig();

  const rows = db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY global_no ASC').all(projectId);
  const chapters = db.prepare('SELECT id, title, seq FROM chapters WHERE project_id = ? ORDER BY seq ASC').all(projectId);
  const chapterTitle = new Map(chapters.map((c) => [String(c.id), c.title]));
  const ai = assetIndex(projectId);
  const assetsByShot = new Map();
  for (const r of db.prepare('SELECT shot_id, role, asset_id, order_no FROM shot_assets WHERE shot_id IN (SELECT id FROM story_shots WHERE project_id = ?) ORDER BY role ASC, order_no ASC').all(projectId)) {
    const k = String(r.shot_id);
    if (!assetsByShot.has(k)) assetsByShot.set(k, {});
    (assetsByShot.get(k)[r.role] ||= []).push(r.asset_id);
  }

  const scoped = rows.filter((r) => !chapterId || String(r.chapter_id) === String(chapterId));
  const units = [];
  const warnings = [];
  let cur = null;
  for (const r of scoped) {
    const dur = Number(r.story_duration) > 0 ? Number(r.story_duration) : SHOT_DURATION_DEFAULT;
    const bucket = { ...r, duration: dur, assets_by_role: assetsByShot.get(String(r.id)) || {} };
    const over = dur > t.max;
    if (over) {
      warnings.push({
        code: 'SHOT_OVER_TRACK_LIMIT', level: 'error', shot_id: r.id,
        message: `镜 ${r.shot_no} 时长 ${dur}s 超过 ${t.label} 单段上限 ${t.max}s`,
      });
    }
    const sameScene = cur && cur.chapter_id === String(r.chapter_id) && cur.scene_uid === String(r.scene_uid || '');
    if (cur && sameScene && cur.duration + dur <= t.max && !over) {
      cur.shots.push(bucket);
      cur.duration += dur;
    } else {
      cur = {
        index: units.length + 1,
        chapter_id: String(r.chapter_id),
        chapter_title: chapterTitle.get(String(r.chapter_id)) || '',
        scene_uid: String(r.scene_uid || ''),
        scene_key: r.scene_key,
        duration: dur,
        shots: [bucket],
        over_limit: over,
      };
      units.push(cur);
    }
  }

  const outUnits = units.map((u) => {
    const no = u.shots.map((s) => Number(s.shot_no));
    const spans = no.length === 1 ? `镜 ${no[0]}` : `镜 ${no[0]}–${no[no.length - 1]}`;
    const header = `${t.label} · ${u.chapter_title} / 场次 ${u.scene_key} / ${spans} / ${u.duration.toFixed(1)}s`;
    const subjects = [];
    const seen = new Set();
    for (const s of u.shots) {
      for (const id of (s.assets_by_role.character || [])) {
        if (seen.has(id)) continue;
        seen.add(id);
        subjects.push(ai.byId.get(String(id))?.name || id);
      }
    }
    const sceneName = namesOf({ assets_by_role: u.shots[0].assets_by_role }, 'scene', ai)[0] || u.scene_key;
    const lines = u.shots.map((s) => {
      const d = `${s.duration.toFixed(1)}s`;
      const line = `- [${d}] ${shotLine(s)}`;
      const dlg = String(s.dialogue || '').trim();
      const nar = String(s.narration || '').trim();
      const tail = [dlg ? `台词：${dlg}` : '', nar ? `旁白：${nar}` : ''].filter(Boolean).join('　');
      return tail ? line + '\n  ' + tail : line;
    });
    const text = [
      `【${header}】`,
      `场景：${sceneName}（${u.scene_key}）`,
      subjects.length ? `人物：${subjects.join('、')}` : '人物：（本段未绑定角色资产）',
      '镜头：',
      ...lines,
    ].join('\n');
    const unitWarnings = [];
    for (const s of u.shots) {
      if (!String(s.visual_content || '').trim()) {
        unitWarnings.push({ code: 'SHOT_NO_VISUAL', level: 'warn', shot_id: s.id, message: `镜 ${s.shot_no} 没有画面描述` });
      }
      if (!(s.assets_by_role.character || []).length) {
        unitWarnings.push({ code: 'SHOT_NO_CHARACTER', level: 'warn', shot_id: s.id, message: `镜 ${s.shot_no} 未绑定人物资产` });
      }
      const dlg = String(s.dialogue || '');
      if (dlg) {
        const sp = dialogueSpeed(dlg, s.duration);
        if (sp.count > sp.limit) {
          unitWarnings.push({
            code: 'DIALOGUE_OVERSPEED', level: 'warn', shot_id: s.id,
            message: `镜 ${s.shot_no} 台词 ${sp.count}${sp.unitCN} / ${s.duration}s 超过 ${sp.limit}${sp.unitCN}（${sp.rate.toFixed(1)}${sp.unitCN}/秒）`,
          });
        }
      }
    }
    return {
      unit_no: u.index,
      chapter_id: u.chapter_id,
      chapter_title: u.chapter_title,
      scene_uid: u.scene_uid,
      scene_key: u.scene_key,
      duration: Math.round(u.duration * 10) / 10,
      shot_ids: u.shots.map((s) => s.id),
      shot_nos: no,
      over_limit: u.over_limit,
      prompt: { track: t.id, model: t.model, text },
      warnings: unitWarnings,
    };
  });

  const totalDuration = outUnits.reduce((n, u) => n + u.duration, 0);
  return {
    projectId,
    track: t.id,
    label: t.label,
    max_seconds: t.max,
    status: trackStatus(t.id, config),
    units: outUnits,
    summary: {
      units: outUnits.length,
      shots: scoped.length,
      duration: Math.round(totalDuration * 10) / 10,
      over_limit: outUnits.filter((u) => u.over_limit).length,
      warnings: warnings.length + outUnits.reduce((n, u) => n + u.warnings.length, 0),
    },
    warnings,
    /** 本轮不创建生成任务：只给"编译成什么样"，避免在没有模型配置时伪造成功 */
    persisted: false,
    note: '编译预览只读：不写 queue_items、不改段、不提交模型。真正生成需在任务面板按段提交（当前版本未接）。',
  };
}

export const COMPILE_TRACKS = TRACKS;
