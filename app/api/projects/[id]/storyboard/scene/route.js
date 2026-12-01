// 场次改名（D02-58 §3.2「场景和场次管理」）
// 场次的稳定身份是 `scene_uid`；`scene_key`（S01/S02…）是给人看的名字，可以改。
// 逐镜走 A2 update 审计，不批量裸 SQL —— 否则改名这件事在审计里查不到。
import { NextResponse } from 'next/server';
import { Projects, isStructuredSpec, withWriteContext, renameScene } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function POST(req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (!isStructuredSpec(id)) {
    return NextResponse.json({ error: '旧链路项目不支持场次改名', code: 'PROJECT_NOT_STRUCTURED' }, { status: 409 });
  }
  const body = await req.json().catch(() => ({}));
  const chapterId = String(body?.chapterId || '');
  const sceneUid = String(body?.sceneUid || '');
  const sceneKey = String(body?.sceneKey || '');
  if (!chapterId) return NextResponse.json({ error: '缺少 chapterId' }, { status: 400 });

  return withWriteContext('POST /api/projects/:id/storyboard/scene', async () => {
    try {
      return NextResponse.json(renameScene({ projectId: id, chapterId, sceneUid, sceneKey }));
    } catch (e) {
      return NextResponse.json({ error: e?.message || '改名失败', code: e?.code || 'SCENE_RENAME_FAILED' }, { status: 400 });
    }
  });
}
