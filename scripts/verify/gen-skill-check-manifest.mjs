#!/usr/bin/env node
// 生成机检脚本基线（config/skill-check-manifest.json）。
//
// 什么时候用：确实升级了 skills/*/scripts 下的机检脚本之后。
// **不要**在"机检报 SCRIPT_SHA_MISMATCH 就重跑一遍"的情况下使用 —— 那等于把篡改洗成通过。
// 正确流程：确认脚本变更是有意的 → 重跑本脚本 → 把 manifest 与新脚本一起提交。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const { writeManifest, manifestPath } = await import(pathToFileURL(path.join(ROOT, 'lib/core/skill-check-runtime.js')).href);
const out = writeManifest();
console.log('已写入：' + manifestPath());
console.log(JSON.stringify(out, null, 2));
