// 可回滚变更日志：内容表（projects / chapters / shots / assets / reference_images）的
// 每次增删改都留一份「原始行快照」，支持按单条 / 按批次 / 按时间点逆序回滚。
//
// 设计要点：
// 1) 埋点在 DB 层（db.js 调用 recordChange），所以前端 UI、内置 Agent、外部 harness
//    三方写入全部被覆盖；来源与批次用 AsyncLocalStorage 传递，异步并发下不会串号。
// 2) 快照存「原始 DB 行」（SELECT * 的原样文本值），回滚直接 INSERT OR REPLACE 复原，
//    不做字段映射，杜绝 toXxx 解析/序列化造成的漂移。
// 3) 回滚自身也写一条 action='rollback' 日志（before=回滚前状态，after=复原后状态），
//    所以「回滚的回滚」= 重做，链路完整、可审计。
// 4) 硬约束：绝不允许因回滚而删掉项目（entity=project 且无 before 时直接拒绝）。
import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb, tx } from './db.js';
import { uid, now, safeJsonParse } from './utils.js';
// 回滚保护要读 structured_spec。该列的唯一读写方是 structured-spec.js（D02-03 V3 §六 D-05），
// 所以这里 import 它，不内联 SQL。两者是相互引用（它 import 本模块的 recordChange/rawGet），
// 但都只在函数调用期使用，模块初始化期不取用 —— ESM 循环可以正常解析。
import { isStructuredSpec } from './structured-spec.js';

const als = new AsyncLocalStorage();

// 实体元数据（表驱动）。V3 起点：从 `{entity: 表名}` 升级成 `{table, pk, projectOf}`，
// 因为 render_selections 的主键是 `unit_id`（不是 `id`）、也没有 `project_id` 列。
//
// 为什么必须表驱动而不是"再写几个 if"：
//   rawGet / applyInverse 里原本硬编码 `WHERE id=?`，`render_selections` 会直接抛
//   `no such column: id`；而 projectIdOf 只认 `row.project_id`，取不到就静默 return null
//   ——业务照常提交、审计悄悄没了，比报错更难发现（V2 的 R-02 就是漏了这一点）。
//
// 新增实体只在这里加一行，且必须同时给出 pk 与 projectOf：
//   pk        —— 该表的主键列名（用于点查、删除、PG 的 ON CONFLICT）
//   projectOf —— 从一行解析出所属项目 id；解析不到要**抛错**，不许返回空串装作成功
function projectIdOfUnit(unitId) {
  if (!unitId) return '';
  const r = getDb().prepare('SELECT project_id FROM render_units WHERE id = ?').get(unitId);
  if (!r) {
    const e = new Error('render_selections 的 unit 不存在（孤儿单元）：' + unitId);
    e.code = 'SELECTION_ORPHAN_UNIT';
    throw e;
  }
  return r.project_id || '';
}

// Stage 3 的三张"镜的子表"都没有 `project_id` 列（D02-40 §6.3），只能经 `story_shots` 反查。
// 反查不到 = 归属无法解析 ⇒ 由调用方（recordChange）按 A 类 fail-closed 抛 AUDIT_PROJECT_UNRESOLVED，
// 这里只负责如实返回空串，不在这一层决定是抛还是忽略。
function projectIdOfShotChild(row) {
  const shotId = String(row?.shot_id || '');
  if (!shotId) return '';
  const r = getDb().prepare('SELECT project_id FROM story_shots WHERE id = ?').get(shotId);
  return r?.project_id || '';
}

