#!/usr/bin/env node
// D02-56-R2-B1 · 历史失败基线对照（只读工具，不产生任何测试影响）
//
// 用途：把两份 TAP 输出（历史基线 full-baseline17.log 与当前全量运行）里的
// **失败用例**按「用例名」对齐，再按「原因签名」逐条比较，输出可复核的对照表。
//
// 为什么需要它：报告里"17 条与基线逐条一致"这种结论，如果没有把基线原件纳入仓库、
// 也没有逐条原因对照，复核方无法独立验证。本脚本只做解析与对齐，不做任何推断。
//
// 用法：
//   node scripts/verify/cmp-d56-r2-baseline.mjs <baseline.log> <current.log> [out.txt]
// 退出码：0 = 两边失败集合一致且原因签名全部相同；1 = 有差异（差异会打印出来）。
import fs from 'node:fs';

/** 从 TAP 里抽出失败用例：[{name, index, signature, raw}] */
function parseFailures(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^not ok (\d+) - (.*)$/);
    if (!m) continue;
    const name = m[2].trim();
    // 向后找 error: 块
    let errText = '';
    for (let j = i + 1; j < Math.min(i + 200, lines.length); j += 1) {
      const l = lines[j];
      if (/^not ok \d+ - /.test(l)) break;
      const em = l.match(/^ {2}error: (.*)$/);
      if (!em) continue;
      if (em[1].trim() === '|-') {
        const buf = [];
        for (let k = j + 1; k < lines.length; k += 1) {
          const t = lines[k];
          if (/^ {2}[A-Za-z_]+:/.test(t) || /^not ok \d+ - /.test(t)) break;
          buf.push(t.replace(/^\s{4}/, '').trimEnd());
        }
        errText = buf.join('\n');
      } else {
        errText = em[1].trim();
      }
      break;
    }
    const norm = errText.split('\n').map((s) => s.trim()).filter((s) => s.length).join(' | ');
    out.push({ index: Number(m[1]), name, signature: norm, raw: errText });
  }
  return out;
}

const [baselineFile, currentFile, outFile] = process.argv.slice(2);
if (!baselineFile || !currentFile) {
  console.error('用法：node scripts/verify/cmp-d56-r2-baseline.mjs <baseline.log> <current.log> [out.txt]');
  process.exit(2);
}

const base = parseFailures(baselineFile);
const cur = parseFailures(currentFile);
const baseMap = new Map(base.map((f) => [f.name, f]));
const curMap = new Map(cur.map((f) => [f.name, f]));

const lines = [];
const push = (s) => { lines.push(s); console.log(s); };
const sha = (s) => {
  // 稳定短签名：只用于表格里"是否同一条原因"的肉眼比对，不用于证明内容哈希
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
};

push('# D02-56-R2-B1 · 历史失败基线对照');
push('');
push(`baseline: ${baselineFile}  (failures=${base.length})`);
push(`current : ${currentFile}  (failures=${cur.length})`);
push('');
push('| # | 用例名（按名字对齐） | 基线原因签名 | 当前原因签名 | 结论 |');
push('|---|---|---|---|---|');

let same = 0;
const onlyBase = [];
const onlyCur = [];
const sigDiff = [];
for (const b of base) {
  const c = curMap.get(b.name);
  if (!c) {
    onlyBase.push(b.name);
    push(`| ${b.index} | ${b.name} | ${sha(b.signature)} | — | 当前**未失败**（或已消失） |`);
    continue;
  }
  const ok = b.signature === c.signature;
  if (ok) same += 1;
  else sigDiff.push({ name: b.name, base: b.signature, cur: c.signature });
  push(`| ${b.index} | ${b.name} | ${sha(b.signature)} | ${sha(c.signature)} | ${ok ? '一致' : '**不一致**'} |`);
}
for (const c of cur) {
  if (baseMap.has(c.name)) continue;
  onlyCur.push(c.name);
  push(`| ${c.index} | ${c.name} | — | ${sha(c.signature)} | **新增失败** |`);
}

push('');
push(`汇总：基线失败 ${base.length} / 当前失败 ${cur.length} / 名字+原因一致 ${same}`);
push(`仅基线有 ${onlyBase.length} / 仅当前有（新增失败） ${onlyCur.length} / 原因不一致 ${sigDiff.length}`);
if (sigDiff.length) {
  push('');
  push('## 原因不一致明细');
  for (const d of sigDiff) {
    push(`- ${d.name}`);
    push(`  - 基线：${d.base.slice(0, 200)}`);
    push(`  - 当前：${d.cur.slice(0, 200)}`);
  }
}
if (onlyCur.length) {
  push('');
  push('## 当前新增失败');
  for (const n of onlyCur) push(`- ${n}`);
}

if (outFile) fs.writeFileSync(outFile, lines.join('\n') + '\n');
process.exit(onlyBase.length === 0 && onlyCur.length === 0 && sigDiff.length === 0 ? 0 : 1);
