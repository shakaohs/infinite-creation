// SwotAtmk/infinite-creation · 开源地址 https://github.com/SwotAtmk/infinite-creation
import { NextResponse } from 'next/server';
import { legacyShotWrite, Chapters, Shots, withWriteContext, tx, txProject, pickChapterFields, isStructuredSpec, projectChapterUnits } from '@/lib/core/index.js';
import { activeJobOfChapter } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

export async function PATCH(req, { params }) {
  const { id, cid } = await params;
  const body = await req.json().catch(() => ({}));
  const before = Chapters.get(cid);
  // cid 来自 URL 且会被解码（vercel/next.js#64952）。不校验归属就能借别的 projectId 改他项目的
  // 章节标题/正文——与 chapters/[cid]/regenerate 的写法保持一致：先确认章节属于本项目。
  if (!before || before.project_id !== id) return NextResponse.json({ error: '章节不存在' }, { status: 404 });
  // 本章正在跑：改标题会让任务按旧标题回写分镜（找不到章节/写成孤儿行），正文改了本轮也读不到。
  // 其他章节不受影响。
  if (activeJobOfChapter(id, before.title)) {
    return NextResponse.json({ error: '本章正在运行任务，运行中不可编辑；请等任务结束或先停止本章' }, { status: 409 });
  }
  // 只接受内容字段（title/novel/script）：seq 是叙事顺序键、status/music_* 是流水线产物，
  // 由外部写入会被用来伪造状态或撞乱成片顺序，见 lib/core/shot-write.js 的说明。
  const { patch, errors } = pickChapterFields(body);
  if (errors.length) return NextResponse.json({ error: errors.join('；') }, { status: 400 });
  return withWriteContext('PATCH /api/projects/:id/chapters/:cid', async () => {
    try {
      // 改标题要连带迁移该章分镜的 chapter 字段（shots 按标题归属）：包一个事务，
      // 避免「标题改了、部分分镜还挂在旧标题下」这种半迁移状态。
      // H-08（D02-40 §4.5）：结构化项目的段由投影生成，改标题后必须**重投影**，
      // 否则 `shots.chapter` 仍停在旧标题，按章查段/合成整片都会漏掉它们。
      // legacy 项目保持原样（直接改 shots.chapter，不触发投影）。
      const structured = isStructuredSpec(id);
      const c = structured
        ? txProject(id, () => {
          const updated = Chapters.update(cid, patch);
          if (!updated) return null;
          if (patch.title !== undefined && before.title !== updated.title) {
            projectChapterUnits({ projectId: id, chapterId: cid, writer: 'projection' });
          }
          return updated;
        })
        : tx(() => {
          const updated = Chapters.update(cid, patch);
          if (!updated) return null;
          if (patch.title !== undefined && before.title !== updated.title) {
            for (const s of Shots.list(id)) if (s.chapter === before.title) legacyShotWrite('PATCH /chapters/:cid', () => Shots.update(s.id, { chapter: updated.title }));
          }
          return updated;
        });
      if (!c) return NextResponse.json({ error: '章节不存在' }, { status: 404 });
      return NextResponse.json(c);
    } catch (e) {
      if (e && (e.code === 'DUP_CHAPTER_TITLE' || e.code === 'EMPTY_CHAPTER_TITLE' || e.code === 'CHAPTER_HAS_UNSCOPED_SHOTS')) {
        return NextResponse.json({ error: e.message }, { status: 400 });
      }
      // 章级重投影撞上候选保护：这是"改不动"，不是服务器错误。
      if (e && e.code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT') {
        return NextResponse.json({ error: e.message, code: e.code, detail: e.detail }, { status: 409 });
      }
      throw e;
    }
  });
}

export async function DELETE(_req, { params }) {
  const { id, cid } = await params;
  // 同上：必须先确认章节属于本项目。Chapters.remove 会级联删除该章分镜
  // （DELETE FROM shots WHERE project_id=<章节自身的 project_id> AND chapter=<标题>），
  // 不校验归属等于「凭任意 cid 删掉他项目的一整章分镜」。
  const ch = Chapters.get(cid);
  if (!ch || ch.project_id !== id) return NextResponse.json({ error: '章节不存在' }, { status: 404 });
  // 级联删该章分镜：运行中的任务正持有这些行，删掉后它的回写只会静默落空。
  // 只挡同一章的任务；其他章节在跑时允许删除本章。
  if (activeJobOfChapter(id, ch.title)) {
    return NextResponse.json({ error: '本章正在运行任务，运行中不可删除章节；请等任务结束或先停止任务' }, { status: 409 });
  }
  return withWriteContext('DELETE /api/projects/:id/chapters/:cid', async () => {
    try {
      Chapters.remove(cid);
      return NextResponse.json({ ok: true });
    } catch (e) {
      // 结构化项目：本章任一段仍有候选 ⇒ 409（D53-01）。不自动删/迁移候选，也不提供 force。
      if (e && e.code === 'CHAPTER_HAS_RENDER_CANDIDATES') {
        return NextResponse.json({ error: e.message, code: e.code, detail: e.detail }, { status: 409 });
      }
      throw e;
    }
  });
}
