// 结构化创作开关（项目上的 structured 标志列）
//
// 唯一读写点是 `lib/core/structured-spec.js`（模块注释写死）。项目 PATCH 不接受这个字段
// （`pickProjectFields` 只管内容字段），所以单独开一个入口：
//   POST { on: true }  → 项目进入结构化模式（之后的镜走 story_shots + 投影）
//   POST { on: false } → 回到旧链路（**只影响行为，不删任何 Stage 3 数据**）
import { NextResponse } from 'next/server';
import { Projects, setStructuredSpec, isStructuredSpec, withWriteContext } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function GET(_req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  // 字段名不在这里出现：`app/` 里禁止出现该字面量（默认值/字段名都只能由服务层掌管，P-3 静态护栏）
  return NextResponse.json({ structured: isStructuredSpec(id) });
}

export async function POST(req, { params }) {
  const { id } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  if (typeof body?.on !== 'boolean') {
    return NextResponse.json({ error: 'on 必须是布尔值（true=结构化，false=旧链路）' }, { status: 400 });
  }
  return withWriteContext('POST /api/projects/:id/structured-toggle', async () => {
    try {
      const r = setStructuredSpec(id, body.on);
      return NextResponse.json({ ...r, structured: isStructuredSpec(id) });
    } catch (e) {
      return NextResponse.json({ error: e?.message || '切换失败', code: e?.code || 'STRUCTURED_SPEC_FAILED' }, { status: 400 });
    }
  });
}