// 实体元数据（表驱动）。V3 起点：从 `{entity: 表名}` 升级成 `{table, pk, projectOf}`，
// 因为 render_selections 的主键是 `unit_id`（不是 `id`）、也没有 `project_id` 列。
//
// 为什么必须表驱动而不是"再写几个 if"：
//   rawGet / applyInverse 里原本硬编码 `WHERE id=?`，`render_selections` 会直接抛
//   `no such column: id`；而 projectIdOf 只认 `row.project_id`，取不到就静默 return null
//   ——业务照常提交、审计悄悄没了，比报错更难发现（V2 的 R-02 就是漏了这一点）。
//
// 新增实体只在这里加一行，且必须同时给出 pk 与 projectOf：
//   pk        —— 该表的主键列名；**复合主键写成数组**（P10-A A-06，D-30-15）
//   projectOf —— 从一行解析出所属项目 id；解析不到要**抛错**，不许返回空串装作成功
export const ENTITY_META = {
  project: { table: 'projects', pk: 'id', projectOf: (row) => row?.id || '' },
  chapter: { table: 'chapters', pk: 'id', projectOf: (row) => row?.project_id || '' },
  shot: { table: 'shots', pk: 'id', projectOf: (row) => row?.project_id || '' },
  asset: { table: 'assets', pk: 'id', projectOf: (row) => row?.project_id || '' },
  reference: { table: 'reference_images', pk: 'id', projectOf: (row) => row?.project_id || '' },
  // 阶段 1 新增：选片的实体是"单元"，主键 unit_id，项目归属经 render_units 反查
  render_selection: { table: 'render_selections', pk: 'unit_id', projectOf: (row) => projectIdOfUnit(row?.unit_id) },

  // ── P10-A · A1~A5（D-30-15 v3，D02-40 §6.2/§6.3）────────────────────────
  // 这五个是 **A 类必需审计实体**：未登记 / 归属解析失败 / 快照读不到 一律 fail-closed（§6.6）。
  // 登记它们的意义不是"能记日志了"，而是"写入器可以用 recordChange 而不再静默返回 null"。
  scene_state: { table: 'scene_states', pk: 'id', projectOf: (row) => row?.project_id || '' },
  story_shot: { table: 'story_shots', pk: 'id', projectOf: (row) => row?.project_id || '' },
  // 复合主键两张：WHERE 单列会命中多行，get() 静默返回第一行 ⇒ 审计快照写错行且看不出错
  shot_asset: { table: 'shot_assets', pk: ['shot_id', 'role', 'asset_id'], projectOf: projectIdOfShotChild },
  shot_blocking: { table: 'shot_blockings', pk: ['shot_id', 'character_id'], projectOf: projectIdOfShotChild },
  shot_action: { table: 'shot_actions', pk: 'id', projectOf: projectIdOfShotChild },
};

// A 类（必需审计，5 个）：任何一条无法记录都必须抛错并让业务事务回滚。
// B 类（非必需）：只有既有 6 实体，保留 console.warn + 计数。**名单是显式常量**——
// 将来新增实体默认落入 A 类（fail-closed）；要降为 B 类必须改这里并留下说明（§6.6 纪律 4）。
const AUDIT_REQUIRED = new Set(['scene_state', 'story_shot', 'shot_asset', 'shot_blocking', 'shot_action']);
const AUDIT_OPTIONAL = new Set(['project', 'chapter', 'shot', 'asset', 'reference', 'render_selection']);

// 审计失败计数（只给 B 类；A 类走抛错，不进这个计数器）
const auditWarnCounts = new Map();

function auditError(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  if (detail) Object.assign(e, detail);
  return e;
}

/** 复合主键的行标识：JSON 数组串（自描述、可逆；只在 pk 为数组时使用） */
export function compositeIdOf(values) {
  return JSON.stringify(values.map((v) => String(v ?? '')));
}

function parseCompositeId(id) {
  const s = String(id ?? '');
  if (!s.startsWith('[')) return null;
  try {
    const arr = JSON.parse(s);
    return Array.isArray(arr) ? arr.map((v) => String(v ?? '')) : null;
  } catch { return null; }
}

/** 一行 → `change_logs.entity_id`（单列主键 = 值本身；复合主键 = JSON 数组串） */
export function entityIdOf(entity, row) {
  const meta = ENTITY_META[entity];
  if (!meta || !row) return '';
  const keys = meta.pk;
  if (!Array.isArray(keys)) return String(row[keys] ?? '');
  return compositeIdOf(keys.map((k) => row[k]));
}

// 向后兼容的视图：老代码若把 ENTITY_TABLE[entity] 当表名用，仍然拿得到字符串。
// 新代码一律用 ENTITY_META（需要 pk 与归属解析）。
export const ENTITY_TABLE = Object.fromEntries(
  Object.entries(ENTITY_META).map(([k, v]) => [k, v.table]),
);

