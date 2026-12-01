// 导演分镜工作台的写入口（D02-58 §3.2 / §4）
//
// 与 `createStructuredShot` / `insertStructuredShot` 同一套纪律：**一次请求 = 一个 txProject**，
// 里面依次完成「镜内容 → 资产引用 → 站位 → 动作 → 重投影」，任一步失败整体回滚。
//
// 为什么不让前端分别调四个接口：
//   分开调就会留下「内容改了、资产没改」「动作写了、段还是旧内容」的中间态，
//   而投影是按镜内容算段身份的 —— 中间态一旦被别的请求看到，就会按半成品投影一遍。
//
// 与 legacy `Shots.*` 的关系：这里**完全不走** legacy 通道。结构化项目的镜在 `story_shots`，
// 段由投影派生；`Shots.update` 对 A/B 组本来就是拒绝的（STRUCTURED_LEGACY_WRITE_FORBIDDEN）。
import { getDb, txProject } from '../db.js';
import { updateStoryShot, deleteStoryShot, applyTargetOrder, listAuthoritativeShots } from './global-no.js';
import { projectChapterUnits, projectSceneUnits } from './project-units.js';
import { applyShotAssets } from './shot-composite.js';
import { SHOT_EDIT_FIELDS } from './story-fields.js';
import { writeShotBlockings } from './shot-blockings.js';
import { writeShotActions } from './shot-actions.js';
import { upsertSceneStates } from '../scene-state.js';

function editError(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  if (detail) e.detail = detail;
  return e;
}

/**
 * 允许从工作台直接写的内容列（`story_shots` 真实列名，不是 legacy `shots` 的 JS 名）。
 *
 * 只放**创作内容**：画面、构图、光、景别、机位、运镜、时长、台词、旁白、音效、切点、目的。
 * 不放：`segment_id`（投影派生）、`voice_ids`（资产派生）、`shot_no`/`global_no`（排序原语）、
 * `qc_status`/`spec_source`/`fill_confidence`（求解与质检的产物）。
 */
export { SHOT_EDIT_FIELDS };

const NUMBER_FIELDS = new Set(['cam_roll_deg', 'cam_distance_m', 'lens_mm', 'fov_deg', 'story_duration', 'dramatic_value']);
const INT01_FIELDS = new Set(['is_cut_point', 'time_jump', 'is_insert']);
const JSON_FIELDS = new Set(['speakers', 'time_slices', 'cam_path', 'cam_pos', 'cam_target']);

/** 归一化：类型不对当场报错，不写一个"看起来成功、其实存了字符串"的库。 */
function normalizeContent(content) {
  const out = {};
  const unknown = [];
  for (const [k, v] of Object.entries(content || {})) {
    if (!SHOT_EDIT_FIELDS.includes(k)) { unknown.push(k); continue; }
    if (v === undefined) continue;
    if (NUMBER_FIELDS.has(k)) {
      if (v === '' || v === null) { out[k] = null; continue; }
      const n = Number(v);
      if (!Number.isFinite(n)) throw editError('SHOT_EDIT_BAD_NUMBER', `字段 ${k} 必须是数字（收到 ${v}）`, { field: k, value: v });
      if ((k === 'story_duration' || k === 'lens_mm') && n < 0) {
        throw editError('SHOT_EDIT_BAD_NUMBER', `字段 ${k} 不能为负（收到 ${n}）`, { field: k, value: n });
      }
      out[k] = n;
      continue;
    }
    if (INT01_FIELDS.has(k)) { out[k] = v === true || Number(v) === 1 ? 1 : 0; continue; }
    if (JSON_FIELDS.has(k)) {
      if (Array.isArray(v) || (v && typeof v === 'object')) { out[k] = v; continue; }
      if (v === '' || v === null) { out[k] = k === 'speakers' || k === 'time_slices' || k === 'cam_path' ? [] : null; continue; }
      throw editError('SHOT_EDIT_BAD_JSON', `字段 ${k} 必须是数组或对象`, { field: k });
    }
    out[k] = String(v ?? '');
  }
  if (unknown.length) {
    throw editError('SHOT_EDIT_FIELD_INVALID',
      '这些字段不属于分镜内容，工作台不接受：' + unknown.join(', ') + '（段身份/候选/质检属派生列）',
      { fields: unknown });
  }
  return out;
}

