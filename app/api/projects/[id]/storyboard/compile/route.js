// 双轨编译预览（D02-58 §3.4）：H3（≤15s/段）与 Seedance（≤30s/段）各自编译成什么。
// **只读**：不写 queue_items、不改段、不调模型。模型没配置就明确说没配置，不伪造成功。
import { NextResponse } from 'next/server';
import { Projects, buildCompilePlan, COMPILE_TRACKS } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function GET(req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  const url = new URL(req.url);
  const track = url.searchParams.get('track') === 'seedance' ? 'seedance' : 'h3';
  const chapterId = url.searchParams.get('chapterId') || '';
  const plan = buildCompilePlan({ projectId: id, track, chapterId });
  return NextResponse.json({ ...plan, tracks: Object.values(COMPILE_TRACKS).map((t) => ({ id: t.id, label: t.label, max: t.max })) });
}