// update 若只动了这些字段则不记日志：它们是生成流水线的产物/状态，不是用户或外部写入的「内容」。
// 少了这份清单，每跑一轮视频都会为每条分镜刷出成批 status / *_path 变更，把内容日志彻底淹掉。
const VOLATILE = {
  project: new Set(['status', 'updated_at']),
  chapter: new Set(['status', 'updated_at', 'music_path', 'music_prompt_used']),
  // seed 是渲染参数：generateShotVideo 每次渲染都写入新随机值（tools.js），不是内容。
  // 不列为易变会有两个后果：① 每渲染一镜就刷出一条整行 update 日志，把内容日志淹掉；
  // ② 漂移检测会把「harness 写完分镜 → 应用顺手渲染一轮」判成内容漂移，
  //    于是那次内容回滚被 409 锁死（要 force 才能覆盖）——正是本清单要避免的事。
  shot: new Set(['status', 'error', 'updated_at', 'video_path', 'video_prompt_used', 'prompt_id', 'seed']),
  asset: new Set(['status', 'updated_at', 'image_path', 'audio_path', 'video_path', 'voice_ref', 'prompt_used', 'voice_desc_used', 'versions']),
  reference: new Set([]),
  // ── P10-A A1~A5（D02-40 §6.2 的 VOLATILE 列，逐字）────────────────────
  // A1 场次：state_rev 是幂等计数器、updated_at 是时间戳 —— 都不是创作内容
  scene_state: new Set(['state_rev', 'updated_at']),
  // A2 镜：voice_ids 是音色分配结果（可重算的派生物），updated_at 同上。
  // segment_id（D52-DEC-01 已批准 U-36-2 方案 A）：它是投影派生的**段归属指针**，
  // 由 projectRenderUnits 按 Stage 3 内容重算，不是创作内容。不列入会有两个后果：
  //   ① 首投每镜一条 A2 update 日志，把内容日志淹掉；
  //   ② 每条投影日志都成了「可把段归属回滚成旧值」的入口 —— 实测会把镜与段打脱钩。
  // 代价：段归属的**历史**不再进内容日志；现行归属由投影输入重算，运行时变更由
  // projectSceneUnits 的 `segmentWrites` 返回 + 运行日志记录（不是审计、不参与回滚）。
  story_shot: new Set(['updated_at', 'voice_ids', 'segment_id']),
  // A3/A4/A5 三张表没有时间列、也没有派生物 ⇒ 空集（任何列变化都是内容变化）
  shot_asset: new Set([]),
  shot_blocking: new Set([]),
  shot_action: new Set([]),
};

// 在指定来源下执行一段写操作：同一次调用内的所有变更共享一个 batch_id，可整批回滚。
export function withWriteContext(source, fn) {
  return als.run({ source: String(source || 'internal'), batchId: uid() }, fn);
}
export function currentSource() {
  const s = als.getStore();
  return s ? s.source : 'internal';
}
export function currentBatchId() {
  const s = als.getStore();
  return s ? s.batchId : '';
}

// 读原始行（未经 toXxx 解析），存在性/归属校验与快照都用它。
// 主键列名来自 ENTITY_META，不再写死 `id`（render_selections 用 unit_id）。
//
// 复合主键（P10-A A-06）：键必须是**完整**的 —— 数组或 `compositeIdOf()` 产出的 JSON 串。
//   命中 0 行  → 返回 null（"这一侧还不存在"是合法的，create 的 before 就是 null）
//   命中 >1 行 → 抛 AUDIT_PK_AMBIGUOUS（键不足以唯一定位，绝不能"取第一行装作读到了"）
//   键不完整   → 抛 AUDIT_PK_AMBIGUOUS（同上：半个键不是定位）
export function rawGet(entity, id) {
  const meta = ENTITY_META[entity];
  if (!meta || id == null || id === '') return null;
  const keys = meta.pk;
  if (!Array.isArray(keys)) {
    return getDb().prepare('SELECT * FROM ' + meta.table + ' WHERE ' + keys + ' = ?').get(id) || null;
  }
  const vals = Array.isArray(id) ? id.map((v) => String(v ?? '')) : parseCompositeId(id);
  if (!vals || vals.length !== keys.length) {
    throw auditError('AUDIT_PK_AMBIGUOUS',
      `${entity} 是复合主键 (${keys.join(', ')})，但传入的键不完整：${JSON.stringify(id)}`,
      { entity, pk: keys });
  }
  const where = keys.map((k) => k + ' = ?').join(' AND ');
  const rows = getDb().prepare(`SELECT * FROM ${meta.table} WHERE ${where}`).all(...vals);
  if (rows.length > 1) {
    throw auditError('AUDIT_PK_AMBIGUOUS',
      `${entity} 复合主键命中 ${rows.length} 行（${where}），拒绝猜测取哪一行`,
      { entity, pk: keys, hits: rows.length });
  }
  return rows[0] || null;
}

// 行的「归属项目」：由实体的 projectOf 解析（project 是它自己，其余读 project_id，
// render_selection 经 render_units 反查）。解析不到时抛错由调用方决定如何处置。
function projectIdOf(entity, row) {
  if (!row) return '';
  const meta = ENTITY_META[entity];
  if (!meta) return '';
  return meta.projectOf(row) || '';
}

/**
 * A 类（必需审计）实体的归属解析 —— **只认行快照**（D42-01）。
 *
 * 为什么不能沿用 `projectIdOf(...) || projectId`：
 *   调用方只要顺手传一个 projectId，就会把「这张 shot_asset 的 shot 已经不存在」这件事
 *   盖掉，日志落到一个**看起来合法**的项目名下。事后无法区分「归属是从真实行算出来的」
 *   与「归属是调用方嘴报的」——而审计的全部价值就在于能区分这两件事。
 *   所以 A 类必须 fail-closed：解析不到就抛，不接受兜底。
 *
 * 三个分支（顺序即判据）：
 *   1. before / after 都为空 —— 唯一例外，且**只对 `action === 'rollback'` 成立**：
 *      回滚撤一条早已不存在的行时没有行可归属，这时才允许沿用显式 projectId；
 *      它本身也不能为空，例外到此为止，不再扩大。
 *      非回滚动作两侧都没有快照 = 写入器没把落库后的行读回来，那是「审计写不出来」，
 *      不是「没有行可归属」—— 拿调用方的 id 顶上去，正是 D42-01 要灭的那种掩盖。
 *   2. 任一侧快照解析不到 —— 抛 AUDIT_PROJECT_UNRESOLVED，指出是哪一侧。
 *   3. 两侧都能解析但归属不同 —— 同样是「解析不出唯一归属」，抛而不是挑一侧记账。
 */