/** 重投影一个镜所属的场次（与创建路径同口径，做到"改完立刻一致"）。 */
function reprojectSceneOf(projectId, shot) {
  projectSceneUnits({
    projectId,
    chapterId: shot.chapter_id,
    sceneUid: String(shot.scene_uid || ''),
    writer: 'projection',
  });
}

/**
 * 章级重投影：整章所有场次按段序连续重排 `shots.idx`。
 *
 * 为什么两条路：`projectChapterUnits` 会先拒绝「有镜没场次归属」的章节
 * （`CHAPTER_HAS_UNSCOPED_SHOTS`，因为章内段序无法确定）。工作台新建的镜都带 `scene_uid`，
 * 走它最完整（含 D55-R1 的遗留段收尾）；历史镜可能 `scene_uid=''`，那就退化成逐场次投影，
 * 并把 `idxOffset` 手动接续 —— 不静默跳过，返回值里如实说明走了哪条。
 */
function reprojectChapter(projectId, chapterId) {
  const db = getDb();
  const unscoped = db.prepare(
    "SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ? AND chapter_id = ? AND (scene_uid IS NULL OR scene_uid = '')",
  ).get(projectId, chapterId);
  if (Number(unscoped?.n || 0) === 0) {
    projectChapterUnits({ projectId, chapterId, writer: 'projection' });
    return { mode: 'chapter' };
  }
  const scenes = db.prepare(
    'SELECT scene_uid, MIN(global_no) AS g FROM story_shots WHERE project_id = ? AND chapter_id = ?'
    + ' GROUP BY scene_uid ORDER BY g ASC, scene_uid ASC',
  ).all(projectId, chapterId);
  let offset = 0;
  for (const row of scenes) {
    const r = projectSceneUnits({
      projectId, chapterId, sceneUid: String(row.scene_uid), writer: 'projection', trace: false, idxOffset: offset,
    });
    offset += r.units.length;
  }
  return { mode: 'scene-fallback', scenes: scenes.length, unscoped_shots: Number(unscoped?.n || 0) };
}

function shotOf(projectId, shotId) {
  const row = getDb().prepare('SELECT * FROM story_shots WHERE id = ?').get(String(shotId || ''));
  if (!row) throw editError('SHOT_NOT_FOUND', `镜不存在：${shotId}`, { shot_id: shotId });
  if (String(row.project_id) !== String(projectId)) {
    throw editError('SHOT_NOT_IN_PROJECT', `镜 ${shotId} 不属于项目 ${projectId}`, { shot_id: shotId });
  }
  return row;
}

/** 这一镜属于哪一章（路由层判「本章是否在跑任务」用；找不到返回 null，不抛） */
export function chapterOfShot(shotId) {
  const row = getDb().prepare(
    'SELECT ss.chapter_id AS id, c.title AS title FROM story_shots ss'
    + ' LEFT JOIN chapters c ON c.id = ss.chapter_id WHERE ss.id = ?',
  ).get(String(shotId || ''));
  return row ? { id: row.id, title: row.title || '' } : null;
}

/** 段上还剩几个存活镜（用于判"删掉这一镜会不会让段变成 0 镜孤儿") */
function liveShotsOfSegment(projectId, segmentId) {
  if (!segmentId) return 0;
  const r = getDb().prepare(
    'SELECT COUNT(*) AS n FROM story_shots WHERE project_id = ? AND segment_id = ?',
  ).get(projectId, segmentId);
  return Number(r?.n || 0);
}

function candidateCount(projectId, segmentId) {
  if (!segmentId) return 0;
  const r = getDb().prepare('SELECT COUNT(*) AS n FROM shot_videos WHERE project_id = ? AND shot_id = ?')
    .get(projectId, segmentId);
  return Number(r?.n || 0);
}

/**
 * 改一镜（内容 + 资产 + 站位 + 动作），同一事务内重投影。
 *
 * @param {{projectId:string, shotId:string, content?:object, assets?:Array, blockings?:Array, actions?:Array}} p
 *   `assets` 形如 `[{role:'character', asset_id:'…'}, …]`；**只提交出现的 role**，未提交的 role 原样保留
 *   （与 `writeShotAssets` 的增量语义一致）。
 *   `blockings` / `actions` 是整组语义（不给就不动）。
 * @returns {{shot:object, segment_id:string, projection:object, assets:object|null, blockings:object|null, actions:object|null}}
 */
