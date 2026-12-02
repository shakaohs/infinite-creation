// D02-63：质量优先的上下文优化 —— 度量探针（不删规则，只量结构与复用）
//
// 输出：每个子任务的规则文件数 / 字符数、plan 与 beat 的共享前缀长度、
//       同任务两次构造是否字节一致、动态信息是否都排在规则块之后。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd63-probe-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const ROOT = path.resolve(import.meta.dirname, '..', '..').replace(/\\/g, '/');
const pkgMod = await import('file://' + ROOT + '/lib/agent/skill-package.js');
const promptMod = await import('file://' + ROOT + '/lib/agent/subtask-prompt.js');
const { SUBTASKS } = await import('file://' + ROOT + '/lib/agent/agent-subtasks.js');

const line = (s = '') => console.log(s);
const TASKS = SUBTASKS.map((s) => s.taskType);

function sharedPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

for (const track of ['h3', 'seedance25']) {
  line('==================== ' + track + ' ====================');
  const built = {};
  for (const t of TASKS) {
    const pkg = pkgMod.loadSkillPackage({ videoModel: track, taskType: t });
    built[t] = {
      pkg,
      sys: promptMod.buildSubtaskSystemPrompt({ taskType: t, pkg, meta: { videoModel: track, chapter: '第1章 · 门口' } }),
    };
    const f = pkgMod.packageAudit(pkg).files;
    line(String(t).padEnd(18) + ' 规则文件=' + String(f.length).padStart(2)
      + '  规则字符=' + String(pkg.chars.total).padStart(7)
      + '  systemPrompt=' + String(built[t].sys.length).padStart(7)
      + '  末尾是否动态段=' + (built[t].sys.lastIndexOf('【本次章节】') > built[t].sys.lastIndexOf('/references/') ? '是' : '否'));
  }

  // plan 与 beat：同阶段同规则，应该共享绝大部分前缀
  const a = built.storyboard_plan.sys;
  const b = built.storyboard_beat.sys;
  const sp = sharedPrefix(a, b);
  line('');
  line('plan ↔ beat 共享前缀 = ' + sp + ' 字符 / beat 总长 ' + b.length
    + '（' + (sp / b.length * 100).toFixed(1) + '%）');

  // 同一任务连续构造两次：必须字节一致（否则缓存前缀根本不可能命中）
  const again = promptMod.buildSubtaskSystemPrompt({
    taskType: 'storyboard_beat', pkg: built.storyboard_beat.pkg, meta: { videoModel: track, chapter: '第1章 · 门口' },
  });
  line('同任务两次构造字节一致 = ' + (again === b));

  // 换个章节名（动态段变了）后，规则前缀应当完全不受影响
  const otherChapter = promptMod.buildSubtaskSystemPrompt({
    taskType: 'storyboard_beat', pkg: built.storyboard_beat.pkg, meta: { videoModel: track, chapter: '第9章 · 别的地方' },
  });
  const sp2 = sharedPrefix(b, otherChapter);
  line('换章节名后共享前缀 = ' + sp2 + '（应等于上面那个数，说明动态信息没污染规则前缀）');
  line('');
}
