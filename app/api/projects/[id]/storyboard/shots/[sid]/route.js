// 导演分镜工作台 · 单镜写入（D02-58 §4：结构化镜头的新增 / 编辑 / 删除 / 投影接线）
//
// PATCH 一次请求 = 一个 txProject：内容 → 资产 → 站位 → 动作 → 重投影。
// DELETE 先过候选保护（段上还有候选且这一镜是最后一个存活镜 ⇒ 409），再删、重编号、重投影。
import { NextResponse } from 'next/server';
import {
  Projects, isStructuredSpec, withWriteContext, updateStructuredShot, deleteStructuredShot, chapterOfShot,
} from '@/lib/core/index.js';
import { activeJobOfChapter } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

function errOut(e) {
  const code = e?.code || 'HTTP_STORYBOARD_WRITE_FAILED';
  // 候选保护 / 运行中冲突按 409 回，前端能区分"重试无用、要先处置"
  const conflict = code === 'SEGMENT_HAS_RENDER_CANDIDATES' || code === 'CHAPTER_HAS_ACTIVE_JOB';
  return NextResponse.json({ error: e?.message || '写入失败', code, detail: e?.detail }, { status: conflict ? 409 : 400 });
}

async function loadScope(id, sid) {
  const project = Projects.get(id);
  if (!project) return { error: NextResponse.json({ error: '项目不存在' }, { status: 404 }) };
  if (!isStructuredSpec(id)) {
    return {
      error: NextResponse.json({
        error: '这是旧链路项目（未开启结构化创作）：导演分镜工作台只处理结构化镜头。请先在项目设置里切换为结构化项目。',
        code: 'PROJECT_NOT_STRUCTURED',
      }, { status: 409 }),
    };
  }
  return { project };
}

export async function PATCH(req, { params }) {
  const { id, sid } = await params;
  const scope = await loadScope(id, sid);
  if (scope.error) return scope.error;
  const body = await req.json().catch(() => ({}));
  const content = body?.content && typeof body.content === 'object' ? body.content : {};
  const assets = Array.isArray(body?.assets) ? body.assets : undefined;
  const blockings = Array.isArray(body?.blockings) ? body.blockings : undefined;
  const actions = Array.isArray(body?.actions) ? body.actions : undefined;
  if (!Object.keys(content).length && assets === undefined && blockings === undefined && actions === undefined) {
    return NextResponse.json({ error: '没有要写入的内容' }, { status: 400 });
  }

  return withWriteContext('PATCH /api/projects/:id/storyboard/shots/:sid', async () => {
    try {
      // 运行中的章节不允许改镜：任务持有这一镜对应的段，改完任务回写会把内容盖回旧值
      const owner = chapterOfShot(String(sid));
      if (owner?.title && activeJobOfChapter(id, owner.title)) {
        return NextResponse.json({
          error: '本章正在运行任务：运行中改分会与任务回写打架，请等任务结束或先停止',
          code: 'CHAPTER_HAS_ACTIVE_JOB',
        }, { status: 409 });
      }
      const out = updateStructuredShot({ projectId: id, shotId: String(sid), content, assets, blockings, actions });
      return NextResponse.json(out);
    } catch (e) {
      return errOut(e);
    }
  });
}

export async function DELETE(_req, { params }) {
  const { id, sid } = await params;
  const scope = await loadScope(id, sid);
  if (scope.error) return scope.error;
  return withWriteContext('DELETE /api/projects/:id/storyboard/shots/:sid', async () => {
    try {
      const out = deleteStructuredShot({ projectId: id, shotId: String(sid) });
      return NextResponse.json(out);
    } catch (e) {
      return errOut(e);
    }
  });
}