export function updateStructuredShot({ projectId, shotId, content = {}, assets, blockings, actions } = {}) {
  const before = shotOf(projectId, shotId);
  const fields = normalizeContent(content);

  return txProject(projectId, () => {
    // ① 内容列（A2 审计：before/after 都是落库原始行）
    if (Object.keys(fields).length) updateStoryShot(shotId, fields);

    // ② 资产引用（A3）
    let assetsOut = null;
    if (Array.isArray(assets)) {
      // 场景（scene）是**场次级事实**，不是单镜属性：一镜引用场景资产必须与场次基线一致
      // （shot-assets.js 的 assertSceneAssetMatches 会 fail-closed）。所以场景只能走
      // `setSceneAsset`，这里明确拦住，避免出现"某几镜的场景和同场次其他镜不一致"。
      if (assets.some((a) => a && a.role === 'scene')) {
        throw editError('SCENE_ASSET_AT_SCENE_LEVEL',
          '场景资产属于整个场次，不能按单镜绑定：请用场次栏的「场景」选择器（会同步本场次所有镜）',
          { shot_id: shotId });
      }
      assetsOut = applyShotAssets({
        projectId, shotId, sceneKey: fields.scene_key ?? before.scene_key,
        input: { assets: assets.filter((a) => a && a.role && a.asset_id) },
      });
    }

    // ③ 站位（A4，整组语义：本镜没出现的角色 = 删除）
    let blockingsOut = null;
    if (Array.isArray(blockings)) blockingsOut = writeShotBlockings(shotId, blockings);

    // ④ 动作（A5，行级 upsert + delete）
    let actionsOut = null;
    if (Array.isArray(actions)) actionsOut = writeShotActions(shotId, actions);

    // ⑤ 重投影：段内容/身份按新内容重算，segment_id 回写
    const cur = shotOf(projectId, shotId);
    reprojectSceneOf(projectId, cur);
    const segId = getDb().prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(shotId)?.segment_id || '';

    return {
      shot: getDb().prepare('SELECT * FROM story_shots WHERE id = ?').get(shotId),
      segment_id: segId,
      assets: assetsOut,
      blockings: blockingsOut,
      actions: actionsOut,
      projection: { scene_uid: String(cur.scene_uid || '') },
    };
  });
}

/**
 * 删一镜：先按候选保护判断（D02-49/50 铁律），再删、重编号、重投影。
 *
 * 拒绝条件只有一条：**这一镜是所属段最后一个存活镜，且该段还有候选视频**。
 * 删掉它会让段变成「0 镜但有候选」的孤儿段 —— 候选既不会被删也不会被迁移，
 * 却再也没有镜能证明它属于谁（D02-56-R2 的结论）。这种情况必须由人先处置候选。
 */
export function deleteStructuredShot({ projectId, shotId } = {}) {
  const row = shotOf(projectId, shotId);
  const segId = String(row.segment_id || '');
  const live = liveShotsOfSegment(projectId, segId);
  const cands = candidateCount(projectId, segId);
  if (segId && live <= 1 && cands > 0) {
    throw editError('SEGMENT_HAS_RENDER_CANDIDATES',
      `这一镜是生成段 ${segId} 的最后一个存活镜，段上还有 ${cands} 条候选视频。`
      + '按候选保护规则不得删除（删了就变成无人认领的历史段）。请先处置候选，或先把这一镜的内容并入相邻段。',
      { shot_id: shotId, segment_id: segId, candidates: cands });
  }

  return txProject(projectId, () => {
    deleteStoryShot(shotId);
    // 同章号必须连续：删中间一镜后，后面的镜整体前移（先重编再投影，idx 才跟着对）
    const remain = listAuthoritativeShots(projectId).map((r) => String(r.id));
    if (remain.length) applyTargetOrder(projectId, remain);
    const projection = reprojectChapter(projectId, row.chapter_id);
    return { deleted: true, shot_id: shotId, segment_id: segId, chapter_id: row.chapter_id, projection };
  });
}

/**
 * 清空一章的结构化创作镜（"重新拆分镜"用）。
 *
 * 为什么不复用旧链路：结构化项目上 `Shots.remove` 会被**硬拒**（`STRUCTURED_LEGACY_WRITE_FORBIDDEN`）——
 * 那条删的是 generation segment 行。结构化项目里"一镜"是 `story_shots` 一行，段是投影派生的产物，
 * 删完创作镜后段由投影自己收拾。所以这里删 `story_shots`，再整章重投影一次。
 *
 * 候选保护：**先整体体检再动手**。任何一个镜是所属段的最后存活镜、且段上还有候选视频 ⇒ 整批拒绝，
 * 不删一半留一半（半清空的章节既不能重拆也不能接着跑，比直接报错糟得多）。
 */
