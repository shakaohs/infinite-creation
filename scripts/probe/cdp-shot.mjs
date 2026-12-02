// 截图工具（CDP 驱动 Chrome）：可以"先点一下再截"，用于需要展开抽屉/面板的界面证据。
// 用法：node scripts/probe/cdp-shot.mjs <url> <out.png> [clickText] [waitMs]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [url, outPath, clickText = '', waitMs = '9000'] = process.argv.slice(2);
if (!url || !outPath) { console.error('用法: node cdp-shot.mjs <url> <out.png> [clickText] [waitMs]'); process.exit(2); }

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-cdp-'));
const port = 9333;
const child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--window-size=1680,1050', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, url,
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && /^http/.test(t.url || ''));
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

let id = 0;
function send(ws, method, params = {}) {
  id += 1;
  const myId = id;
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== myId) return;
      ws.removeEventListener('message', onMsg);
      if (msg.error) reject(new Error(method + ': ' + msg.error.message));
      else resolve(msg.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
}

const wsUrl = await target();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
await send(ws, 'Page.enable');
await send(ws, 'Runtime.enable');
await sleep(Number(waitMs) || 9000);

if (clickText) {
  const expr = `(() => {
    const t = ${JSON.stringify(clickText)};
    // 只在 button/[role=button] 里找，且要求文本**等于**目标词：
    // 用 div 兜底会命中包住整页的大容器（点了等于没点），实测踩过。
    const btns = [...document.querySelectorAll('button, [role="button"]')]
      .filter((b) => { const tx = (b.textContent || '').trim(); return (tx === t || tx.startsWith(t)) && tx.length <= t.length + 4; });
    const hit = btns.find((b) => !b.disabled) || btns[0];
    if (!hit) return 'NOT_FOUND';
    hit.click();
    return 'CLICKED:' + (hit.tagName || '') + ':' + (hit.textContent || '').trim().slice(0, 24);
  })()`;
  const r = await send(ws, 'Runtime.evaluate', { expression: expr, returnByValue: true });
  console.log('click =>', r.result && r.result.value);
  await sleep(2500);
}

const shot = await send(ws, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
console.log('saved', outPath, fs.statSync(outPath).size, 'bytes');

ws.close();
child.kill();
await sleep(500);
process.exit(0);
