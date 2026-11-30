#!/usr/bin/env node
// D54-R1-R2 · 浏览器实际交互验证（Playwright）
//
// 这是**真实浏览器**验证，不是源码静态核查：真 dev server + 真 SQLite 隔离库 + 真点击。
//
// 前置（三项都要，缺一不可）：
//   ① 隔离库里有数据：IC_DATA_DIR=<tmp> node scripts/verify/seed-d54-r1-r2-ui.mjs
//   ② dev server 起在同一个 IC_DATA_DIR 上（例：IC_DATA_DIR=<tmp> npx next dev -p 3212）
//   ③ playwright 与 chromium 可用 —— 它们**不在本仓库 devDependencies** 里（避免为一个验证脚本
//      给所有人装 150MB 浏览器）。用 IC_PLAYWRIGHT 指定模块入口，例如：
//        npm i --prefix %TEMP%/pw playwright && npx --prefix %TEMP%/pw playwright install chromium
//        IC_PLAYWRIGHT=file:///%TEMP%/pw/node_modules/playwright/index.mjs
//
// 跑法：
//   IC_UI_BASE=http://127.0.0.1:3212 IC_UI_IDS=%TEMP%/ic-r2-ids.json \
//   IC_PLAYWRIGHT=file:///... node scripts/verify/ui-d54-r1-r2.mjs
//
// 输出：每条 `PASS/FAIL UI-xx`，最后 `UI-RESULT n/m`；exit code = 是否有失败（缺依赖时 exit 3）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pwEntry = process.env.IC_PLAYWRIGHT || 'playwright';
let chromium;
try {
  ({ chromium } = await import(pwEntry));
} catch (e) {
  console.error('无法加载 playwright（' + pwEntry + '）：' + (e && e.message));
  console.error('本仓库不内置浏览器测试依赖，请按文件头的三步准备后用 IC_PLAYWRIGHT 指向模块入口。');
  process.exit(3);
}

const BASE = process.env.IC_UI_BASE || 'http://127.0.0.1:3212';
const IDS_PATH = process.env.IC_UI_IDS || path.join(os.tmpdir(), 'ic-r2-ids.json');
const IDS = JSON.parse(fs.readFileSync(IDS_PATH, 'utf8'));
const S = IDS.S; const L = IDS.L; const S2 = IDS.SChapter2;

const TABLE = ['| 镜号 | 场次 | 画面 | 台词 | 时长 | 角色 |', '|---|---|---|---|---|---|',
  '| 1 | 病房 | 她躺着 |  | 3 |  |',
  '| 2 | 病房 | 她转头 |  | 3 |  |'].join('\n');

const results = [];
const log = (...a) => console.log(...a);
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok: !!ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (pid) => `${BASE}/?mode=agent&view=project&id=${pid}&tab=shots`;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.setDefaultTimeout(25000);

const posts = [];
const gets = [];
page.on('request', (r) => {
  if (!r.url().includes('/storyboard/import')) return;
  if (r.method() === 'GET') gets.push(r.url());
  if (r.method() === 'POST') {
    try { posts.push({ url: r.url(), body: r.postDataJSON() }); } catch { posts.push({ url: r.url(), body: null }); }
  }
});

/** 等模式"就绪"：结构化=出现标识；legacy=整章替换开关可操作（unknown/error 时它是 disabled） */
async function waitReady() {
  await page.waitForFunction(() => {
    if (document.body.innerText.includes('结构化追加导入')) return true;
    const label = [...document.querySelectorAll('label')].find((l) => l.innerText.includes('整章替换'));
    const inp = label && label.querySelector('input');
    return !!inp && !inp.disabled;
  }, null, { timeout: 25000 });
}
const replaceSwitchEnabled = () => page.evaluate(() => {
  const label = [...document.querySelectorAll('label')].find((l) => l.innerText.includes('整章替换'));
  const inp = label && label.querySelector('input');
  return !!inp && !inp.disabled;
});

async function openDialog(pid, { ready = true } = {}) {
  await page.goto(url(pid), { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /导入分镜表/ }).click();
  await page.getByText(/导入分镜表 ·/).first().waitFor({ state: 'visible' });
  if (ready) await waitReady();
}

