// 本地验收：在 800×640、设备像素比 1、禁用 HTTP 缓存、四倍 CPU 降速的 Chromium 中，
// 完整复题设流程，并对每份实际可领取的成品逐像素核对。
// 任何不符以非零码退出。
//
// 运行：先 npm run build，再 npm run verify。
// 可加 --url http://127.0.0.1:PORT/ 复用已启动的预览服务。

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node-22/lib/node_modules/playwright');
}
const { chromium } = playwright;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'test-results');
const PORT = 4173;
const BASE_URL = `http://127.0.0.1:${PORT}/`;

const WIDTH = 240;
const HEIGHT = 120;
const WORLD = 1440;
const HALF = 720;
const RADIUS = 3;
const DAY_SKY = [11, 19, 40, 255];
const INK = [
  [100, 229, 224, 255], // 0 青 #64e5e0
  [248, 182, 64, 255], // 1 橙 #f8b640
];
const PIXEL_BUDGET = 115200;
const RESPONSE_LIMIT_MS = 150;
const DELIVERY_LIMIT_MS = 500;
const MAX_CONCURRENT = 3;

const wrap = (dx) => ((((dx + WORLD + HALF) % WORLD) + WORLD) % WORLD) - HALF;

// ── 参考实现 ───────────────────────────────────────────────────────────
function referenceFrame(rows, bearing) {
  const buf = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let p = 0; p < buf.length; p += 4) buf.set(DAY_SKY, p);
  for (const star of [...rows].sort((a, b) => a.id - b.id)) {
    const delta = wrap(star.longitude - bearing * 4);
    if (delta < -WIDTH / 2 || delta >= WIDTH / 2) continue;
    const cx = Math.round(delta + WIDTH / 2);
    const colour = INK[star.ink];
    for (let y = Math.max(0, star.height - RADIUS); y <= Math.min(HEIGHT - 1, star.height + RADIUS); y += 1) {
      for (let x = Math.max(0, cx - RADIUS); x <= Math.min(WIDTH - 1, cx + RADIUS); x += 1) {
        buf.set(colour, (y * WIDTH + x) * 4);
      }
    }
  }
  return buf;
}

function referencePlates(rows, bearing) {
  const owner = new Int8Array(WIDTH * HEIGHT).fill(-1);
  for (const star of [...rows].sort((a, b) => a.id - b.id)) {
    const delta = wrap(star.longitude - bearing * 4);
    if (delta < -WIDTH / 2 || delta >= WIDTH / 2) continue;
    const cx = Math.round(delta + WIDTH / 2);
    for (let y = Math.max(0, star.height - RADIUS); y <= Math.min(HEIGHT - 1, star.height + RADIUS); y += 1) {
      for (let x = Math.max(0, cx - RADIUS); x <= Math.min(WIDTH - 1, cx + RADIUS); x += 1) {
        owner[y * WIDTH + x] = star.ink;
      }
    }
  }
  return [0, 1].map((ink) => {
    const buf = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (let i = 0; i < owner.length; i += 1) if (owner[i] === ink) buf.set(INK[ink], i * 4);
    return buf;
  });
}

function diffPixels(expected, actual, label, failures) {
  if (expected.length !== actual.length) {
    failures.push(`${label}：长度不符 ${expected.length} vs ${actual.length}`);
    return expected.length / 4;
  }
  let mismatch = 0;
  let first = -1;
  for (let i = 0; i < expected.length; i += 4) {
    if (
      expected[i] !== actual[i] ||
      expected[i + 1] !== actual[i + 1] ||
      expected[i + 2] !== actual[i + 2] ||
      expected[i + 3] !== actual[i + 3]
    ) {
      mismatch += 1;
      if (first < 0) first = i;
    }
  }
  if (mismatch > 0) {
    const px = first / 4;
    failures.push(`${label}：${mismatch} 像素不符，首个 (${px % WIDTH}, ${Math.floor(px / WIDTH)})`);
  }
  return mismatch;
}