function requiredProjectIdOf(entity, action, before, after, explicit) {
  if (!before && !after) {
    // 例外只认回滚（D02-43 收口）。注意 create/update/delete 在调用点就会被
    // AUDIT_SNAPSHOT_UNREADABLE 挡住，走不到这里；能走到这里的非回滚动作是「未在
    // 快照铁律里枚举的动作名」（自定义批次名等），恰恰是最容易被拿来绕过归属检查的口子。
    if (action !== 'rollback') {
      throw auditError('AUDIT_PROJECT_UNRESOLVED',
        `${entity} 的 ${String(action)} 两侧都没有行快照；只有 rollback 允许无快照归属，拒绝用调用方传入的 projectId 兜底`,
        { entity, action, side: 'none', providedProjectId: explicit });
    }
    if (!explicit) {
      throw auditError('AUDIT_PROJECT_UNRESOLVED',
        `${entity} 无行快照且未提供 projectId：拒绝写入无归属的审计日志`,
        { entity, action, side: 'none' });
    }
    return explicit;
  }
  const fromBefore = before ? projectIdOf(entity, before) : '';
  const fromAfter = after ? projectIdOf(entity, after) : '';
  if (before && !fromBefore) {
    throw auditError('AUDIT_PROJECT_UNRESOLVED',
      `${entity} 的 before 快照无法解析所属项目（反查不到真实行）；不接受调用方传入的 projectId 兜底`,
      { entity, action, side: 'before', providedProjectId: explicit });
  }
  if (after && !fromAfter) {
    throw auditError('AUDIT_PROJECT_UNRESOLVED',
      `${entity} 的 after 快照无法解析所属项目（反查不到真实行）；不接受调用方传入的 projectId 兜底`,
      { entity, action, side: 'after', providedProjectId: explicit });
  }
  if (fromBefore && fromAfter && fromBefore !== fromAfter) {
    throw auditError('AUDIT_PROJECT_UNRESOLVED',
      `${entity} 的 before/after 归属不一致（${fromBefore} → ${fromAfter}）：不猜测以哪一侧记账`,
      { entity, action, side: 'both', fromBefore, fromAfter });
  }
  return fromAfter || fromBefore;
}

// 除「流水线易变字段」外是否真有内容变化
function contentChanged(entity, before, after) {
  const vol = VOLATILE[entity] || new Set();
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of keys) {
    if (vol.has(k)) continue;
    if (String(before?.[k] ?? '') !== String(after?.[k] ?? '')) return true;
  }
  return false;
}