const fillTable = () => page.locator('textarea:visible').first().fill(TABLE);
const clickPreview = () => page.getByRole('button', { name: '解析预览' }).click();

async function currentChapter() {
  const t = await page.locator('[role="dialog"]').innerText();
  const m = t.match(/导入分镜表 · (第\d+章)/);
  if (!m) throw new Error('读不到当前章节：' + t.slice(0, 120));
  return m[1];
}

async function switchChapter(title) {
  await page.getByRole('button', { name: /导入到章节/ }).click();
  await page.getByRole('option', { name: title }).click();
}

// ── UI-01 结构化：标识正确、两个 legacy 开关不出现 ─────────────────────────
try {
  await openDialog(S.id);
  const tag = await page.getByText('结构化追加导入').isVisible();
  const replaceCount = await page.getByText(/整章替换/).count();
  const mergeCount = await page.getByText(/合并成生成段/).count();
  record('UI-01', '结构化导入框：显示「结构化追加导入」，无整章替换/合并开关',
    tag && replaceCount === 0 && mergeCount === 0, `tag=${tag} replace=${replaceCount} merge=${mergeCount}`);
} catch (e) { record('UI-01', '结构化导入框标识', false, String(e.message).slice(0, 200)); }

// ── UI-02 结构化：不动开关直接预览 ────────────────────────────────────────
try {
  await fillTable();
  await clickPreview();
  const chip = page.getByText(/解析到 \d+ 条创作镜/);
  await chip.waitFor({ state: 'visible' });
  record('UI-02', '结构化项目无需手动关开关即可预览（"创作镜"口径）', await chip.isVisible());
} catch (e) { record('UI-02', '结构化预览', false, String(e.message).slice(0, 200)); }

// ── UI-03 结构化：预览与导入参数一致且都为 false ──────────────────────────
try {
  const before = posts.length;
  await page.getByRole('button', { name: /确认导入/ }).click();
  await sleep(1500);
  const imp = posts.slice(before).find((p) => p.body && p.body.dryRun !== true);
  const prev = posts.slice(0, before).filter((p) => p.body && p.body.dryRun === true).pop();
  record('UI-03', '结构化请求体：预览与导入均为 replace=false / mergeSegments=false',
    !!imp && imp.body.replace === false && imp.body.mergeSegments === false
      && !!prev && prev.body.replace === false && prev.body.mergeSegments === false,
    `imp=${JSON.stringify(imp && { r: imp.body.replace, m: imp.body.mergeSegments })}`
    + ` prev=${JSON.stringify(prev && { r: prev.body.replace, m: prev.body.mergeSegments })}`);
} catch (e) { record('UI-03', '结构化请求参数', false, String(e.message).slice(0, 200)); }

// ── UI-04 legacy：默认仍是整章替换 + 合并 ─────────────────────────────────
try {
  posts.length = 0;
  await openDialog(L.id);
  const tagCount = await page.getByText('结构化追加导入').count();
  const replaceEnabled = await replaceSwitchEnabled();
  const mergeBox = await page.evaluate(() => {
    const label = [...document.querySelectorAll('label')].find((l) => l.innerText.includes('合并成生成段'));
    const inp = label && label.querySelector('input');
    return inp ? { present: true, disabled: inp.disabled, checked: inp.checked } : { present: false };
  });
  await fillTable();
  await clickPreview();
  await page.getByText(/解析到 \d+ 条/).first().waitFor({ state: 'visible' });
  const pv = posts.filter((p) => p.body && p.body.dryRun === true).pop();
  record('UI-04', 'legacy 项目：无结构化标识，默认 replace=true / mergeSegments=true',
    tagCount === 0 && replaceEnabled && mergeBox.present && !mergeBox.disabled && mergeBox.checked
      && !!pv && pv.body.replace === true && pv.body.mergeSegments === true,
    `tag=${tagCount} replaceEnabled=${replaceEnabled} merge=${JSON.stringify(mergeBox)}`
    + ` body=${JSON.stringify(pv && { r: pv.body.replace, m: pv.body.mergeSegments })}`);
} catch (e) { record('UI-04', 'legacy 默认值', false, String(e.message).slice(0, 200)); }

