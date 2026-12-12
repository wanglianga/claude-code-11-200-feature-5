// 应用装配：唯一可见画布 + 分色台 + 面向本地验收的只读/可驱动 API。
import { loadAllCatalogs } from './catalog';
import { DisplayController } from './display';
import { ColorStation } from './station';
import type { Edition, Plate } from './geometry';

export const display = new DisplayController();
export const station = new ColorStation(
  new Worker(new URL('./eng/plate-worker.ts', import.meta.url), {
    type: 'module',
  }),
);

export interface InteractionLog {
  kind: 'turn' | 'accept' | 'cancel' | 'delay' | 'release';
  at: number;
  detail: string;
  latencyMs?: number;
}

const interactionLog: InteractionLog[] = [];

export function recordInteraction(entry: InteractionLog): void {
  interactionLog.push(entry);
  if (interactionLog.length > 200) interactionLog.shift();
}

export function getInteractionLog(): InteractionLog[] {
  return [...interactionLog];
}

let booted = false;

export async function boot(): Promise<void> {
  if (booted) return;
  const catalogs = await loadAllCatalogs();
  display.setCatalogs(catalogs);
  booted = true;
}

/** 转向：同步落笔，记录发起→可见的响应耗时。 */
export function turn(edition: Edition, bearing: number): number {
  const startedAt = performance.now();
  display.show(edition, bearing);
  const latency = performance.now() - startedAt;
  recordInteraction({
    kind: 'turn',
    at: startedAt,
    detail: `→ ${edition}@${bearing}°（呈现#${display.renderSeq}）`,
    latencyMs: latency,
  });
  return latency;
}

/** 接单：锁定当前已呈现画面，标签可选（甲/乙/丙…）。 */
export function acceptOrder(label = ''): string {
  const order = station.accept(display.snapshot(), label);
  recordInteraction({
    kind: 'accept',
    at: order.createdAt,
    detail: `接单 ${order.id}（${order.edition}@${order.bearing}° 呈现#${order.renderSeq}）`,
  });
  return order.id;
}

export function cancelOrder(id: string, reason = '用户取消'): number {
  const startedAt = performance.now();
  station.cancel(id, reason);
  const latency = performance.now() - startedAt;
  recordInteraction({ kind: 'cancel', at: startedAt, detail: `取消 ${id}`, latencyMs: latency });
  return latency;
}

export function delayPlate(id: string, plate: Plate, ms: number): void {
  station.delayPlate(id, plate, ms);
  recordInteraction({
    kind: 'delay',
    at: performance.now(),
    detail: `${id} ${plate === 0 ? '青' : '橙'}版延迟 ${ms}ms`,
  });
}

export function releasePlate(id: string, plate: Plate): void {
  station.releasePlate(id, plate);
  recordInteraction({
    kind: 'release',
    at: performance.now(),
    detail: `${id} ${plate === 0 ? '青' : '橙'}版立即放行`,
  });
}

interface AcceptanceApi {
  booted: () => boolean;
  turn: (edition: Edition, bearing: number) => number;
  accept: (label?: string) => string;
  cancel: (id: string, reason?: string) => number;
  delay: (id: string, plate: Plate, ms: number) => void;
  release: (id: string, plate: Plate) => void;
  snapshot: () => ReturnType<ColorStation['getSnapshot']>;
  displaySnapshot: () => ReturnType<DisplayController['snapshot']>;
  readPixels: () => number[];
  plateBase64: (id: string, plate: Plate) => string | null;
  interactionLog: () => InteractionLog[];
  resetPeak: () => void;
}

declare global {
  interface Window {
    __sky?: AcceptanceApi;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function installAcceptanceApi(): void {
  window.__sky = {
    booted: () => booted,
    turn,
    accept: acceptOrder,
    cancel: cancelOrder,
    delay: delayPlate,
    release: releasePlate,
    snapshot: () => station.getSnapshot(),
    displaySnapshot: () => display.snapshot(),
    readPixels: () => Array.from(display.readPixels()),
    plateBase64: (id, plate) => {
      const bytes = station.getPlateBytes(id, plate);
      return bytes ? bytesToBase64(bytes) : null;
    },
    interactionLog: getInteractionLog,
    resetPeak: () => station.resetPeak(),
  };
}