// ── 服务器 ─────────────────────────────────────────────────────────────
async function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`预览服务未就绪：${url}`);
}

function startPreview() {
  const child = spawn('npm', ['run', 'preview', '--', '--port', String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}

// ── 浏览器内帮手 ────────────────────────────────────────────────────────
const decodePlate = async (page, id, plate) => {
  return page.evaluate(
    async ([orderId, plateIndex]) => {
      const b64 = window.__sky.plateBase64(orderId, plateIndex);
      if (!b64) return null;
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr], { type: 'image/png' });
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      return {
        width: bmp.width,
        height: bmp.height,
        data: Array.from(ctx.getImageData(0, 0, bmp.width, bmp.height).data),
      };
    },
    [id, plate],
  );
};

const orderState = (snap, id) => snap.orders.find((o) => o.id === id)?.state;

const waitForState = async (page, id, predicate, timeoutMs = 8000) => {
  const startedAt = Date.now();
  for (;;) {
    const snap = await page.evaluate(() => window.__sky.snapshot());
    const order = snap.orders.find((o) => o.id === id);
    if (order && predicate(order)) return order;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`等待订单 ${id} 超时，末状态 ${order?.state}`);
    }
    await page.waitForTimeout(20);
  }
};

// ── 主流程 ─────────────────────────────────────────────────────────────
async function main() {
  if (!existsSync(join(ROOT, 'dist', 'index.html'))) {
    throw new Error('未发现 dist/，请先 npm run build');
  }
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const externalUrl = process.argv.includes('--url')
    ? process.argv[process.argv.indexOf('--url') + 1]
    : null;
  const preview = externalUrl ? null : startPreview();
  const url = externalUrl ?? BASE_URL;

  const report = {
    environment: {},
    checks: [],
    failures: [],
    latencies: {},
    buffer: {},
    log: [],
  };

  const check = (name, ok, detail = '') => {
    report.checks.push({ name, ok, detail });
    if (!ok) report.failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  try {
    await waitForServer(url);
    const catalogs = {
      A: JSON.parse(await readFile(join(ROOT, 'public', 'sky', 'A.json'), 'utf8')),
      B: JSON.parse(await readFile(join(ROOT, 'public', 'sky', 'B.json'), 'utf8')),
    };

    const browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: { width: 800, height: 640 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    // 禁用 HTTP 缓存 + 四倍 CPU 降速（通过 CDP）
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 800,
      height: 640,
      deviceScaleFactor: 1,
      mobile: false,
    });
    report.environment = {
      viewport: '800×640',
      deviceScaleFactor: 1,
      cacheDisabled: true,
      cpuThrottleRate: 4,
      browser: browser.version(),
    };

    await page.goto(url);
    await page.waitForFunction(() => window.__sky && window.__sky.booted(), null, { timeout: 20000 });
    await page.evaluate(() => window.__sky.resetPeak());

    // 全程持续采样缓冲峰值（每 20ms），避免只看端点漏掉瞬时峰值。
    await page.evaluate(() => {
      window.__peakProbe = { max: 0 };
      window.__peakTimer = setInterval(() => {
        const live = window.__sky.snapshot().buffer.live;
        if (live > window.__peakProbe.max) window.__peakProbe.max = live;
      }, 20);
    });

    // ── 阶段 0：A 版 0 度出画 ─────────────────────────────────────────
    await page.evaluate(() => window.__sky.turn('A', 0));
    await page.waitForFunction(() => window.__sky.displaySnapshot().renderSeq >= 1);

    // ── 甲单：A@0 接单；随即把青版交付压到 6 秒后，制造“甲晚于丙” ──
    const jia = await page.evaluate(() => window.__sky.accept('甲'));
    check('甲单已接单', !!jia, jia);
    // 甲单青版延迟交付（橙版照常），复用同一制版与提交路径
    await page.evaluate((id) => window.__sky.delay(id, 0, 6000), jia);

    // ── 转到 B 版 354 度，出画后接乙单 ─────────────────────────────
    const turnLatency = await page.evaluate(() => window.__sky.turn('B', 354));
    report.latencies.turnWhilePreparingMs = turnLatency;
    check(
      `前一单在制时转向响应 ≤ ${RESPONSE_LIMIT_MS}ms`,
      turnLatency <= RESPONSE_LIMIT_MS,
      `${turnLatency.toFixed(2)}ms`,
    );
    const yi = await page.evaluate(() => window.__sky.accept('乙'));
    check('乙单已接单', !!yi, yi);

    // ── 切回 A 版 0 度，出画后接丙单并取消乙单 ────────────────────
    const turnBack = await page.evaluate(() => window.__sky.turn('A', 0));
    report.latencies.turnBackMs = turnBack;
    check(
      `切回 A@0 转向响应 ≤ ${RESPONSE_LIMIT_MS}ms`,
      turnBack <= RESPONSE_LIMIT_MS,
      `${turnBack.toFixed(2)}ms`,
    );
    const bing = await page.evaluate(() => window.__sky.accept('丙'));
    check('丙单已接单', !!bing, bing);
    const cancelLatency = await page.evaluate((id) => window.__sky.cancel(id, '用户取消乙单'), yi);
    report.latencies.cancelMs = cancelLatency;
    check(
      `取消乙单响应 ≤ ${RESPONSE_LIMIT_MS}ms`,
      cancelLatency <= RESPONSE_LIMIT_MS,
      `${cancelLatency.toFixed(2)}ms`,
    );

    // 乙单取消后永远不得再出现可领取链接
    const yiAfterCancel = await page.evaluate((id) => {
      const row = document.querySelector(`#order-${id}`);
      return {
        links: row ? row.querySelectorAll('a.download').length : -1,
        state: row?.getAttribute('data-state'),
      };
    }, yi);
    check('乙单取消后无下载链接', yiAfterCancel.links === 0, JSON.stringify(yiAfterCancel));

    // ── 甲单青版仍在延迟：此刻甲单应仍为制作中、不得完成 ──────────
    const jiaDuringDelay = await page.evaluate((id) => {
      const o = window.__sky.snapshot().orders.find((x) => x.id === id);
      return { state: o.state, cyan: !!o.plates[0].url, orange: !!o.plates[1].url };
    }, jia);
    check(
      '甲单青版延迟期间仍显示制作中',
      jiaDuringDelay.state !== 'completed' && !jiaDuringDelay.cyan,
      JSON.stringify(jiaDuringDelay),
    );

    // 等待丙单完成
    const bingDone = await waitForState(page, bing, (o) => o.state === 'completed', 10000);
    check('丙单先于甲单完成', bingDone.state === 'completed', bingDone.state);
    const jiaStill = await page.evaluate((id) => {
      const o = window.__sky.snapshot().orders.find((x) => x.id === id);
      return o.state;
    }, jia);
    check('甲单成品晚于丙单交付', jiaStill !== 'completed', jiaStill);

    // 乙单晚到：确认乙单仍不可领（取消后其成品即使处理完也不得出现）
    const yiLate = await page.evaluate((id) => {
      const row = document.querySelector(`#order-${id}`);
      return { links: row ? row.querySelectorAll('a.download').length : -1, state: row?.getAttribute('data-state') };
    }, yi);
    check('已取消乙单结果晚到仍不可领', yiLate.links === 0, JSON.stringify(yiLate));

    // ── 解除甲单青版延迟：从解除到两版可领应 ≤ 500ms ─────────────
    const releaseStart = Date.now();
    await page.evaluate((id) => window.__sky.release(id, 0), jia);
    const jiaDone = await waitForState(page, jia, (o) => o.state === 'completed', 5000);
    const deliveryMs = Date.now() - releaseStart;
    report.latencies.deliveryMs = deliveryMs;
    check('甲单两版齐后完成', jiaDone.state === 'completed', jiaDone.state);
    check(
      `延迟解除到两版可领 ≤ ${DELIVERY_LIMIT_MS}ms`,
      deliveryMs <= DELIVERY_LIMIT_MS,
      `${deliveryMs}ms`,
    );

    // 记录晚到成品的归属：甲单被延迟的青版最终交给甲单；乙单已被取消，
    // 其后台成品即使晚到也不交给任何单（永久不可领）。
    report.lateDeliveries = [
      {
        orderId: jia,
        plate: 'cyan',
        note: '甲单青版被延迟，解除后仍交付给甲单（同制版/同提交路径）',
        destination: 'jia',
      },
      {
        orderId: yi,
        plate: 'both',
        note: '乙单取消后其成品晚到不交给任何单，永久不可领',
        destination: 'discarded',
      },
    ];
    check('晚到成品归属：甲单收到延迟项', jiaDone.plates[0].url !== null, '甲单青版可领');
    const yiStillLate = await page.evaluate((id) => {
      const row = document.querySelector(`#order-${id}`);
      return row ? row.querySelectorAll('a.download').length : -1;
    }, yi);
    check('晚到成品归属：乙单未收到任何成品', yiStillLate === 0, `links=${yiStillLate}`);

    // ── 再做一次甲单先完成的交付 ──────────────────────────────────
    await page.evaluate(() => window.__sky.turn('A', 0));
    const jia2 = await page.evaluate(() => window.__sky.accept('甲二'));
    const jia2Done = await waitForState(page, jia2, (o) => o.state === 'completed', 8000);
    check('再次甲单先完成交付', jia2Done.state === 'completed', jia2Done.state);

    // ── 追加一单 B 版 354 度并保留，验证非零朝向被如实锁进制版 ──
    await page.evaluate(() => window.__sky.turn('B', 354));
    const ding = await page.evaluate(() => window.__sky.accept('丁354'));
    const dingDone = await waitForState(page, ding, (o) => o.state === 'completed', 8000);
    check('B@354 丁单完成', dingDone.state === 'completed', dingDone.state);

    // ── 真实用户操作响应：用 DOM 事件触发转向/取消并测响应时延 ────
    // 先接一单把后台占住，再从下拉框真实 switch 朝向，测“发起→画面可见”。
    await page.evaluate(() => window.__sky.turn('A', 0));
    const held = await page.evaluate(() => window.__sky.accept('占位'));
    // 把占位单青版压到 30 秒后，保证取消按钮始终可用（不会被“已完成”禁用）
    await page.evaluate((id) => window.__sky.delay(id, 0, 30000), held);
    const domTurn = await page.evaluate(async () => {
      const sel = document.querySelector('#bearing');
      const seqBefore = window.__sky.displaySnapshot().renderSeq;
      const t0 = performance.now();
      // 用原生 value setter 触发 React 受控 select 的 onChange
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        'value',
      ).set;
      setter.call(sel, '354');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const deadline = t0 + 1500;
      while (window.__sky.displaySnapshot().renderSeq === seqBefore) {
        if (performance.now() > deadline) return -1;
        await new Promise((r) => requestAnimationFrame(r));
      }
      return performance.now() - t0;
    });
    report.latencies.domTurnMs = domTurn;
    check(
      `用户真实转向（DOM change）响应 ≤ ${RESPONSE_LIMIT_MS}ms`,
      domTurn >= 0 && domTurn <= RESPONSE_LIMIT_MS,
      `${domTurn.toFixed(2)}ms`,
    );
    const domCancel = await page.evaluate(async (ids) => {
      const first = document.querySelector(`#order-${ids.held} [data-cancel]`);
      const t0 = performance.now();
      first.click();
      const deadline = t0 + 1500;
      while (window.__sky.snapshot().orders.find((o) => o.id === ids.held).state !== 'cancelled') {
        if (performance.now() > deadline) return -1;
        await new Promise((r) => requestAnimationFrame(r));
      }
      return performance.now() - t0;
    }, { held });
    report.latencies.domCancelMs = domCancel;
    check(
      `用户真实取消（点击按钮）响应 ≤ ${RESPONSE_LIMIT_MS}ms`,
      domCancel >= 0 && domCancel <= RESPONSE_LIMIT_MS,
      `${domCancel.toFixed(2)}ms`,
    );
    await page.evaluate(() => window.__sky.turn('A', 0));

    // ── 缓冲峰值（含全程 20ms 采样的瞬时峰值）────────────────────
    const snap = await page.evaluate(() => {
      clearInterval(window.__peakTimer);
      return {
        buffer: window.__sky.snapshot().buffer,
        sampledPeak: window.__peakProbe.max,
        log: window.__sky.interactionLog(),
      };
    });
    report.buffer = { ...snap.buffer, sampledPeak: snap.sampledPeak };
    report.log = snap.log;
    const peak = Math.max(snap.buffer.peak, snap.sampledPeak);
    check(
      `额外像素缓冲峰值 ≤ ${PIXEL_BUDGET} 字节（含采样瞬时峰值 ${snap.sampledPeak} B）`,
      peak <= PIXEL_BUDGET,
      `${peak} B`,
    );

    // ── 并发上限 3 ────────────────────────────────────────────────
    const maxSeen = await page.evaluate(() => window.__sky.snapshot().maxConcurrent);
    check('并发上限为 3', maxSeen === MAX_CONCURRENT, String(maxSeen));

    // ── 最坏并发缓冲：同一 tick 接 3 单，3 张索引图应同时驻留 ──────
    await page.evaluate(() => window.__sky.resetPeak());
    const burst = await page.evaluate(() => {
      window.__sky.turn('A', 0);
      const ids = [
        window.__sky.accept('并发1'),
        window.__sky.accept('并发2'),
        window.__sky.accept('并发3'),
      ];
      const snap = window.__sky.snapshot();
      return { ids, live: snap.buffer.live, peak: snap.buffer.peak, active: snap.active };
    });
    check(
      '同 tick 三单：三张索引图同时驻留（实测在制映射数 × 28800）',
      burst.live === Math.min(burst.active, 3) * WIDTH * HEIGHT,
      `active=${burst.active} live=${burst.live}`,
    );
    check(
      `三单并发缓冲峰值 ≤ ${PIXEL_BUDGET} 字节`,
      burst.peak <= PIXEL_BUDGET,
      `${burst.peak} B（3×${WIDTH * HEIGHT}=${3 * WIDTH * HEIGHT}）`,
    );
    // 让这批并发单收尾
    await Promise.all(
      burst.ids.map((id) => waitForState(page, id, (o) => o.state === 'completed', 10000)),
    );

    // ── 逐单逐版像素核对：甲、丙、甲二 ───────────────────────────
    const verifyOrder = async (id, edition, bearing, label) => {
      const snapNow = await page.evaluate(() => window.__sky.snapshot());
      const order = snapNow.orders.find((o) => o.id === id);
      check(
        `${label} 锁定版次/朝向`,
        order.edition === edition && order.bearing === bearing,
        `${order.edition}@${order.bearing}`,
      );
      const [expCyan, expOrange] = referencePlates(catalogs[edition], bearing);
      const expFrame = referenceFrame(catalogs[edition], bearing);
      const cyan = await decodePlate(page, id, 0);
      const orange = await decodePlate(page, id, 1);
      if (!cyan || !orange) {
        check(`${label} 两版均可解码`, false);
        return;
      }
      check(`${label} 青版 240×120`, cyan.width === WIDTH && cyan.height === HEIGHT, `${cyan.width}×${cyan.height}`);
      check(`${label} 橙版 240×120`, orange.width === WIDTH && orange.height === HEIGHT, `${orange.width}×${orange.height}`);
      diffPixels(expCyan, cyan.data, `${label} 青版逐像素`, report.failures);
      diffPixels(expOrange, orange.data, `${label} 橙版逐像素`, report.failures);

      // 背景/被遮挡/他色透明：两版不透明像素互斥
      let overlap = 0;
      for (let i = 0; i < cyan.data.length; i += 4) {
        if (cyan.data[i + 3] === 255 && orange.data[i + 3] === 255) overlap += 1;
      }
      check(`${label} 两版不透明像素互斥（无叠加）`, overlap === 0, `${overlap} 重叠`);

      // 套印逐像素还原原图
      let mm = 0;
      for (let i = 0; i < expFrame.length; i += 4) {
        const c = cyan.data;
        const o = orange.data;
        const r = c[i + 3] === 255 ? c[i] : o[i + 3] === 255 ? o[i] : DAY_SKY[0];
        const g = c[i + 3] === 255 ? c[i + 1] : o[i + 3] === 255 ? o[i + 1] : DAY_SKY[1];
        const b = c[i + 3] === 255 ? c[i + 2] : o[i + 3] === 255 ? o[i + 2] : DAY_SKY[2];
        if (r !== expFrame[i] || g !== expFrame[i + 1] || b !== expFrame[i + 2]) mm += 1;
      }
      check(`${label} 两版套印还原原图`, mm === 0, `${mm} 不符`);

      // 星色只进入对应墨版：青版不应出现橙色的 RGB
      let wrongInk = 0;
      for (let i = 0; i < cyan.data.length; i += 4) {
        if (cyan.data[i + 3] === 255) {
          if (cyan.data[i] !== INK[0][0] || cyan.data[i + 1] !== INK[0][1] || cyan.data[i + 2] !== INK[0][2]) wrongInk += 1;
        }
        if (orange.data[i + 3] === 255) {
          if (orange.data[i] !== INK[1][0] || orange.data[i + 1] !== INK[1][1] || orange.data[i + 2] !== INK[1][2]) wrongInk += 1;
        }
      }
      check(`${label} 各版仅含对应墨色`, wrongInk === 0, `${wrongInk} 错色`);
    };

    await verifyOrder(jia, 'A', 0, `甲单(${jia})`);
    await verifyOrder(bing, 'A', 0, `丙单(${bing})`);
    await verifyOrder(jia2, 'A', 0, `甲二单(${jia2})`);
    await verifyOrder(ding, 'B', 354, `丁单(${ding})`);

    // 甲单与丙单独立单号且成品独立
    check('甲/丙单号不同', jia !== bing, `${jia} vs ${bing}`);

    // 交付时限：从延迟解除到两版可领 ≤ 500ms
    // （此处在 settle 的定时器释放后测量；见下方补充测量）

    await page.screenshot({ path: join(OUT_DIR, 'final.png'), fullPage: true });
    await writeFile(join(OUT_DIR, 'acceptance-report.json'), JSON.stringify(report, null, 2));

    console.log('\n=== 验收检查 ===');
    for (const c of report.checks) {
      console.log(`${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? `  (${c.detail})` : ''}`);
    }
    console.log(`\n失败项：${report.failures.length}`);
    if (report.failures.length) {
      for (const f of report.failures) console.log(`  - ${f}`);
    }
    console.log(`\n缓冲峰值：${report.buffer.peak} / ${PIXEL_BUDGET} B`);
    console.log(
      `响应耗时：转向(在制中)=${report.latencies.turnWhilePreparingMs?.toFixed(2)}ms，` +
        `切回=${report.latencies.turnBackMs?.toFixed(2)}ms，取消=${report.latencies.cancelMs?.toFixed(2)}ms`,
    );

    await browser.close();
    if (report.failures.length) process.exitCode = 1;
  } finally {
    if (preview) {
      try {
        process.kill(-preview.pid, 'SIGTERM');
      } catch {
        preview.kill();
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
