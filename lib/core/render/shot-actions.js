// 动作写入器（`shot_actions`）—— D02-06 §4.4 / A1~A5 审计矩阵 A5（D02-40 §6.2）
//
// 一句话模型：**一条动作 = 一行**，主键 `id`（不是复合键），项目经 `shot_id` 反查。
//
// 三条不许越界：
//   ① **不得把动作塞进站位或文本字段**。动作有 `t_from`/`t_to`/`tier`/`path_json` 等时间与轨迹语义，
//      塞进 `shot_blockings.current_task` 就只剩一句自然语言，投影与求解都拿不到结构。
//   ② **按行做 create/update/delete**。同一镜的动作行由 `id` 定位；调用方给 id = 改这一行，
//      不给 id = 新增一行。**不做"整组删除重建"** —— 重建会让每一轮都产生全量假日志。
//   ③ **`shot_id` 不可跨镜移动**。给 id 却指向别的镜，等于把动作搬走；这里当场拒。
//
// 归属：`shot_actions` 无 `project_id`，只能经 `story_shots` 反查（D02-40 §6.3）。
import { getDb, txProject, assertProjectLocked } from '../db.js';
import { recordChange, rawGet } from '../changelog.js';
import { uid } from '../utils.js';
import { ENUMS } from '../validate/enums.js';

export function shotActionError(code, message, detail = {}) {
  const e = new Error(message);
  e.code = code;
  e.detail = detail;
  return e;
}

const ACTION_COLUMNS = [
  'actor_id', 'action_type', 'is_primary', 'tier', 'init_state', 'trigger_json', 'path_json',
  'force_json', 'speed_json', 'power', 'cog', 'body_parts', 'contact_json', 'result_json',
  'follow_through', 'recovery', 'end_state', 'sync_json', 't_from', 't_to',
];
const JSON_COLUMNS = new Set([
  'init_state', 'trigger_json', 'path_json', 'force_json', 'speed_json', 'body_parts',
  'contact_json', 'result_json', 'end_state', 'sync_json',
]);

/**
 * 写入某镜的动作（**行级** upsert + delete）。
 * @param {string} shotId
 * @param {Array<object>} rows 有 `id` 的按 id 更新；无 `id` 的新建；本次未出现的既有行 = 删除
 * @returns {{shot_id:string, written:number, audit:{added:number,removed:number,changed:number}}}
 */