export function clearChapterShots({ projectId, chapterId } = {}) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT id, shot_no, segment_id, scene_uid FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no ASC',
  ).all(projectId, chapterId);
  if (!rows.length) return { deleted: 0, chapter_id: chapterId, projection: null };

  const blocked = [];
  for (const r of rows) {
    const segId = String(r.segment_id || '');
    if (!segId) continue;
    if (liveShotsOfSegment(projectId, segId) <= 1 && candidateCount(projectId, segId) > 0) {
      blocked.push({ shot_no: r.shot_no, shot_id: r.id, segment_id: segId, candidates: candidateCount(projectId, segId) });
    }
  }
  if (blocked.length) {
    throw editError('SEGMENT_HAS_RENDER_CANDIDATES',
      '本章有 ' + blocked.length + ' 个镜是所属生成段的最后一个存活镜，且段上仍有候选视频；'
      + '按候选保护规则不能整章清空。请先处置这些候选（或改为逐镜编辑），'
      + '否则清空会留下无人认领的历史段。',
      { chapter_id: chapterId, blocked });
  }

  return txProject(projectId, () => {
    const sceneUids = [...new Set(rows.map((r) => String(r.scene_uid || '')))];
    for (const r of rows) deleteStoryShot(r.id);
    // 删空段走**投影专用删除路径**（不是 Shots.remove）：逐个原场次按空分区重投影，
    // 投影会把"曾经属于这个场次、现在没人指向"的 0 镜段清掉，且自有候选保护会拦下带候选的段。
    // 不这么做的话，每跑一次「重新拆分镜」都会在库里堆一批空段。
    // 注意：**不传 units**（传 [] 会被"必须非空"挡下）。省略 = 按库里既有 segment_id 分组，
    // 此时镜已被删光 ⇒ 分区为空 ⇒ 该场次范围内没人指向的 0 镜段全部进 stale 被清理。
    const projection = sceneUids.map((uid) => projectSceneUnits({
      projectId, chapterId, sceneUid: uid, writer: 'projection',
    }));
    return { deleted: rows.length, chapter_id: chapterId, projection };
  });
}

/**
 * 章内重排：`orderedIds` 必须是**本章全部镜**的目标顺序（少一个就撞号，多一个就越界）。
 *
 * 章与章之间不重排：把本章的目标序按"原来占着的那几个全局位置"填回去，
 * 其余章节相对位置不动 —— 这是 `applyTargetOrder` 的完整序要求，也是"只重排本章"的正确表达。
 */
export function reorderChapterShots({ projectId, chapterId, orderedIds } = {}) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT id, shot_no FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no ASC',
  ).all(projectId, chapterId);
  const current = rows.map((r) => String(r.id));
  if (!current.length) throw editError('CHAPTER_HAS_NO_SHOTS', '本章还没有分镜，无需排序');
  const target = (Array.isArray(orderedIds) ? orderedIds : []).map(String);
  if (target.length !== current.length) {
    throw editError('REORDER_INCOMPLETE',
      `排序需要提交本章全部 ${current.length} 个镜，收到 ${target.length} 个`, { expected: current.length, got: target.length });
  }
  const known = new Set(current);
  if (new Set(target).size !== target.length) throw editError('REORDER_DUPLICATED', '排序里有重复的镜 id');
  for (const id of target) {
    if (!known.has(id)) throw editError('REORDER_UNKNOWN_SHOT', `镜 ${id} 不属于本章`, { shot_id: id });
  }

  return txProject(projectId, () => {
    const global = listAuthoritativeShots(projectId).map((r) => String(r.id));
    // 本章在全局序里占的位置（升序），按这些位置回填新的章内序
    const slots = [];
    global.forEach((id, i) => { if (known.has(id)) slots.push(i); });
    const next = [...global];
    slots.forEach((slot, i) => { next[slot] = target[i]; });
    const r = applyTargetOrder(projectId, next);
    const projection = reprojectChapter(projectId, chapterId);
    return { reordered: target.length, ...r, projection };
  });
}

