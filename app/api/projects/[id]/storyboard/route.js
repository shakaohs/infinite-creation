// 导演分镜工作台 · 读模型（D02-58 §3.2）
//
// 一次返回：章节 / 场次 / 全部创作镜（story_shots）+ 资产绑定 + 站位 + 动作 + 段身份 + 候选数，
// 外加全项目段归属分类与未决清单。前端不再拼多个接口，也不再读 legacy `shots` 当创作数据。
import { NextResponse } from 'next/server';
import { Projects, getStoryboardView } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function GET(_req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  const view = getStoryboardView(id);
  return NextResponse.json(view);
}