// 记录一次内容变更。before / after 为原始行对象（null 表示该侧尚未存在）。
// projectId 是行两侧都不存在时的归属兜底（撤一条早已被删的行：没有行可归属，但这次回滚
// 仍必须留档，否则审计断链、reverted_by 打不上、之后的全量回滚会把它当未回滚再撤一次）。
// **该兜底只对既有 6 个非必需实体与「A 类无行快照的回滚」成立**：A 类只要有任何一侧行快照，
// 归属就必须由真实行解析出来，传进来的 projectId 一律不参与（D42-01）；两侧都无快照时也仅限
// `action === 'rollback'`，其余动作一律拒绝（D02-43）。
export function recordChange({ entity, action, before = null, after = null, entityId = '', meta = null, revertOf = '', projectId = '' }) {
  const known = !!ENTITY_META[entity];
  if (!known) {
    // A 类必须 fail-closed：登记漏了就等于"写了但查不到"，而审计的全部价值就是区分
    // "改了"与"没改"。B 类（既有 6 实体之外的显式白名单）才允许 warn + 计数。
    if (AUDIT_OPTIONAL.has(entity)) {
      auditWarnCounts.set(entity, (auditWarnCounts.get(entity) || 0) + 1);
      console.warn('[audit] 实体未登记，本次变更未留痕（B 类非必需）：' + entity);
      return null;
    }
    throw auditError('AUDIT_ENTITY_META_MISSING',
      `recordChange: 实体 ${entity} 未在 ENTITY_META 登记，拒绝静默丢弃审计`,
      { entity, action });
  }
  const isRequired = AUDIT_REQUIRED.has(entity);
  const b = before || null;
  const a = after || null;
  // 快照缺失在 A 类里是审计失败（§6.6 条件 4）：create 必须有 after、update/delete 必须有 before。
  // 'rollback' 是例外 —— 它的 before/after 由回滚动作自己给出，允许任一侧为 null。
  if (isRequired && (action === 'create' || action === 'update' || action === 'delete')) {
    if (action === 'create' && !a) {
      throw auditError('AUDIT_SNAPSHOT_UNREADABLE', `${entity} create 缺少 after 快照`, { entity, action });
    }
    if (action !== 'create' && !b) {
      throw auditError('AUDIT_SNAPSHOT_UNREADABLE', `${entity} ${action} 缺少 before 快照`, { entity, action });
    }
  }
  // 归属解析（D42-01）：A 类只认**行快照**；调用方 projectId 仅用于「两侧都没有快照」的回滚场景。
  // 既有 6 个非必需实体保持历史口径 `projectIdOf(a || b) || 显式 projectId`，一字不变。
  const pid = isRequired
    ? requiredProjectIdOf(entity, action, b, a, String(projectId || ''))
    : (projectIdOf(entity, a || b) || String(projectId || ''));
  // 归属解析不出来：选片必须抛（否则审计静默丢失），其余 B 类保持历史行为（return null）。
  // A 类走不到这里 —— requiredProjectIdOf 已经抛过。
  if (!pid) {
    if (entity === 'render_selection') {
      throw auditError('SELECTION_PROJECT_UNRESOLVED',
        `${entity} 无法解析所属项目，拒绝写入无归属的审计日志`,
        { entity, action },
      );
    }
    return null;
  }
  if (action === 'update' && b && a && !contentChanged(entity, b, a)) return null;
  const id = uid();
  getDb()
    .prepare('INSERT INTO change_logs (id,project_id,batch_id,ts,source,entity,entity_id,action,before,after,revert_of,reverted_by,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, pid, currentBatchId(), now(), currentSource(), entity, entityId || entityIdOf(entity, a || b) || '', action,
      b ? JSON.stringify(b) : null, a ? JSON.stringify(a) : null, revertOf, '', meta ? JSON.stringify(meta) : '{}');
  return id;
}

/** B 类未登记实体的告警计数（只用于观测；**不**作为审计完成判据，见 §6.6 纪律 3） */
export function auditWarnCount(entity) {
  return auditWarnCounts.get(entity) || 0;
}

const toLog = (r) => ({
  id: r.id,
  project_id: r.project_id,
  batch_id: r.batch_id,
  ts: r.ts,
  source: r.source,
  entity: r.entity,
  entity_id: r.entity_id,
  action: r.action,
  before: safeJsonParse(r.before, null),
  after: safeJsonParse(r.after, null),
  revert_of: r.revert_of,
  reverted_by: r.reverted_by,
  meta: safeJsonParse(r.meta, {}),
});

// listChanges 与 countChanges 必须用同一组筛选条件构造 WHERE，否则两者口径会漂移
// （分页接口的 total 与 items 不一致，按 total 翻页会翻出空页）。
function changeWhere(projectId, { entity, action, source } = {}) {
  let sql = 'WHERE project_id = ?';
  const args = [projectId];
  if (entity) { sql += ' AND entity = ?'; args.push(String(entity)); }
  if (action) { sql += ' AND action = ?'; args.push(String(action)); }
  if (source) { sql += ' AND source = ?'; args.push(String(source)); }
  return { sql, args };
}

export function listChanges(projectId, { entity, action, source, limit = 100, offset = 0 } = {}) {
  const w = changeWhere(projectId, { entity, action, source });
  const args = [...w.args];
  args.push(Math.min(Math.max(Number(limit) || 100, 1), 500), Math.max(Number(offset) || 0, 0));
  // 排序必须两库一致（D52-01）：`rowid` 是 SQLite 方言，PG 会报 42703。
  // 用 (ts DESC, id DESC) —— id 是 uuid，**不表示真实插入顺序**，只提供一个稳定、确定的次序；
  // 同一毫秒内的多条日志因此可重复、可对齐（rollbackLogs 用完全相同的排序）。
  return getDb().prepare('SELECT * FROM change_logs ' + w.sql + ' ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?')
    .all(...args).map(toLog);
}

// total 与 listChanges 同口径（同一组 entity/action/source 筛选）。
export function countChanges(projectId, filters = {}) {
  const w = changeWhere(projectId, filters);
  return getDb().prepare('SELECT COUNT(*) AS c FROM change_logs ' + w.sql).get(...w.args).c;
}

export function getChange(id) {
  const r = getDb().prepare('SELECT * FROM change_logs WHERE id = ?').get(id);
  return r ? toLog(r) : null;
}

