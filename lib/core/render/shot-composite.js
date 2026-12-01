// 结构化项目的复合创建 / PATCH 分流（P10-A 阶段 C · C-06 / D02-40 §4.6）
//
// 把「三步同事务」从 HTTP 路由里抽出来，理由有两条：
//   ① 路由层没法在 node:test 里直接跑（NextResponse / NextRequest），抽出来才测得到真行为；
//   ② 同样的三步也会被 Agent 或脚本调用，逻辑留在路由里就会各写一份、慢慢分叉。
//
// 三步（D02-40 §4.6，写死）：
//   ① insertStoryShot      写 Stage 3 镜头（A 组内容）
//   ② projectRenderUnits   建段 + 回写 segment_id
//   ③ ShotParams.update    写段级生成参数（B 组）
// 任一步失败 ⇒ 整体回滚：不允许「镜建了段没建」，也不允许留下无归属的段。
import { getDb, txProject } from '../db.js';
import { insertStoryShot, applyTargetOrder, listAuthoritativeShots } from './global-no.js';
import { projectSceneUnits } from './project-units.js';
import { ShotParams } from './unit-params.js';
import { writeShotAssets } from './shot-assets.js';
import { groupOfShotField } from '../writer.js';
import { SHOT_EDIT_FIELDS } from './story-fields.js';

function httpError(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  if (detail) e.detail = detail;
  return e;
}

/** 把 A 组（shots 列名）映射到 story_shots 的列名。没有落点的字段必须报错，不静默丢。 */
const A_TO_STORY = Object.freeze({
  visual: 'visual_content', camera: 'cam_note', dialogue: 'dialogue', narration: 'narration', duration: 'story_duration',
});

export const STORY_MAPPED_FIELDS = Object.freeze(Object.keys(A_TO_STORY));

/** 六个 *_ids 不是"没有落点"，而是落到 shot_assets（A3 接线）；blocking / sub_shots / refs 才是真没有。 */
const VIA_ASSETS = new Set(['character_ids', 'scene_ids', 'prop_ids', 'costume_ids', 'age_ids', 'audio_ids']);
const NO_COLUMN = new Set(['idx', 'chapter', 'scene_name']);

/**
 * 结构化创建/插入共用的字段门禁（校验逻辑只此一份，避免两条路径慢慢分叉）。
 * @returns {{aFields:string[], bFields:string[]}}
 */
function classifyCreatePatch(patch = {}) {
  const denied = Object.keys(patch).filter((k) => ['C', 'D', 'E'].includes(groupOfShotField(k)) && k !== 'updated_at');
  if (denied.length) {
    throw httpError('HTTP_SHOT_FIELD_DENIED',
      '结构化项目不接受这些字段：' + denied.join(', ') + '（产物归生成侧、快照归项目参数）', { fields: denied });
  }
  const aFields = Object.keys(patch).filter((k) => groupOfShotField(k) === 'A');
  const bFields = Object.keys(patch).filter((k) => groupOfShotField(k) === 'B');
  for (const k of aFields) {
    if (!A_TO_STORY[k] && !VIA_ASSETS.has(k) && !NO_COLUMN.has(k)) {
      throw httpError('STAGE3_FIELD_NOT_MAPPED', `字段 ${k} 在 Stage 3 没有对应落点，拒绝静默丢弃`, { field: k });
    }
  }
  return { aFields, bFields };
}

/**
 * A3 唯一生产入口的收口包装：工作台（story-shot-edit）也走这里写资产引用，
 * 而不是自己再调一次 `writeShotAssets` —— A3-05 静态护栏要求生产调用方只有
 * 「复合入口 / Agent / 结构化导入」三处，多一处就说明有人开了资产写入旁路。
 *
 * @param {{projectId:string, shotId:string, sceneKey?:string, input:object}} p
 */
export function applyShotAssets({ projectId, shotId, sceneKey, input }) {
  return writeShotAssets({ projectId, shotId, sceneKey, input });
}

/** 把 patch 里的 *_ids 变成 shot_assets 的引用行（A3 接线）。 */
function writeAssetsOfPatch({ projectId, shotId, sceneKey, patch }) {
  const ASSET_INPUTS = [
    ['character_ids', 'character'], ['scene_ids', 'scene'], ['prop_ids', 'prop'],
    ['costume_ids', 'costume'], ['age_ids', 'age'], ['audio_ids', 'voice'],
  ];
  const assetsInput = [];
  for (const [key, role] of ASSET_INPUTS) {
    const v = patch[key];
    if (!Array.isArray(v)) continue;
    v.filter(Boolean).forEach((assetId, i) => assetsInput.push({ role, asset_id: String(assetId), order_no: i + 1 }));
  }
  if (assetsInput.length) {
    writeShotAssets({ projectId, shotId, sceneKey, input: { assets: assetsInput } });
  }
}