export function writeShotActions(shotId, rows) {
  if (!shotId) throw shotActionError('SHOT_REQUIRED', 'writeShotActions 必须指定 shotId');
  const list = Array.isArray(rows) ? rows : [];
  const shot = getDb().prepare('SELECT id, project_id FROM story_shots WHERE id = ?').get(shotId);
  if (!shot) throw shotActionError('SHOT_NOT_FOUND', `镜不存在：${shotId}`, { shot_id: shotId });
  const projectId = shot.project_id;

  // 纯校验：字段白名单 + 同一批 id 不得重复
  const seen = new Set();
  const normalized = list.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw shotActionError('ACTION_INVALID', `rows[${i}] 必须是对象`, { index: i });
    const id = String(raw.id ?? '').trim();
    if (id) {
      if (seen.has(id)) throw shotActionError('ACTION_DUPLICATED', `同一批里动作 id「${id}」出现多次`, { id });
      seen.add(id);
    }
    const out = { ...(id ? { id } : {}) };
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'id' || k === 'shot_id') continue;
      if (!ACTION_COLUMNS.includes(k)) {
        throw shotActionError('ACTION_FIELD_INVALID', `动作不接受字段 ${k}`, { index: i, field: k });
      }
      out[k] = JSON_COLUMNS.has(k) && v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
    }
    return out;
  });

  return txProject(projectId, () => {
    assertProjectLocked(projectId);
    const db = getDb();
    // 锁内复核（同 shot-blockings）：镜在读锁前被删/换项目时，明确报错而不是靠审计反查兜底。
    const still = db.prepare('SELECT project_id FROM story_shots WHERE id = ?').get(shotId);
    if (!still) throw shotActionError('SHOT_NOT_FOUND', `镜在取锁前被删除：${shotId}`, { shot_id: shotId });
    if (String(still.project_id) !== String(projectId)) {
      throw shotActionError('SHOT_NOT_IN_PROJECT', `镜 ${shotId} 的项目在取锁前后发生变化`, {
        shot_id: shotId, expected: projectId, actual: still.project_id,
      });
    }
    const beforeRows = db.prepare('SELECT * FROM shot_actions WHERE shot_id = ? ORDER BY t_from ASC, id ASC').all(shotId);
    const beforeById = new Map(beforeRows.map((r) => [r.id, r]));
    const keep = new Set();

    let added = 0; let changed = 0; let removed = 0;

    for (const r of normalized) {
      if (r.id) {
        const b = beforeById.get(r.id);
        if (!b) throw shotActionError('ACTION_NOT_FOUND', `动作不存在：${r.id}`, { shot_id: shotId, id: r.id });
        // 跨镜移动必须拒：否则日志会记在"新镜"名下，回滚时还原到错的位置
        if (String(b.shot_id) !== String(shotId)) {
          throw shotActionError('ACTION_CROSS_SHOT', `动作 ${r.id} 属于镜 ${b.shot_id}，不得移动到 ${shotId}`, {
            shot_id: shotId, id: r.id, owner_shot: b.shot_id,
          });
        }
        keep.add(r.id);
        const cols = Object.keys(r).filter((c) => c !== 'id');
        if (!cols.length) continue;
        const sets = cols.map((c) => c + ' = ?');
        db.prepare(`UPDATE shot_actions SET ${sets.join(', ')} WHERE id = ?`).run(...cols.map((c) => r[c]), r.id);
        const after = rawGet('shot_action', r.id);
        const logId = recordChange({ entity: 'shot_action', action: 'update', before: b, after, entityId: r.id, meta: { origin: 'writeShotActions' } });
        // `recordChange` 对"只有易变列变化"返回 null；该表 VOLATILE 为空集，所以恒有日志
        if (logId) changed += 1;
        continue;
      }
      // 新建：id 由这里生成（不接受调用方伪造的 shot_id）
      const id = uid();
      const cols = ['id', 'shot_id', ...Object.keys(r)];
      const vals = [id, shotId, ...Object.values(r)];
      db.prepare(`INSERT INTO shot_actions (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
      const after = rawGet('shot_action', id);
      recordChange({ entity: 'shot_action', action: 'create', after, entityId: id, meta: { origin: 'writeShotActions' } });
      added += 1;
    }

    // 本次未出现的既有行 = 删除（行级，不整组重来）
    for (const b of beforeRows) {
      if (keep.has(b.id)) continue;
      db.prepare('DELETE FROM shot_actions WHERE id = ?').run(b.id);
      recordChange({ entity: 'shot_action', action: 'delete', before: b, entityId: b.id, meta: { origin: 'writeShotActions' } });
      removed += 1;
    }

    return { shot_id: shotId, written: normalized.length, audit: { added, removed, changed } };
  });
}

/** 读回（投影/求解只读用） */
export function listShotActions(shotId) {
  return getDb().prepare('SELECT * FROM shot_actions WHERE shot_id = ? ORDER BY t_from ASC, id ASC').all(shotId);
}

/**
 * Stage 3 的 **动作输入** 归一化与校验（D02-65 R2 任务 A）。
 *
 * 由 `set_storyboard` 的 `actions` 字段进入；只产出 `writeShotActions` 认识的列，
 * 不新增字段、不新增表（`shot_actions` 是唯一动作权威）。
 *
 * 校验分两级：
 *   · `error`  ⇒ 调用方必须抛错回滚（写进去就是错事实，不能"先写再说"）；
 *   · `warning`⇒ 记账并回传（动作与时间轴语义不一致这类问题交审核判断，不硬拦）。
 *
 * @param {Array<object>} rows 模型提交的动作
 * @param {{duration?:number, characterIds?:string[], nameToId?:object, timeSlices?:Array<object>}} opt
 *   `characterIds` = 该镜**真实**角色资产引用（`shot_assets.role='character'`），动作角色必须落在其中。
 * @returns {{rows:Array<object>, issues:Array<{severity:'error'|'warning', code:string, message:string, index?:number, actor?:string}>}}
 */
export function normalizeActionInputs(rows, { duration = 0, characterIds = [], nameToId = {}, timeSlices = [] } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const types = new Set((ENUMS.action_type && ENUMS.action_type.values) || []);
  const charSet = new Set((characterIds || []).map((x) => String(x)));
  const slices = Array.isArray(timeSlices) ? timeSlices : [];
  const dur = Number(duration) || 0;
  const out = [];
  const issues = [];
  const push = (severity, code, message, extra = {}) => issues.push({ severity, code, message, ...extra });

  list.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      push('error', 'ACTION_INVALID', '动作必须是对象', { index });
      return;
    }
    // 角色：允许 actor_id（id）或 actor（资产名），两者都要落到本镜真实角色引用上
    const rawActor = String(raw.actor_id ?? '').trim();
    const rawName = String(raw.actor ?? '').trim();
    let actorId = rawActor || (rawName ? String(nameToId[rawName] || '') : '');
    if (!actorId && rawName && charSet.has(rawName)) actorId = rawName;
    if (!actorId) {
      push('error', 'ACTION_ACTOR_UNRESOLVED',
        '动作角色无法对应到本镜角色资产' + (rawName ? '（' + rawName + '）' : '') + '：请用 actor_id 或与资产同名的 actor',
        { index, actor: rawName });
      return;
    }
    if (charSet.size && !charSet.has(actorId)) {
      push('error', 'ACTION_ACTOR_NOT_IN_SHOT',
        '动作角色不属于本镜（' + (rawName || actorId) + '）：本镜角色为 ' + [...charSet].join('、'),
        { index, actor: actorId });
      return;
    }
    if (!charSet.size) {
      push('error', 'ACTION_ACTOR_NOT_IN_SHOT', '本镜没有任何角色资产引用，动作无处归属（先绑 characters）', { index });
      return;
    }

    const actionType = String(raw.action_type || '').trim();
    if (!actionType) { push('error', 'ACTION_TYPE_REQUIRED', '动作必须给 action_type', { index }); return; }
    if (types.size && !types.has(actionType)) {
      push('error', 'ACTION_TYPE_INVALID',
        'action_type「' + actionType + '」不在权威枚举内（' + [...types].join('/') + '）', { index });
      return;
    }

    const hasFrom = raw.t_from != null && raw.t_from !== '';
    const hasTo = raw.t_to != null && raw.t_to !== '';
    if (!hasFrom || !hasTo) {
      push('error', 'ACTION_TIME_MISSING',
        '动作必须给 t_from / t_to（秒）。本镜时长 ' + dur + 's 内；时间轴只用于让人看懂动作发生在第几秒，'
        + '不能替代动作自身的时间区间', { index });
      return;
    }
    const tFrom = Number(raw.t_from);
    const tTo = Number(raw.t_to);
    if (!Number.isFinite(tFrom) || !Number.isFinite(tTo)) {
      push('error', 'ACTION_TIME_INVALID', 't_from / t_to 必须是数字秒', { index });
      return;
    }
    if (!(tTo > tFrom)) {
      push('error', 'ACTION_TIME_INVERTED', 't_to 必须大于 t_from（当前 ' + tFrom + '→' + tTo + '）', { index });
      return;
    }
    if (tFrom < -0.001 || (dur > 0 && tTo > dur + 0.05)) {
      push('error', 'ACTION_TIME_OUT_OF_RANGE',
        '动作时间 ' + tFrom + '-' + tTo + 's 超出本镜时长 ' + dur + 's', { index });
      return;
    }

    // 时间轴语义：动作区间必须落进至少一个非 dialogue 切片，否则它"发生在只有台词的时间里"
    if (slices.length) {
      const overlap = slices.filter((s) => Number(s.to) > tFrom + 1e-6 && Number(s.from) < tTo - 1e-6);
      if (!overlap.length) {
        push('warning', 'ACTION_NOT_IN_TIMELINE',
          '动作 ' + tFrom + '-' + tTo + 's 没有落进任何时间切线（时间轴 ' + slices.map((s) => s.from + '-' + s.to).join(', ') + '）',
          { index, actor: actorId });
      } else if (overlap.every((s) => String(s.kind) === 'dialogue')) {
        push('warning', 'ACTION_IN_DIALOGUE_ONLY',
          '动作 ' + tFrom + '-' + tTo + 's 只落在台词切片里（该区间是说话，不是做动作）', { index, actor: actorId });
      }
    }

    const row = { actor_id: actorId, action_type: actionType, t_from: tFrom, t_to: tTo };
    if (raw.is_primary != null) row.is_primary = raw.is_primary ? 1 : 0;
    if (raw.tier) row.tier = String(raw.tier);
    if (raw.init_state) row.init_state = raw.init_state;
    if (raw.path_json) row.path_json = raw.path_json;
    if (raw.force_json) row.force_json = raw.force_json;
    if (raw.speed_json) row.speed_json = raw.speed_json;
    if (raw.contact_json) row.contact_json = raw.contact_json;
    if (raw.result_json) row.result_json = raw.result_json;
    if (raw.end_state) row.end_state = raw.end_state;
    if (raw.body_parts) row.body_parts = raw.body_parts;
    if (raw.power != null) row.power = Number(raw.power) || 0;
    if (raw.cog) row.cog = String(raw.cog);
    if (raw.follow_through) row.follow_through = String(raw.follow_through);
    if (raw.recovery) row.recovery = String(raw.recovery);
    if (raw.id) row.id = String(raw.id);
    out.push(row);
  });

  // 同一角色在同一时刻只能有一条主动作：两条 primary 重叠说明模型没想清谁在动
  const primaries = out.filter((r) => Number(r.is_primary) === 1);
  for (let i = 0; i < primaries.length; i += 1) {
    for (let j = i + 1; j < primaries.length; j += 1) {
      if (primaries[i].actor_id !== primaries[j].actor_id) continue;
      if (primaries[i].t_from < primaries[j].t_to && primaries[j].t_from < primaries[i].t_to) {
        push('warning', 'ACTION_PRIMARY_OVERLAP',
          '同一角色 ' + primaries[i].actor_id + ' 的两条主动作时间重叠（' + primaries[i].t_from + '-'
          + primaries[i].t_to + 's 与 ' + primaries[j].t_from + '-' + primaries[j].t_to + 's）', {});
      }
    }
  }
  return { rows: out, issues };
}