// 漂移检测：只看**内容字段**。流水线刷 status / video_path / updated_at 等产物字段不算漂移——
// 否则「harness 写完分镜 → 应用顺手渲染了一轮」就会把内容回滚永久锁死。
// 存在性变化（行被删/被建）与任一内容字段不同 → 视为漂移。
// cur 由调用方给出：预检阶段传的是「推演到这一步时的状态」，而不是库里的真实状态（见 rollbackLogs）。
function driftOf(log, cur) {
  if (!cur && !log.after) return null;                 // 该步是删除，行仍未存在 = 一致
  if (!cur || !log.after) return { current: cur, expected: log.after };
  if (contentChanged(log.entity, log.after, cur)) return { current: cur, expected: log.after };
  return null;
}

// 复原整行，但保留「当前行的产物字段」：撤销一次文本改动不应该把已渲染的 video_path/status 抹掉。
// 行已不存在（撤销删除）时没有可保留的产物，直接整行复原。
function buildRestoreRow(log, current) {
  const row = { ...log.before };
  if (current) {
    const vol = VOLATILE[log.entity] || new Set();
    for (const k of vol) if (k in current) row[k] = current[k];
  }
  return row;
}

// 生成产物字段（图片/视频/语音路径）——撤销「新建」会把这些行删掉，提醒调用方产物文件仍在磁盘上
const ARTIFACT_KEYS = ['image_path', 'audio_path', 'video_path', 'voice_ref'];

// 执行一条日志的逆操作。通用规则：把状态还原成 before ——
// before 为空说明那一步是「新建」，逆操作就是删行；否则用 before 快照整行覆盖。
// action='rollback' 的日志同样适用（其 before 是回滚前状态），因此回滚可再回滚 = 重做。
function applyInverse(log) {
  const entity = log.entity;
  const meta = ENTITY_META[entity];
  if (!meta) throw Object.assign(new Error('未知实体：' + entity), { code: 'BAD_ENTITY' });
  const table = meta.table;
  const pk = meta.pk;

  // 复合主键一律拒绝回滚（D-30-15 v3 / D02-40 §6.3 缺口 4）：
  //   `ON CONFLICT (pk)` 在复合表上要写三列，`DELETE WHERE pk=?` 会删掉整组。
  //   两条路都不是"复原一行"，所以这里**不装作成功**，直接拒绝。
  if (Array.isArray(pk)) {
    throw Object.assign(
      new Error(`实体 ${entity} 是多列主键 (${pk.join(', ')})，不支持回滚（会整组删除或写错行）`),
      { code: 'ROLLBACK_UNSUPPORTED_ENTITY', entity, pk },
    );
  }

  if (!log.before) {
    if (entity === 'project') {
      throw Object.assign(new Error('禁止通过回滚删除项目；请在界面手动删除。'), { code: 'NO_PROJECT_DELETE' });
    }
    const cur = rawGet(entity, log.entity_id);
    const artifacts = cur ? ARTIFACT_KEYS.filter((k) => cur[k]) : [];
    let chapterShotsDeleted = 0;
    // 与 Chapters.remove 同语义：删章节时级联删该章分镜，避免回滚后留下孤立分镜。
    // 但级联掉的每一行都要各自留一条 delete 日志：① 日志页/审计能看到这些分镜是被这次回滚删的；
    // ② 「回滚这次回滚」（重做）能把分镜一起恢复——原先只是裸 DELETE，重做只恢复章节，
    //    分镜永久丢失（它们各自的 create 日志还挂在原批次上，却指向再也回不来的行）。
    if (entity === 'chapter') {
      // 分镜按「章节标题」归属，而标题是可以改的（Chapters.update，以及章节 PATCH 把该章分镜的
      // chapter 一起改名）——必须用**当前行**里的标题去找：用日志快照 log.after.title 是旧名，
      // 改名之后回滚「章节创建」会一条分镜都匹配不到，于是章节没了、分镜留在库里成了孤儿
      //（界面上按章节视图再也看不到，也删不掉）。第 9 轮实测：改名后强行回滚创建日志，
      // 分镜仍在（chapter=「第1章·改名后」）且没有级联 delete 日志，重做也找不回章节。
      const title = cur ? cur.title : (log.after && log.after.title) || '';
      const pid = log.project_id || (log.after && log.after.project_id) || '';
      if (title && pid) {
        const shots = getDb().prepare('SELECT * FROM shots WHERE project_id = ? AND chapter = ?').all(pid, title);
        for (const r of shots) {
          recordChange({
            entity: 'shot', action: 'delete', before: r, entityId: r.id,
            meta: { cascade: 'chapter-rollback', chapter: title, rollback_of: log.id },
          });
        }
        chapterShotsDeleted = getDb().prepare('DELETE FROM shots WHERE project_id = ? AND chapter = ?').run(pid, title).changes;
      }
    }
    getDb().prepare('DELETE FROM ' + table + ' WHERE ' + pk + ' = ?').run(log.entity_id);
    return { inverse: 'deleted', chapter_shots_deleted: chapterShotsDeleted, artifacts };
  }

  const prev = rawGet(entity, log.entity_id);
  const row = buildRestoreRow(log, prev);
  const cols = Object.keys(row);
  const db = getDb();
  const placeholders = cols.map(() => '?').join(',');
  // PostgreSQL 没有 INSERT OR REPLACE：用 ON CONFLICT(<主键>) 等价替换。
  // 主键列名来自 ENTITY_META（render_selections 是 unit_id，不是 id）。
  // SQLite 的 INSERT OR REPLACE 依赖"该表主键就是 pk 列"——render_selections 满足。
  const updates = cols.filter((c) => c !== pk).map((c) => c + ' = EXCLUDED.' + c).join(', ');
  const sql = db.dialect === 'postgres'
    ? 'INSERT INTO ' + table + ' (' + cols.join(',') + ') VALUES (' + placeholders + ') ON CONFLICT (' + pk + ') DO ' + (updates ? 'UPDATE SET ' + updates : 'NOTHING')
    : 'INSERT OR REPLACE INTO ' + table + ' (' + cols.join(',') + ') VALUES (' + placeholders + ')';
  db.prepare(sql).run(...cols.map((c) => row[c]));
  return { inverse: 'restored' };
}

