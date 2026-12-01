// 章内重排（D02-58 §3.2「分镜排序」）
// 只重排本章：本章的目标序按"原来占着的全局位置"回填，其他章节相对位置不动。
import { NextResponse } from 'next/server';
import { Projects, isStructuredSpec, withWriteContext, reorderChapterShots, chapterOfShot } from '@/lib/core/index.js';
import { activeJobOfChapter } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

export async function POST(req, { params }) {
  const { id } = await params;
  const project = Projects.get(id);
  if (!project) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (!isStructuredSpec(id)) {
    return NextResponse.json({
      error: '这是旧链路项目（未开启结构化创作）不支持工作台排序：请先在项目设置里切换为结构化项目',
      code: 'PROJECT_NOT_STRUCTURED',
    }, { status: 409 });
  }
  const body = await req.json().catch(() => ({}));
  const chapterId = String(body?.chapterId || '');
  const orderedIds = Array.isArray(body?.orderedIds) ? body.orderedIds : null;
  if (!chapterId || !orderedIds) return NextResponse.json({ error: '缺少 chapterId 或 orderedIds' }, { status: 400 });

  const first = orderedIds.length ? chapterOfShot(String(orderedIds[0])) : null;
  if (first?.title && activeJobOfChapter(id, first.title)) {
    return NextResponse.json({ error: '本章正在运行任务，运行中不可重排分镜', code: 'CHAPTER_HAS_ACTIVE_JOB' }, { status: 409 });
  }

  return withWriteContext('POST /api/projects/:id/storyboard/reorder', async () => {
    try {
      return NextResponse.json(reorderChapterShots({ projectId: id, chapterId, orderedIds }));
    } catch (e) {
      return NextResponse.json({ error: e?.message || '排序失败', code: e?.code || 'REORDER_FAILED', detail: e?.detail }, { status: 400 });
    }
  });
}
