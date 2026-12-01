// 只读：项目级「段归属」分类与未决清单（D02-57 §5.1 的 S_own / S_unresolved 第一批落地）
//
// 只读接口，不改任何数据：分类按「存活镜归属」实时计算，不落库、不回填。
// 未决清单 = OWNERLESS_UNRESOLVED ∪ MULTI_CHAPTER_CONFLICT ∪ OWNER_MISMATCH（G1/G2/G3）。
import { NextResponse } from 'next/server';
import { Projects } from '@/lib/core/index.js';
import { classifyProjectUnits, summarizeClassification, unresolvedOf } from '@/lib/core/render/unit-ownership.js';

export const dynamic = 'force-dynamic';

export async function GET(_req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });

  const rows = classifyProjectUnits(id);
  const summary = summarizeClassification(rows);
  const unresolved = unresolvedOf(id);

  return NextResponse.json({
    project_id: id,
    // 全项目分类（不按章节过滤）：G1/G2/G3 一定在 items 里
    summary,
    unresolved: { counts: unresolved.counts, with_candidates: unresolved.with_candidates, candidates_total: unresolved.candidates_total },
    items: unresolved.items,
    note: unresolved.note,
  });
}