/**
 * 结构化项目：一次请求建「镜 + 段 + 段级参数」。
 *
 * @param {{projectId:string, chapterId:string, chapterTitle:string, sceneKey:string, sceneUid?:string, patch:object}} p
 * @returns {{segment_id:string, story_shot_id:string, shot:object}}
 */
export function createStructuredShot({ projectId, chapterId, chapterTitle, sceneKey, sceneUid = '', patch = {}, extra = {} } = {}) {
  const { aFields, bFields } = classifyCreatePatch(patch);
  // `extra` 是 Stage 3 原生内容列（景别/机位/运镜/构图/光位…），由导演工作台直接给出。
  // 它们不在 legacy `pickShotFields` 白名单里，所以不能混进 patch；这里单独白名单校验。
  const extraKeys = Object.keys(extra || {}).filter((k) => extra[k] !== undefined);
  const badExtra = extraKeys.filter((k) => !SHOT_EDIT_FIELDS.includes(k));
  if (badExtra.length) {
    throw httpError('SHOT_EDIT_FIELD_INVALID', '创建时不接受这些 Stage 3 字段：' + badExtra.join(', '), { fields: badExtra });
  }

  return txProject(projectId, () => {
    const db = getDb();
    const maxRow = db.prepare('SELECT COALESCE(MAX(global_no),0) AS g FROM story_shots WHERE project_id = ?').get(projectId);
    const globalNo = Number(maxRow?.g || 0) + 1;
    const storyFields = {
      project_id: projectId, chapter_id: chapterId, scene_key: sceneKey,
      scene_uid: String(sceneUid || ''), global_no: globalNo,
      shot_no: patch.idx != null ? Number(patch.idx) : globalNo,
    };
    for (const k of aFields) {
      const col = A_TO_STORY[k];
      if (col) storyFields[col] = patch[k];
    }
    for (const k of extraKeys) storyFields[k] = extra[k];
    const row = insertStoryShot(storyFields);

    // ② A3 接线（D02-46 §八：阶段 C 负责把 writeShotAssets 接进生产链路）：
    // 调用方给的 *_ids 变成 shot_assets 的引用行，投影再从那里读出段的六组 id。
    // 没有这一步，结构化项目写进来的绑定只会停在 shots.*_ids（legacy 列），Stage 3 侧永远是空的。
    writeAssetsOfPatch({ projectId, shotId: row.id, sceneKey, patch });

    // ③ 整段重投影（同一场次）：让段行与 Stage 3 权威立刻一致
    projectSceneUnits({ projectId, chapterId, sceneUid: String(sceneUid || ''), writer: 'projection' });
    const segId = db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(row.id)?.segment_id || '';
    if (!segId) throw httpError('PROJECTION_MISSING_SEGMENT', '投影后仍未拿到 segment_id：拒绝返回半成品');

    if (bFields.length) {
      const bf = {};
      for (const k of bFields) bf[k] = patch[k];
      ShotParams.update(segId, bf, { origin: 'POST /shots' });
    }
    return { segment_id: segId, story_shot_id: row.id, shot: null, chapterTitle };
  });
}

/**
 * 结构化项目：在「第 insertAt 镜之前」插入一条新镜（同一条三步事务）。
 *
 * 为什么不能像 legacy 那样直接 `Shots.insertAt`：结构化项目的镜在 `story_shots`，
 * 段由投影派生，`shots.idx` 只是章内序投影结果；且 `uq_ss_sn(chapter_id, shot_no)` 是唯一索引，
 * 不能先写一个已存在的 `shot_no`。
 *
 * 做法（=冻结语义「global_no 定位 + 重投影」）：
 *   ① 先把新镜**追加**到本章末尾（`shot_no = max+1`、`global_no = MAX+1`，都不撞唯一索引）；
 *   ② 用权威序（章 seq → shot_no）拼出目标序，把新镜挪到锚点镜之前；
 *   ③ `applyTargetOrder` 两阶段重编 `shot_no` / `global_no`（章内顺延，后面的镜整体 +1）；
 *   ④ 整段/整章重投影，让 `segment_id` 与段内容立刻一致；
 *   ⑤ 有 B 组字段则写 `ShotParams`。
 * 任一步失败整体回滚，不会留下「镜插了段没跟上」或「号重编了镜没插」的中间态。
 *
 * 边界：若插入点附近的段上有候选，重投影会按 D02-49/50 fail-closed 拒绝 —— 这是预期行为，
 * 不是本函数吞掉的错误（错误码原样抛给调用方）。
 */
