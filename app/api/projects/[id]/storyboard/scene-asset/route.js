// 场次场景绑定（D02-58 §3.2「场景和场次管理」）
// 一场戏只有一个场景：这里改的是**本场次全部镜**，并落 `scene_states` 基线。
import { NextResponse } from 'next/server';
import { Projects, isStructuredSpec, withWriteContext, setSceneAsset } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function POST(req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (!isStructuredSpec(id)) {
    return NextResponse.json({ error: '旧链路项目不支持场次场景绑定', code: 'PROJECT_NOT_STRUCTURED' }, { status: 409 });
  }
  const body = await req.json().catch(() => ({}));
  const chapterId = String(body?.chapterId || '');
  if (!chapterId) return NextResponse.json({ error: '缺少 chapterId' }, { status: 400 });

  return withWriteContext('POST /api/projects/:id/storyboard/scene-asset', async () => {
    try {
      return NextResponse.json(setSceneAsset({
        projectId: id,
        chapterId,
        sceneUid: String(body?.sceneUid || ''),
        sceneKey: String(body?.sceneKey || ''),
        assetId: String(body?.assetId || ''),
      }));
    } catch (e) {
      return NextResponse.json({ error: e?.message || '绑定失败', code: e?.code || 'SCENE_ASSET_FAILED', detail: e?.detail }, { status: 400 });
    }
  });
}