// ── UI-05 竞态：迟到的旧章节响应不得覆盖新章节模式 ────────────────────────
try {
  let held = 0;
  await page.route('**/storyboard/import', async (route) => {
    const req = route.request();
    if (req.method() !== 'GET') return route.continue();
    if (req.url().includes(S.id) && held === 0) {
      held += 1;
      const chId = (req.url().match(/chapters\/([^/]+)\//) || [])[1] || '';
      await sleep(2200);
      // 故意回一份"字段合法但语义相反"的响应：若旧响应能写状态，界面会翻成 legacy
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          projectId: S.id, chapterId: chId, structured: false,
          defaults: { replace: true, mergeSegments: true },
          replaceSupported: true, mergeSegmentsSupported: true,
        }),
      });
    }
    return route.continue();
  });

  await openDialog(S.id, { ready: false });
  await page.getByRole('button', { name: /导入到章节/ }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => /导入分镜表 · 第\d+章/.test(document.body.innerText), null, { timeout: 15000 });
  const cur = await currentChapter();
  const other = cur === '第1章' ? '第2章' : '第1章';
  await switchChapter(other);
  const tagNow = await page.getByText('结构化追加导入').waitFor({ state: 'visible', timeout: 12000 }).then(() => true).catch(() => false);
  await sleep(3000);                                   // 等被扣住的那份 legacy 响应回来
  const tagAfter = await page.getByText('结构化追加导入').isVisible().catch(() => false);
  const leak = await replaceSwitchEnabled();
  record('UI-05', '切换章节竞态：迟到且语义相反的旧响应不覆盖新模式',
    tagNow && tagAfter && !leak,
    `cur=${cur} -> ${other} tagNow=${tagNow} tagAfter=${tagAfter} legacyLeak=${leak} held=${held}`);
  await page.unroute('**/storyboard/import');
} catch (e) { record('UI-05', '切换章节竞态', false, String(e.message).slice(0, 200)); }

// ── UI-06 项目切换：最终模式与当前项目一致 ───────────────────────────────
try {
  await openDialog(S.id);
  const sTag = await page.getByText('结构化追加导入').isVisible();
  await page.keyboard.press('Escape');
  await openDialog(L.id);
  const lNoTag = (await page.getByText('结构化追加导入').count()) === 0;
  const lReplace = await replaceSwitchEnabled();
  record('UI-06', '两个项目间切换：结构化→legacy 无残留，模式随当前项目',
    sTag && lNoTag && lReplace, `S=${sTag} L_noTag=${lNoTag} L_replaceEnabled=${lReplace}`);
} catch (e) { record('UI-06', '项目切换模式一致', false, String(e.message).slice(0, 200)); }

// ── UI-07 模式接口失败：明确提示 + 预览/导入不可执行 ──────────────────────
try {
  await page.route('**/storyboard/import', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
  });
  await openDialog(L.id, { ready: false });
  await page.getByText(/读取导入模式失败/).waitFor({ state: 'visible', timeout: 15000 });
  const hint = await page.getByText(/读取导入模式失败/).isVisible();
  const retry = await page.getByRole('button', { name: '重试' }).isVisible();
  await fillTable();
  const pvDisabled = await page.getByRole('button', { name: '解析预览' }).isDisabled();
  const okDisabled = await page.getByRole('button', { name: /确认导入/ }).isDisabled();
  record('UI-07', '模式接口失败：提示 + 重试可见，预览/确认均禁用',
    hint && retry && pvDisabled && okDisabled,
    `hint=${hint} retry=${retry} previewDisabled=${pvDisabled} confirmDisabled=${okDisabled}`);
} catch (e) { record('UI-07', '模式接口失败', false, String(e.message).slice(0, 200)); }

// ── UI-08 失败后重试可恢复 ───────────────────────────────────────────────
try {
  await page.unroute('**/storyboard/import');
  await page.getByRole('button', { name: '重试' }).click();
  await waitReady();
  const recovered = (await page.getByText(/读取导入模式失败/).count()) === 0;
  record('UI-08', '点「重试」后模式恢复，不再卡死', recovered);
} catch (e) { record('UI-08', '重试恢复', false, String(e.message).slice(0, 200)); }

await browser.close();
const pass = results.filter((r) => r.ok).length;
log(`\nUI-RESULT ${pass}/${results.length} PASS`);
if (pass !== results.length) log('FAILED: ' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
process.exit(pass === results.length ? 0 : 1);