/** 场次改名：同一 `scene_uid` 下的镜统一换 `scene_key`（逐镜走 A2 update 审计，不批量 SQL 裸改）。 */export function renameScene({ projectId, chapterId, sceneUid, sceneKey } = {}) {
  const key = String(sceneKey || '').trim();
  if (!key) throw editError('SCENE_KEY_REQUIRED', '场次名不能为空');
  const db = getDb();
  const rows = db.prepare(
    'SELECT id FROM story_shots WHERE project_id = ? AND chapter_id = ? AND scene_uid = ? ORDER BY shot_no ASC',
  ).all(projectId, chapterId, String(sceneUid || ''));
  if (!rows.length) throw editError('SCENE_NOT_FOUND', '该场次下没有镜', { scene_uid: sceneUid });
  return txProject(projectId, () => {
    for (const r of rows) updateStoryShot(r.id, { scene_key: key });
    const projection = reprojectChapter(projectId, chapterId);
    return { renamed: rows.length, scene_key: key, projection };
  });
}

/**
 * 场次场景：把「这一场发生在哪个场景」这件事落到 `scene_states`（场次基线），
 * 并同步本场次**全部**镜的场景引用与 `scene_id`/`scene_uid`。
 *
 * 为什么必须按场次而不是按镜：
 *   `resolveShotAssets` 会用 `scene_states.scene_id` 校验每镜引用的场景资产
 *   （`SCENE_ASSET_MISMATCH`）。若允许逐镜绑定，同一个场次里就会出现"镜 1 在大厅、
 *   镜 2 在走廊"，投影出来的段也会互相矛盾 —— 这不是创作自由，是数据不一致。
 *
 * 身份统一：有了基线之后，`story_shots.scene_uid` 一律对齐到 `scene_states.id`
 * （D-30-02：场次身份 = scene_states.id，scene_key 只是可改别名）。
 * 没有基线之前工作台用的本地 `sc_*` 分组 id 会在这一步被替换，之后的场次改名走 uid，不会裂身份。
 *
 * @param {{projectId:string, chapterId:string, sceneUid?:string, sceneKey:string, assetId?:string}} p
 */
export function setSceneAsset({ projectId, chapterId, sceneUid = '', sceneKey = '', assetId = '' } = {}) {
  const key = String(sceneKey || '').trim();
  const uid = String(sceneUid || '').trim();
  if (!key && !uid) throw editError('SCENE_KEY_REQUIRED', '必须给出场次（scene_key 或 scene_uid）');
  const db = getDb();
  const rows = key
    ? db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? AND scene_key = ? ORDER BY shot_no ASC')
      .all(projectId, chapterId, key)
    : db.prepare('SELECT * FROM story_shots WHERE project_id = ? AND chapter_id = ? AND scene_uid = ? ORDER BY shot_no ASC')
      .all(projectId, chapterId, uid);
  if (!rows.length) throw editError('SCENE_NOT_FOUND', '该场次下没有镜', { scene_key: key, scene_uid: uid });
  const effKey = key || rows[0].scene_key;
  const asset = String(assetId || '').trim();

  return txProject(projectId, () => {
    // ① 基线：已有就按 uid 更新（改 scene_id），没有就新建
    const existing = db.prepare(
      'SELECT * FROM scene_states WHERE project_id = ? AND (id = ? OR scene_key = ?) ORDER BY id = ? DESC LIMIT 1',
    ).get(projectId, uid, effKey, uid);
    const baselineRows = [{
      scene_key: effKey,
      scene_id: asset,
      ...(existing ? { scene_uid: existing.id } : {}),
    }];
    const up = upsertSceneStates(projectId, baselineRows, { origin: 'storyboard.scene-asset' });
    const base = up.scenes[0];

    // ② 本场次每一镜：统一场次身份 + 只改 scene 这一个 role（增量，不动人物/道具等绑定）
    for (const r of rows) {
      if (String(r.scene_uid || '') !== String(base.id) || String(r.scene_id || '') !== asset) {
        updateStoryShot(r.id, { scene_uid: base.id, scene_id: asset });
      }
      applyShotAssets({
        projectId, shotId: r.id, sceneKey: effKey,
        input: asset ? { scenes: [{ asset_id: asset }] } : { scenes: [] },
      });
    }

    // ③ 段跟着场景变化重投影
    const projection = reprojectChapter(projectId, chapterId);
    return {
      scene_key: effKey,
      scene_uid: base.id,
      scene_id: asset,
      updated_shots: rows.length,
      created_baseline: !!base.created,
      projection,
    };
  });
}
