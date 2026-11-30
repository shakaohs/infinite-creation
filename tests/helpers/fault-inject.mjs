// D02-56-R2-B1 · 审计写入失败注入（SQLite / PostgreSQL 共用）
//
// 用途只有一个：证明「业务 DELETE 已经成功 → A2 审计 INSERT 失败 → 整个事务回滚」。
//
// 为什么不能用「在 DELETE 之前抛错」来冒充：那只能证明"语句还没执行就出错了"，
// 完全不能证明审计写入失败会让已完成的删除回滚。D02-56-R2 原 R2-01 的第二段就是这种
// 前置阻断（拦截 `DELETE FROM story_shots`），本轮按 B1-01 要求替换。
//
// 做法：
//   · 包住 `db.prepare`；
//   · `DELETE FROM story_shots WHERE id = ?` 正常执行，并记录 `changes`（证明删除真的生效）；
//   · `INSERT INTO change_logs (...)` 只有在参数里 `entity`/`action` 与本轮目标一致时才抛，
//     其它审计写入（例如投影/资产）不受影响 —— 列的索引从 SQL 的列清单里解析，不硬编码。
//
// 限定：只允许测试使用。生产代码不引用本文件。
const DELETE_RE = /^DELETE\s+FROM\s+story_shots\s+WHERE\s+id\s*=\s*\?$/i;
const LOG_INSERT_RE = /^INSERT\s+INTO\s+change_logs\s*\(([^)]*)\)/i;

function wrapStmt(stmt, run) {
  return {
    get: (...a) => stmt.get(...a),
    all: (...a) => stmt.all(...a),
    run,
  };
}

/**
 * @param {object} db        getDb() 返回的驱动（prepare 返回 {get,all,run} 的对象）
 * @param {object} [opts]
 * @param {string} [opts.entity='story_shot']   只拦这个实体的审计写入
 * @param {string} [opts.action='delete']       只拦这个动作
 * @param {string} [opts.entityId]              给了就再按 entity_id 精确匹配（只拦本次这一条）
 * @returns {{state: object, restore: () => void}}
 */
export function installAuditInsertFault(db, { entity = 'story_shot', action = 'delete', entityId } = {}) {
  const orig = db.prepare.bind(db);
  const state = {
    injected: false,
    auditInsertCalls: 0,
    otherAuditInserts: 0,
    deleteCalls: 0,
    deleteApplied: null,      // DELETE 语句实际影响的行数（1 = 删除真的生效了）
    injectedEntity: null,
    injectedEntityId: null,
    injectedAction: null,
  };

  db.prepare = (sql) => {
    const text = String(sql);
    const stmt = orig(sql);
    const ins = text.trim().match(LOG_INSERT_RE);
    if (ins) {
      const cols = ins[1].split(',').map((s) => s.trim());
      const ei = cols.indexOf('entity');
      const ai = cols.indexOf('action');
      const idi = cols.indexOf('entity_id');
      return wrapStmt(stmt, (...args) => {
        state.auditInsertCalls += 1;
        const ent = ei >= 0 ? String(args[ei] ?? '') : '';
        const act = ai >= 0 ? String(args[ai] ?? '') : '';
        const eid = idi >= 0 ? String(args[idi] ?? '') : '';
        const hit = ent === entity && act === action && (entityId === undefined || eid === String(entityId));
        if (hit) {
          state.injected = true;
          state.injectedEntity = ent;
          state.injectedAction = act;
          state.injectedEntityId = eid;
          throw Object.assign(new Error('injected audit insert failure'), { code: 'INJECTED_AUDIT_INSERT_FAILURE' });
        }
        state.otherAuditInserts += 1;
        return stmt.run(...args);
      });
    }
    if (DELETE_RE.test(text.trim())) {
      return wrapStmt(stmt, (...args) => {
        const r = stmt.run(...args);
        state.deleteCalls += 1;
        state.deleteApplied = Number(r?.changes ?? 0);
        return r;
      });
    }
    return stmt;
  };

  return { state, restore() { db.prepare = orig; } };
}