export function insertStructuredShot({
  projectId, chapterId, chapterTitle, sceneKey, sceneUid = '', insertAt, patch = {},
} = {}) {
  const at = Number(insertAt);
  if (!Number.isInteger(at) || at < 1) {
    throw httpError('HTTP_INSERT_AT_INVALID', 'insert_at 必须是不小于 1 的整数', { insert_at: insertAt });
  }
  const { aFields, bFields } = classifyCreatePatch(patch);

  return txProject(projectId, () => {
    const db = getDb();
    const rows = db.prepare(
      'SELECT id, shot_no FROM story_shots WHERE project_id = ? AND chapter_id = ? ORDER BY shot_no ASC',
    ).all(projectId, chapterId);
    const maxNo = rows.length ? Number(rows[rows.length - 1].shot_no) : 0;
    if (at > maxNo + 1) {
      throw httpError('HTTP_INSERT_AT_OUT_OF_RANGE',
        `insert_at 超出范围：本章当前 ${maxNo} 镜，最多插到第 ${maxNo + 1} 位`, { insert_at: at, max: maxNo });
    }
    // 锚点 = 现在占着 insertAt 的那一镜；没有（= 插到末尾）就不需要重排
    const anchor = rows.find((r) => Number(r.shot_no) === at) || null;

    const g = db.prepare('SELECT COALESCE(MAX(global_no),0) AS g FROM story_shots WHERE project_id = ?').get(projectId);
    const globalNo = Number(g?.g || 0) + 1;
    const storyFields = {
      project_id: projectId, chapter_id: chapterId, scene_key: sceneKey,
      scene_uid: String(sceneUid || ''), global_no: globalNo,
      // 先追加到章末：insertAt 位置此刻被老镜占着，直接写会撞 uq_ss_sn
      shot_no: maxNo + 1,
    };
    for (const k of aFields) {
      const col = A_TO_STORY[k];
      if (col) storyFields[col] = patch[k];
    }
    const row = insertStoryShot(storyFields);
    writeAssetsOfPatch({ projectId, shotId: row.id, sceneKey, patch });

    // ②③ 把新镜挪到锚点之前（纯追加时跳过，零写入）
    if (anchor) {
      const order = listAuthoritativeShots(projectId).map((r) => String(r.id)).filter((id) => id !== String(row.id));
      const pos = order.indexOf(String(anchor.id));
      if (pos < 0) {
        throw httpError('HTTP_INSERT_AT_ANCHOR_MISSING',
          '插入锚点镜在权威序中不存在（可能被并发删除），本次插入已回滚', { insert_at: at, anchor: anchor.id });
      }
      order.splice(pos, 0, String(row.id));
      applyTargetOrder(projectId, order);
    }

    // ④ 重投影（与创建同口径）
    projectSceneUnits({ projectId, chapterId, sceneUid: String(sceneUid || ''), writer: 'projection' });
    const segId = db.prepare('SELECT segment_id FROM story_shots WHERE id = ?').get(row.id)?.segment_id || '';
    if (!segId) throw httpError('PROJECTION_MISSING_SEGMENT', '投影后仍未拿到 segment_id：拒绝返回半成品');

    // ⑤ 段级生成参数
    if (bFields.length) {
      const bf = {};
      for (const k of bFields) bf[k] = patch[k];
      ShotParams.update(segId, bf, { origin: 'POST /shots?insert_at' });
    }
    return { segment_id: segId, story_shot_id: row.id, shot: null, chapterTitle, inserted_at: at };
  });
}

/**
 * PATCH 三分流（纯函数，便于单测）：返回 { kind, fields }。
 * kind ∈ 'stage3' | 'denied' | 'params' | 'empty'。互斥：混组一律按"更严"的那一类拒。
 */
export function classifyStructuredPatch(patch = {}) {
  const by = { A: [], B: [], C: [], D: [], E: [] };
  for (const k of Object.keys(patch)) {
    const g = groupOfShotField(k);
    if (g) by[g].push(k);
  }
  if (by.A.length) return { kind: 'stage3', fields: by.A };
  const bad = [...by.C, ...by.E, ...by.D];
  if (bad.length) return { kind: 'denied', fields: bad };
  if (by.B.length) return { kind: 'params', fields: by.B };
  return { kind: 'empty', fields: [] };
}