/**
 * 回滚。目标三选一：
 *   logId     —— 回滚单条
 *   batchId   —— 回滚整整一批（同一次 API / 工具调用）
 *   sinceTs   —— 回滚该时刻（含）之后的所有内容变更（不含 action='rollback' 的日志，避免把旧回滚反转成重做）
 * force=true 时跳过漂移保护（强行覆盖新改动）。
 * 返回 { applied, skipped, conflicts, blocked }；blocked=true 表示有漂移且未 force，未做任何改动。
 * 逆操作整批跑在一个事务里：中途失败 → 全部回滚，抛出错误（带 attempted / failedLogId），不留半吊子状态。
 */
/** 结构化项目禁止回滚（D02-40 H-13 / D52-DEC-02）。错误码固定，HTTP 层映射 409。 */
export const STRUCTURED_ROLLBACK_FORBIDDEN = 'STRUCTURED_ROLLBACK_FORBIDDEN';

export function rollbackLogs({ projectId, logId, batchId, sinceTs, force = false } = {}) {
  if (!projectId) throw Object.assign(new Error('缺少 projectId'), { code: 'BAD_TARGET' });
  // 保护必须在**任何读写之前**：结构化项目的权威在 story_shots，回滚是整行快照复原，
  // 会把段归属指针一起打回旧值（实测：镜与段脱钩、段成孤儿）。
  // force 不是豁免：它只跳过漂移预检，不跳过「这条路本身不允许」的判定。
  if (isStructuredSpec(projectId)) {
    throw Object.assign(
      new Error('结构化项目禁止回滚：Stage 3 的权威是 story_shots，回滚会破坏投影一致性（含 force=true）'),
      { code: STRUCTURED_ROLLBACK_FORBIDDEN, projectId },
    );
  }
  let sql = 'SELECT * FROM change_logs WHERE project_id = ?';
  const args = [projectId];
  if (logId) { sql += ' AND id = ?'; args.push(String(logId)); }
  else if (batchId) { sql += ' AND batch_id = ?'; args.push(String(batchId)); }
  else if (sinceTs != null && Number.isFinite(Number(sinceTs))) {
    // 「回滚到某时刻之前」= 撤销该时刻之后的内容变更。必须排除 action='rollback' 的日志：
    // 它们记录的是「之前某人做过一次回滚」，把它们也反转等于把那次回滚撤销掉（= 重做），
    // 与「撤销 T 之后的所有改动」的直觉相反。要重做请显式回滚那条 rollback 日志。
    sql += " AND ts >= ? AND action <> 'rollback'";
    args.push(Number(sinceTs));
  }
  else throw Object.assign(new Error('缺少回滚目标（log_id / batch_id / since_ts）'), { code: 'BAD_TARGET' });
  sql += ' ORDER BY ts DESC, id DESC';

  const logs = getDb().prepare(sql).all(...args).map(toLog);
  // 显式给了 log_id / batch_id 却一条都查不到 = 目标不存在（不属于该项目、已被清空、或传错），
  // 绝不能当作「回滚成功、只是什么都没做」返回 200：调用方会以为回滚已经生效。
  // since_ts 例外——「那个时刻之后没有内容变更」本来就是合法的空结果。
  if ((logId || batchId) && !logs.length) {
    throw Object.assign(new Error(logId
      ? '日志不存在或不属于该项目：' + logId
      : '批次不存在或不属于该项目：' + batchId), { code: 'BAD_TARGET' });
  }
  const applied = [];
  const skipped = [];
  const conflicts = [];
  const pending = [];

  // 预检：按统一执行顺序（ts DESC, id DESC；与 listChanges 同排序）在内存里推演每一步的状态，再判漂移。
  // 直接拿库里的真实状态判会误报：窗口里同时含 create 与之后的 delete 时（since_ts 全量回滚很常见），
  // 后发生的 delete 会让先发生的 create 看起来「漂移」，其实按逆序逐条撤销正好对得上。
  const virtual = new Map();
  const vkey = (l) => l.entity + '|' + l.entity_id;
  const stateOf = (l) => (virtual.has(vkey(l)) ? virtual.get(vkey(l)) : rawGet(l.entity, l.entity_id));

  for (const log of logs) {
    if (log.reverted_by) { skipped.push({ log_id: log.id, reason: '已被回滚' }); continue; }
    if (log.entity === 'project' && !log.before) { skipped.push({ log_id: log.id, reason: '项目创建不可回滚（禁止删项目）' }); continue; }
    const cur = stateOf(log);
    const d = driftOf(log, cur);
    if (d) conflicts.push({ log_id: log.id, entity: log.entity, entity_id: log.entity_id, action: log.action, current: d.current, expected: d.expected });
    // 推演「这一步撤销之后」的状态，供更早的日志判漂移；与 applyInverse 同口径
    // （before 为空 = 撤销新建 → 删行；否则整行覆盖，并保留当前行的产物字段）
    virtual.set(vkey(log), log.before ? buildRestoreRow(log, cur) : null);
    pending.push(log);
  }

  // 多列主键实体一律拒绝（在任何写入之前判据，避免"改了一半才发现撤不了"）。
  // 这是拒绝回滚，不是审计失败 —— 错误码固定 ROLLBACK_UNSUPPORTED_ENTITY。
  const unsupported = pending.find((l) => Array.isArray(ENTITY_META[l.entity]?.pk));
  if (unsupported) {
    throw Object.assign(
      new Error(`实体 ${unsupported.entity} 是多列主键，不支持回滚；本次请求整体拒绝，未做任何改动`),
      { code: 'ROLLBACK_UNSUPPORTED_ENTITY', entity: unsupported.entity, logId: unsupported.id },
    );
  }

  // 先整批预检再动手：避免「改了一半才发现后面冲突」的半吊子状态
  if (conflicts.length && !force) {
    return { applied, skipped, conflicts, blocked: true };
  }

  return withWriteContext('rollback', () => {
    // 整批逆操作放进一个事务：任一条失败 → 全部撤销，绝不留下「改了一半、reverted_by 只打了一半」
    // 的状态。失败时抛出（带失败日志 id）；applied 清空，因为那几条改动已随事务一起回滚。
    let current = null;
    try {
      return tx(() => {
        for (const log of pending) {
          current = log;
          const beforeState = rawGet(log.entity, log.entity_id);
          const info = applyInverse(log);
          const afterState = rawGet(log.entity, log.entity_id);
          const rollbackId = recordChange({
            entity: log.entity,
            action: 'rollback',
            before: beforeState,
            after: afterState,
            entityId: log.entity_id,
            revertOf: log.id,
            projectId: log.project_id,
            meta: { inverse: info.inverse, ...(info.chapter_shots_deleted ? { chapter_shots_deleted: info.chapter_shots_deleted } : {}) },
          });
          getDb().prepare('UPDATE change_logs SET reverted_by = ? WHERE id = ?').run(rollbackId || '', log.id);
          // 被回滚的这条本身是「回滚日志」= 本次是**重做**：必须把被它回滚的那条原始日志的
          // reverted_by 清掉。否则那条原始日志一直带着「已被回滚」标记，之后再回滚（单条 /
          // 全量 since_ts）会被第 265 行当「已被回滚」跳过 —— 重做过的改动再也撤不掉，
          // 状态与用户预期正好相反。
          if (log.revert_of) getDb().prepare('UPDATE change_logs SET reverted_by = ? WHERE id = ?').run('', log.revert_of);
          applied.push({ log_id: log.id, rollback_log_id: rollbackId, entity: log.entity, entity_id: log.entity_id, inverse: info.inverse, chapter_shots_deleted: info.chapter_shots_deleted || 0, source: log.source, original_action: log.action, ...(info.artifacts && info.artifacts.length ? { warning: '该行含已生成的产物字段（' + info.artifacts.join(', ') + '），磁盘文件未被删除', artifacts: info.artifacts } : {}) });
        }
        return { applied, skipped, conflicts, blocked: false };
      });
    } catch (e) {
      const attempted = applied.length;
      applied.length = 0;
      throw Object.assign(e, { applied: [], attempted, rolledBack: true, failedLogId: current ? current.id : '' });
    }
  });
}
