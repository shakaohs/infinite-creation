// 生成段「当前归属」只读分类（D02-57 R2-F2 口径的第一批落地）
//
// 本轮只做**只读**分类，不改任何数据、不做回填、不改删除路径：
//   · 六状态词汇沿用 D02-57：KNOWN_OWNED / BACKFILLABLE / OWNERLESS_UNRESOLVED /
//     MULTI_CHAPTER_CONFLICT / OWNER_MISMATCH / LEGACY
//   · 但 `shots.chapter_id`（A-09）**尚未施工**，所以本分类器只按「存活镜归属」判定，
//     `stored_chapter` 恒为 ''；KNOWN_OWNED / OWNER_MISMATCH 在有该列之前不会出现
//     （不是漏判，是结构性不可达）。列落地后只需把 stored_chapter 与两个分支补上。
//
// 三个集合（D02-57 §5.1）：
//   S_own(C)        = BACKFILLABLE 且 owner_chapter_one = C
//   S_guard(C)      = S_own(C)（同一个函数，不另算）
//   S_unresolved(P) = OWNERLESS_UNRESOLVED ∪ MULTI_CHAPTER_CONFLICT ∪ OWNER_MISMATCH
//
// 为什么先做只读：删除/清空的安全改造要动 `chapterSegmentIds` / `removeChapterRows` /
// 投影 0 镜清理三处，且与 A-09 的列强相关；在列未落地前改删除语义会制造两套口径。
// 先把「看得见」做出来，再改破坏性路径。
import { getDb } from '../db.js';

/** 分类 SQL 的字段契约（与 D02-57 §4.3 对齐；stored_chapter 暂以 '' 占位） */
const CLASSIFY_SQL = `
WITH owners AS (
  SELECT ss.segment_id AS segment_id,
         COUNT(*) AS shot_n,
         COUNT(DISTINCT ss.chapter_id) AS chap_n,
         MIN(ss.chapter_id) AS chap_one
  FROM story_shots ss
  WHERE ss.project_id = ? AND ss.segment_id IS NOT NULL AND ss.segment_id <> ''
  GROUP BY ss.segment_id
), cand AS (
  SELECT sv.shot_id AS segment_id, COUNT(*) AS cand_n
  FROM shot_videos sv WHERE sv.project_id = ? GROUP BY sv.shot_id
)
SELECT s.id AS segment_id,
       s.chapter AS title_snapshot,
       '' AS stored_chapter,
       CASE WHEN COALESCE(o.chap_n,0) = 1 THEN o.chap_one ELSE '' END AS owner_chapter_one,
       COALESCE(o.chap_n,0) AS owner_chapters,
       COALESCE(o.shot_n,0) AS live_owners,
       COALESCE(c.cand_n,0) AS candidates,
       CASE WHEN COALESCE(c.cand_n,0) > 0 THEN 1 ELSE 0 END AS has_candidates,
       CASE
         WHEN COALESCE(o.chap_n,0) > 1 THEN 'MULTI_CHAPTER_CONFLICT'
         WHEN COALESCE(o.chap_n,0) = 1 THEN 'BACKFILLABLE'
         ELSE 'OWNERLESS_UNRESOLVED'
       END AS state
FROM shots s
LEFT JOIN owners o ON o.segment_id = s.id
LEFT JOIN cand c ON c.segment_id = s.id
WHERE s.project_id = ?
ORDER BY state ASC, candidates DESC, s.updated_at ASC
`;

/**
 * 全项目分类（不接收 chapterId、不做任何章节/标题过滤）。
 * @returns {Array<{segment_id,title_snapshot,stored_chapter,owner_chapter_one,owner_chapters,live_owners,candidates,has_candidates,state}>}
 */
export function classifyProjectUnits(projectId, db = getDb()) {
  return db.prepare(CLASSIFY_SQL).all(String(projectId), String(projectId), String(projectId));
}

/** 按状态汇总（只返回有数据的桶 + 固定三类未决计数） */
export function summarizeClassification(rows) {
  const counts = {
    KNOWN_OWNED: 0, BACKFILLABLE: 0, OWNERLESS_UNRESOLVED: 0,
    MULTI_CHAPTER_CONFLICT: 0, OWNER_MISMATCH: 0, LEGACY: 0,
  };
  let withCandidates = 0;
  let candidatesTotal = 0;
  for (const r of rows) {
    if (counts[r.state] === undefined) counts[r.state] = 0;
    counts[r.state] += 1;
    if (Number(r.has_candidates) === 1) withCandidates += 1;
    candidatesTotal += Number(r.candidates || 0);
  }
  return { counts, with_candidates: withCandidates, candidates_total: candidatesTotal };
}

/** S_own(C)：该章可证明拥有的段（本轮 = 存活镜唯一属于该章的段） */
export function ownSegmentIds(projectId, chapterId, db = getDb()) {
  const rows = db.prepare(
    `SELECT ss.segment_id AS id
       FROM story_shots ss
      WHERE ss.project_id = ? AND ss.segment_id IS NOT NULL AND ss.segment_id <> ''
      GROUP BY ss.segment_id
     HAVING SUM(CASE WHEN ss.chapter_id = ? THEN 0 ELSE 1 END) = 0
      ORDER BY ss.segment_id`,
  ).all(String(projectId), String(chapterId));
  return rows.map((r) => String(r.id));
}

/** S_unresolved(P)：三类未决/冲突段（只读清单用；不阻断、不自动处置） */
export function unresolvedOf(projectId, db = getDb()) {
  const all = classifyProjectUnits(projectId, db);
  const items = all.filter((r) => ['OWNERLESS_UNRESOLVED', 'MULTI_CHAPTER_CONFLICT', 'OWNER_MISMATCH'].includes(r.state));
  const counts = { ownerless: 0, multi_chapter: 0, mismatch: 0 };
  for (const it of items) {
    if (it.state === 'OWNERLESS_UNRESOLVED') counts.ownerless += 1;
    else if (it.state === 'MULTI_CHAPTER_CONFLICT') counts.multi_chapter += 1;
    else counts.mismatch += 1;
  }
  return {
    items,
    counts,
    with_candidates: items.filter((r) => Number(r.has_candidates) === 1).length,
    candidates_total: items.reduce((n, r) => n + Number(r.candidates || 0), 0),
    /** 口径说明，前端/日志可直接展示，避免把"暂不可达"误读成"没有问题" */
    note: 'stored_chapter 暂为空：shots.chapter_id（A-09）尚未施工，本轮只按存活镜判定；KNOWN_OWNED / OWNER_MISMATCH 在列落地前不可达',
  };
}
