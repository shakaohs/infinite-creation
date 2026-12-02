#!/usr/bin/env node
// 机检环境自检（人工排查 / 部署后验证用）。
//
// 输出三件事：
//   ① 环境是否可用（Python、脚本、哈希、依赖）
//   ② 真实自检（脚本能不能跑、能不能给出可解析结论）
//   ③ 阻塞项与修复建议
// 退出码：0 = 环境可用且自检通过；1 = 有问题（打印原因）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const rt = await import(pathToFileURL(path.join(ROOT, 'lib/core/skill-check-runtime.js')).href);
const { loadConfig } = await import(pathToFileURL(path.join(ROOT, 'lib/core/config.js')).href);

const cfg = loadConfig();
let bad = 0;

for (const [label, videoModel] of [['H3', 'h3'], ['Seedance', 'seedance25']]) {
  const env = rt.checkSkillCheckRuntime({ videoModel, cfg, fresh: true });
  console.log('===== ' + label + ' =====');
  console.log('环境可用：' + (env.ok ? '是' : '否'));
  console.log('Python：' + (env.python.ok ? env.python.path + ' ' + env.python.version + '（' + env.python.source + '）' : '不可用 — ' + env.python.error));
  for (const s of env.scripts) {
    console.log('脚本 ' + s.name + '：exists=' + s.exists + ' sha256匹配=' + s.shaMatch
      + ' 本地模块=[' + (s.localModules || []).join(',') + '] 第三方=[' + s.thirdParty.join(',') + ']');
  }
  for (const b of env.blockers) console.log('  [BLOCK] ' + b.code + '：' + b.message);
  if (!env.ok) bad += 1;

  const st = rt.runSkillCheckSelfTest({ videoModel, cfg });
  console.log('自检：' + (st.ok ? '通过' : '失败') + ' — ' + st.detail);
  if (!st.ok) bad += 1;
  console.log('');
}

const status = rt.getSkillCheckRuntimeStatus();
console.log('===== 运行时 =====');
console.log('平台：' + status.platform + '/' + status.arch);
console.log('便携 Python：' + status.bundled.path + '（' + (status.bundled.exists ? '已安装' : '未安装') + '）');
console.log('基线文件：' + status.manifest + '（' + (status.manifestExists ? '存在' : '缺失') + '）');
if (status.lastInstall) console.log('最近安装：' + JSON.stringify(status.lastInstall));

if (bad) {
  console.log('');
  console.log('有 ' + bad + ' 项未通过。常见修复：');
  console.log('  1) 脚本哈希不符：确认升级是有意的 → npm run skill-check:manifest → 与脚本一起提交');
  console.log('  2) 无 Python：设置里填解释器路径，或让流水线自动安装便携运行时');
  console.log('  3) 缺本地模块：检查 skills/<skill>/scripts 下同名 .py 是否齐全');
  process.exit(1);
}
console.log('全部通过。');
