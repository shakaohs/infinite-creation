// D02-56-R2 · 项目持久化快照与比较（SQLite / PostgreSQL 共用）
//
// 为什么单独抽出来：本轮的验收要求是「拒绝操作前后**数据库里实际持久化的完整记录**无变化」，
// 而不是「API 返回的摘要没变」。两份测试（node:test 与 PG 脚本）如果各写一套快照逻辑，
// 迟早一处漏表、一处把 JSON 按字符串直接比（键顺序不同就假红）。所以只保留这一份实现。
//
// 三条口径：
//   ① 一切用**列全量**读取（`SELECT *`），不挑字段；
//   ② `before`/`after`/`meta` 这类 TEXT-JSON 列先 parse 再做**递归稳定序列化**（对象键排序、
//      数组顺序保留）—— 键顺序不是内容差异，数组顺序是；
//   ③ `change_logs` 用「一次读完 + 条数校验」证明覆盖完整，另外用分页接口再读一遍，
//      记录页数/条数，证明 API 路径也没有漏（不把「最近 500 条」当完整）。
import { createHash } from 'node:crypto';

/** 递归稳定序列化：对象键排序、数组保序、undefined/NaN 有确定表示 */
export function stableStringify(value) {
  const walk = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]);
      return out;
    }
    return String(v);
  };
  return JSON.stringify(walk(value));
}

