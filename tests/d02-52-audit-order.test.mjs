// D52-01：审计日志排序跨库一致（去掉 SQLite 专属 rowid）
//
// 判据：
//   ① `listChanges` 在两库都用 (ts DESC, id DESC)，同一毫秒的多条日志顺序**确定且可重复**；
//   ② `rollbackLogs` 用完全相同的排序（applied 顺序 = listChanges 顺序）；
//   ③ 代码里不再出现 `rowid`（防止又被写回来）；
//   ④ 明确：id 是 uuid，**不代表物理插入顺序**，只提供稳定次序。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d52-order-'));
process.env.IC_DATA_DIR = TMP;
delete process.env.IC_DB_SQLITE_PATH;

const { getDb, Projects, Chapters } = await import('../lib/core/db.js');
const { listChanges, rollbackLogs } = await import('../lib/core/changelog.js');

const db = getDb();
const ROOT = path.resolve(import.meta.dirname, '..');

const cmpIdDesc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

test('D52-01a listChanges：同一 ts 的多条日志按 id DESC 稳定排序', () => {
  const p = Projects.create({ name: 'D52-order' });
  const c = Chapters.create(p.id, { title: '第2章', novel: '原文' });
  Chapters.update(c.id, { novel: '改1' });
  Chapters.update(c.id, { novel: '改2' });

  const logs = listChanges(p.id, { entity: 'chapter', limit: 50 });
  assert.ok(logs.length >= 3);
  // 全部改写成同一个 ts：排序只能由第二排序键决定
  const ts = 1700000000000;
  for (const l of logs) db.prepare('UPDATE change_logs SET ts = ? WHERE id = ?').run(ts, l.id);

  const a = listChanges(p.id, { entity: 'chapter', limit: 50 }).map((l) => l.id);
  const b = listChanges(p.id, { entity: 'chapter', limit: 50 }).map((l) => l.id);
  assert.deepEqual(a, b, '重复调用必须返回同一顺序');
  assert.deepEqual(a, [...a].sort(cmpIdDesc), '同一 ts 下必须按 id DESC');
});

test('D52-01b rollbackLogs：与 listChanges 同一排序（applied 顺序一致，内容回到 v0）', () => {
  const p = Projects.create({ name: 'D52-order-rb' });
  const c = Chapters.create(p.id, { title: '第2章', novel: 'v0' });
  Chapters.update(c.id, { novel: 'v1' });
  Chapters.update(c.id, { novel: 'v2' });

  // 给两次 update 设置**递增**的 ts（v1 早、v2 晚）：这样"逆序撤销"的结果有唯一答案。
  const desc = listChanges(p.id, { entity: 'chapter', action: 'update', limit: 20 });
  assert.equal(desc.length, 2);
  const asc = [...desc].reverse();
  asc.forEach((l, i) => db.prepare('UPDATE change_logs SET ts = ? WHERE id = ?').run(1700000001000 + i, l.id));

  const expectOrder = listChanges(p.id, { entity: 'chapter', action: 'update', limit: 20 }).map((l) => l.id);
  const res = rollbackLogs({ projectId: p.id, sinceTs: 1700000001000, force: true });
  const appliedOrder = res.applied.map((x) => x.log_id).filter((id) => expectOrder.includes(id));
  assert.deepEqual(appliedOrder, expectOrder, '回滚顺序必须与日志读取顺序一致（ts DESC）');
  assert.equal(Chapters.get(c.id).novel, 'v0', '先撤 v2、再撤 v1 ⇒ 回到最早的 before');
});

test('D52-01d 同一 ts 时：回滚顺序仍与读取顺序一致（不断言内容）', () => {
  const p = Projects.create({ name: 'D52-order-samets' });
  const c = Chapters.create(p.id, { title: '第2章', novel: 'w0' });
  Chapters.update(c.id, { novel: 'w1' });
  Chapters.update(c.id, { novel: 'w2' });
  const updates = listChanges(p.id, { entity: 'chapter', action: 'update', limit: 20 });
  for (const l of updates) db.prepare('UPDATE change_logs SET ts = ? WHERE id = ?').run(1700000002000, l.id);

  const expectOrder = listChanges(p.id, { entity: 'chapter', action: 'update', limit: 20 }).map((l) => l.id);
  const res = rollbackLogs({ projectId: p.id, sinceTs: 1700000002000, force: true });
  const appliedOrder = res.applied.map((x) => x.log_id).filter((id) => expectOrder.includes(id));
  assert.deepEqual(appliedOrder, expectOrder, '两条读取路径必须同序');
  // **不断言**最终内容：id 是 uuid，不表示物理插入顺序；同 ts 下"撤销后的内容"本身没有唯一答案
  // （这正是不用 id 冒充插入序的原因）。稳定 ≠ 还原插入序，这是 D52-01 明确的口径边界。
  void c;
});

test('D52-01c 代码里不得再出现 rowid（防止回退到 SQLite 方言）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'changelog.js'), 'utf8');
  const hits = src.split('\n').filter((l) => l.includes('rowid') && !l.trim().startsWith('//'));
  assert.deepEqual(hits, [], '非注释行不得引用 rowid');
});