/** TEXT 列若是 JSON 就 parse（parse 不了就原样返回，比较时再走稳定序列化） */
const parseJsonish = (raw) => {
  if (raw == null) return null;
  if (typeof raw !== 'string') return raw;
  const t = raw.trim();
  if (!t) return '';
  if (!/^[[{]/.test(t)) return raw;
  try { return JSON.parse(t); } catch { return raw; }
};

/** 表 → 主键列（用于逐行对齐与差异定位） */
const KEYS = {
  chapters: ['id'],
  story_shots: ['id'],
  shots: ['id'],
  shot_videos: ['id'],
  shot_assets: ['shot_id', 'role', 'asset_id'],
  shot_blockings: ['shot_id', 'character_id'],
  shot_actions: ['id'],
  shot_states: ['shot_id'],
  scene_states: ['id'],
  change_logs: ['id'],
};

const rowKey = (table, row) => KEYS[table].map((k) => String(row[k] ?? '')).join('\u0000');

const uniq = (xs) => [...new Set(xs.map(String))];

/**
 * 读取项目相关的**全部**持久化记录。
 *
 * `shotIds` 显式给出「子表按哪些 story_shot 取」：调用方应传入**操作前后 id 的并集**，
 * 否则「操作把某镜删了」这类场景会让 before 侧的孤立子行落在 scope 之外、比较假通过。
 */
export function snapshotProject(db, pid, { shotIds = null } = {}) {
  const out = { projectId: pid, tables: {}, logs: {}, takenAt: Date.now() };

  out.tables.chapters = db.prepare('SELECT * FROM chapters WHERE project_id = ? ORDER BY id').all(pid);
  out.tables.story_shots = db.prepare('SELECT * FROM story_shots WHERE project_id = ? ORDER BY id').all(pid);
  out.tables.shots = db.prepare('SELECT * FROM shots WHERE project_id = ? ORDER BY id').all(pid);
  out.tables.shot_videos = db.prepare('SELECT * FROM shot_videos WHERE project_id = ? ORDER BY id').all(pid);
  out.tables.scene_states = db.prepare('SELECT * FROM scene_states WHERE project_id = ? ORDER BY id').all(pid);

  const ids = shotIds || out.tables.story_shots.map((r) => String(r.id));
  const ph = ids.map(() => '?').join(',');
  const child = (sql) => (ids.length ? db.prepare(sql).all(...ids) : []);
  out.tables.shot_assets = child('SELECT * FROM shot_assets WHERE shot_id IN (' + ph + ') ORDER BY shot_id, role, asset_id')
    .sort((a, b) => (rowKey('shot_assets', a) < rowKey('shot_assets', b) ? -1 : 1));
  out.tables.shot_blockings = child('SELECT * FROM shot_blockings WHERE shot_id IN (' + ph + ') ORDER BY shot_id, character_id');
  out.tables.shot_actions = child('SELECT * FROM shot_actions WHERE shot_id IN (' + ph + ') ORDER BY id');
  out.tables.shot_states = child('SELECT * FROM shot_states WHERE shot_id IN (' + ph + ') ORDER BY shot_id');

  // ① 一次读完（不受 listChanges 的 500 上限影响）
  const rows = db.prepare('SELECT * FROM change_logs WHERE project_id = ? ORDER BY ts ASC, id ASC').all(pid);
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM change_logs WHERE project_id = ?').get(pid).n);
  out.logs = {
    rows,
    total,
    // 完整性：一次读到的条数必须等于表内条数（多/少都说明读取口径有问题）
    complete: rows.length === total,
    order_by: 'ts ASC, id ASC',
    // 同一 ts 可能有多条：id 只保证**稳定**，不保证业务因果序（报告 §七 专门说明）
    sameTsGroups: (() => {
      const m = new Map();
      for (const r of rows) m.set(Number(r.ts), (m.get(Number(r.ts)) || 0) + 1);
      return [...m.entries()].filter(([, n]) => n > 1).length;
    })(),
  };

  // ② 分页接口那一遍由调用方用 `pageAllLogs()` 做（这里只负责直读全量 + 条数校验）
  out.digest = createHash('sha256');
  for (const t of Object.keys(out.tables)) {
    out.digest.update(t + '\u0001' + stableStringify(out.tables[t].map((r) => normalizeRow(t, r))) + '\u0002');
  }
  out.digest.update('change_logs\u0001' + stableStringify(rows.map((r) => normalizeRow('change_logs', r))));
  out.digest = out.digest.digest('hex').slice(0, 32);
  return out;
}

/** 分页读全量日志（用 listChanges 这个公开读接口），返回覆盖信息 */
export function pageAllLogs(listChanges, pid, pageSize = 200) {
  const seen = new Set();
  const rows = [];
  let pages = 0;
  for (;;) {
    const page = listChanges(pid, { limit: pageSize, offset: pages * pageSize });
    pages += 1;
    for (const r of page) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    if (page.length < pageSize) break;
    if (pages > 500) throw new Error('分页读取超过 500 页，疑似死循环');
  }
  return { pages, rows: rows.length, ids: [...seen] };
}

/** 行 → 可比较形态：JSON 列 parse + 稳定序列化（对象键顺序无关，数组顺序有关） */
export function normalizeRow(table, row) {
  const r = { ...row };
  if (table === 'change_logs') {
    for (const k of ['before', 'after', 'meta']) r[k] = parseJsonish(r[k]);
  }
  for (const k of ['state_in', 'state_out', 'meta', 'init_state', 'trigger_json', 'path_json', 'force_json',
    'speed_json', 'position_track', 'coord_system', 'fixtures', 'entries', 'axis_lock', 'power_geometry']) {
    if (k in r) r[k] = parseJsonish(r[k]);
  }
  return JSON.parse(stableStringify(r));
}

/**
 * 逐表比较两个快照。
 * @returns {{equal: boolean, tables: Record<string,{added:string[],removed:string[],changed:string[],fields:Record<string,string[]>}>, logs: any}}
 */
export function diffSnapshots(a, b) {
  const tables = {};
  let equal = true;
  for (const t of Object.keys(KEYS)) {
    if (t === 'change_logs') continue;
    const A = a.tables[t] || [];
    const B = b.tables[t] || [];
    const mapA = new Map(A.map((r) => [rowKey(t, r), normalizeRow(t, r)]));
    const mapB = new Map(B.map((r) => [rowKey(t, r), normalizeRow(t, r)]));
    const added = [...mapB.keys()].filter((k) => !mapA.has(k)).sort();
    const removed = [...mapA.keys()].filter((k) => !mapB.has(k)).sort();
    const changed = [];
    const fields = {};
    for (const k of [...mapA.keys()].filter((x) => mapB.has(x))) {
      const sa = stableStringify(mapA.get(k));
      const sb = stableStringify(mapB.get(k));
      if (sa === sb) continue;
      changed.push(k);
      const fa = mapA.get(k); const fb = mapB.get(k);
      const diffKeys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])]
        .filter((f) => stableStringify(fa[f]) !== stableStringify(fb[f]));
      fields[k] = diffKeys;
    }
    if (added.length || removed.length || changed.length) equal = false;
    tables[t] = { added, removed, changed, fields };
  }

  const A = new Map((a.logs.rows || []).map((r) => [String(r.id), normalizeRow('change_logs', r)]));
  const B = new Map((b.logs.rows || []).map((r) => [String(r.id), normalizeRow('change_logs', r)]));
  const logAdded = [...B.keys()].filter((k) => !A.has(k)).sort();
  const logRemoved = [...A.keys()].filter((k) => !B.has(k)).sort();
  const logChanged = [...A.keys()].filter((k) => B.has(k) && stableStringify(A.get(k)) !== stableStringify(B.get(k))).sort();
  if (logAdded.length || logRemoved.length || logChanged.length) equal = false;
  tables.change_logs = { added: logAdded, removed: logRemoved, changed: logChanged, fields: {} };

  return {
    equal,
    tables,
    logs: {
      before: { total: a.logs.total, read: (a.logs.rows || []).length, complete: a.logs.complete },
      after: { total: b.logs.total, read: (b.logs.rows || []).length, complete: b.logs.complete },
      added: logAdded.length, removed: logRemoved.length, changed: logChanged.length,
    },
  };
}
