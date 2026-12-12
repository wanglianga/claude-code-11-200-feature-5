// 分色台：可并行接单的制版调度。
// - 每单在 press 瞬间锁定当刻“已呈现”的版次、朝向与画面星点（不可再变）。
// - 最多同时 3 单在制；工人逐一编码 PNG，但“交付”可被独立延迟到某一版。
// - 一单的两份成品（青/橙）都真正可下载后才算完成；取消后该单两版永久不可再领。
// - 额外像素缓冲记账：唯一驻留的是 1 字节/像素索引图（由锁定画面重建）；
//   编码完成待领取的 PNG 与唯一可见画布均另计，不进入本账。
import {
  HEIGHT,
  WIDTH,
  type Edition,
  type Plate,
  type Point,
} from './geometry';
import type { IndexMap } from './png';

export type OrderState =
  | 'queued'
  | 'preparing'
  | 'delivering'
  | 'partial'
  | 'completed'
  | 'cancelled';

export interface PlateSlot {
  png: Uint8Array | null;
  url: string | null;
  readyAt: number | null;
  dueAt: number | null; // 允许交付的最早时刻（延迟用）
  handedAt: number | null;
  delayMs: number;
}

export interface Order {
  id: string;
  seq: number;
  label: string;
  edition: Edition;
  bearing: number;
  renderSeq: number;
  points: Point[];
  state: OrderState;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  cancelledAt: number | null;
  cancelReason: string | null;
  plates: [PlateSlot, PlateSlot];
}

export interface BufferLedgerEntry {
  orderId: string;
  liveBytes: number;
  at: number;
  note: string;
}

export interface BufferStat {
  live: number;
  peak: number;
  liveMaps: number;
  budget: number; // 115200
}

export interface LockedSnapshot {
  edition: Edition;
  bearing: number;
  renderSeq: number;
  points: readonly Point[];
}

export interface StationSnapshot {
  orders: Order[];
  active: number;
  maxConcurrent: number;
  buffer: BufferStat;
  ledger: BufferLedgerEntry[];
  log: string[];
}

interface Job {
  order: Order;
  bytes: number;
}

const MAX_CONCURRENT = 3;
const PIXEL_BUDGET = 115200; // 240*120*4

type WorkerIn = { type: 'make'; jobId: string; indexMap: IndexMap };
type WorkerOut =
  | { type: 'started'; jobId: string }
  | { type: 'plate'; jobId: string; plate: Plate; png: Uint8Array }
  | { type: 'release'; jobId: string; indexMap: IndexMap };

export class ColorStation {
  private orders: Order[] = [];
  private counter = 0;
  private active = new Map<string, Job>();
  private timers = new Map<string, number>();
  private worker: Worker;
  private listeners = new Set<() => void>();
  private snapshotCache: StationSnapshot | null = null;

  private liveBytes = 0;
  private liveMaps = 0;
  private peakBytes = 0;
  private ledger: BufferLedgerEntry[] = [];
  private logLines: string[] = [];

  constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (event: MessageEvent<WorkerOut>) =>
      this.handleWorker(event.data);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snapshotCache = null;
    this.listeners.forEach((listener) => listener());
  }

  private note(message: string): void {
    this.logLines.push(`${performance.now().toFixed(1)} ${message}`);
    if (this.logLines.length > 300) this.logLines.shift();
  }

  private account(bytes: number, orderId: string, note: string): void {
    this.liveBytes += bytes;
    if (this.liveBytes > this.peakBytes) this.peakBytes = this.liveBytes;
    this.ledger.push({ orderId, liveBytes: this.liveBytes, at: performance.now(), note });
    if (this.ledger.length > 400) this.ledger.shift();
  }

  private release(bytes: number, orderId: string, note: string): void {
    this.liveBytes = Math.max(0, this.liveBytes - bytes);
    this.ledger.push({ orderId, liveBytes: this.liveBytes, at: performance.now(), note });
    if (this.ledger.length > 400) this.ledger.shift();
  }

  /** 由锁定星点重建 1 字节/像素索引图（大编号后写，覆盖小编号）。 */
  private buildIndexMap(points: readonly Point[]): IndexMap {
    const map = new Uint8Array(WIDTH * HEIGHT);
    for (const point of points) {
      const cx = Math.round(point.x);
      const cy = point.y;
      const value = point.ink + 1;
      for (let dy = -3; dy <= 3; dy += 1) {
        const y = cy + dy;
        if (y < 0 || y >= HEIGHT) continue;
        const rowBase = y * WIDTH;
        for (let dx = -3; dx <= 3; dx += 1) {
          const x = cx + dx;
          if (x < 0 || x >= WIDTH) continue;
          map[rowBase + x] = value;
        }
      }
    }
    return map;
  }

  accept(snapshot: LockedSnapshot, label = '', now = performance.now()): Order {
    this.counter += 1;
    const seq = this.counter;
    const order: Order = {
      id: `ORD-${String(seq).padStart(3, '0')}`,
      seq,
      label,
      edition: snapshot.edition,
      bearing: snapshot.bearing,
      renderSeq: snapshot.renderSeq,
      points: [...snapshot.points],
      state: 'queued',
      createdAt: now,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      cancelReason: null,
      plates: [emptySlot(), emptySlot()],
    };
    this.orders.push(order);
    this.note(
      `接单 ${order.id}${label ? `（${label}）` : ''} 锁定 ${order.edition}@${order.bearing}° 呈现#${order.renderSeq}，${order.points.length} 星`,
    );
    this.pump();
    this.emit();
    return order;
  }

  setLabel(id: string, label: string): void {
    const order = this.find(id);
    if (!order) return;
    order.label = label;
    this.emit();
  }

  private pump(): void {
    while (this.active.size < MAX_CONCURRENT) {
      const next = this.orders.find(
        (order) => order.state === 'queued' && !this.active.has(order.id),
      );
      if (!next) break;
      this.start(next);
    }
  }

  private start(order: Order): void {
    const indexMap = this.buildIndexMap(order.points);
    const bytes = indexMap.byteLength;
    this.account(bytes, order.id, '索引图驻留');
    this.liveMaps += 1;
    this.active.set(order.id, { order, bytes });
    order.state = 'preparing';
    order.startedAt = performance.now();
    this.note(`开工 ${order.id}（${this.active.size}/${MAX_CONCURRENT} 在制）`);
    const message: WorkerIn = { type: 'make', jobId: order.id, indexMap };
    this.worker.postMessage(message, [indexMap.buffer]);
    this.emit();
  }

  private handleWorker(message: WorkerOut): void {
    if (!message || typeof message !== 'object') return;
    const order = this.find(message.jobId);
    if (message.type === 'started') {
      if (order) this.note(`后台制版 ${message.jobId} 已启动`);
      this.emit();
      return;
    }
    if (message.type === 'plate') {
      if (!order) return;
      if (order.state === 'cancelled') return; // 取消后不再让成品“重新出现”
      if (order.plates[message.plate].png) return;
      const slot = order.plates[message.plate];
      slot.png = message.png;
      slot.readyAt = performance.now();
      this.note(
        `${message.jobId} ${plateLabel(message.plate)}编码完成（${message.png.length} B）`,
      );
      this.settle(order);
      this.emit();
      return;
    }
    // release：worker 归还索引图裸像素，主线程立刻丢弃并核销在制占用。
    this.liveMaps = Math.max(0, this.liveMaps - 1);
    const job = this.active.get(message.jobId);
    this.release(job ? job.bytes : WIDTH * HEIGHT, message.jobId, '索引图释放');
    if (job) {
      this.active.delete(message.jobId);
      this.finishIfIdle(job.order);
    }
    this.pump();
    this.emit();
  }

  /** 所有成品都已尽力交付时，如仍缺则按延迟/在制状态归类。 */
  private finishIfIdle(order: Order): void {
    if (order.state === 'cancelled') return;
    this.settle(order);
  }

  /** 重新评估一单两版的交付：无延迟且已编码 → 立即可领；两版齐 → 完成。 */
  private settle(order: Order): void {
    if (order.state === 'cancelled') return;
    const now = performance.now();
    let handed = 0;
    let waiting = 0;
    for (let plate = 0 as Plate; plate < 2; plate = (plate + 1) as Plate) {
      const slot = order.plates[plate];
      if (slot.url) {
        handed += 1;
        continue;
      }
      if (!slot.png) {
        waiting += 1;
        continue;
      }
      if (slot.dueAt !== null && now < slot.dueAt) {
        waiting += 1;
        this.schedule(order, plate, slot.dueAt - now);
        continue;
      }
      this.handOff(order, plate, now);
      handed += 1;
    }
    if (handed === 2) {
      order.state = 'completed';
      if (order.completedAt === null) {
        order.completedAt = now;
        this.note(`交付 ${order.id} 完成：两版均可下载`);
      }
    } else if (handed === 1) {
      order.state = 'partial';
    } else if (order.state !== 'delivering') {
      order.state = 'preparing';
    }
  }

  private handOff(order: Order, plate: Plate, now: number): void {
    const slot = order.plates[plate];
    if (!slot.png || slot.url) return;
    slot.url = URL.createObjectURL(
      new Blob([slot.png as unknown as BlobPart], { type: 'image/png' }),
    );
    slot.handedAt = now;
    const key = `${order.id}:${plate}`;
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.timers.delete(key);
    }
    this.note(`${order.id} ${plateLabel(plate)}可下载（${now.toFixed(1)}）`);
  }

  private schedule(order: Order, plate: Plate, remainingMs: number): void {
    const key = `${order.id}:${plate}`;
    if (this.timers.has(key)) return;
    const timer = window.setTimeout(() => {
      this.timers.delete(key);
      this.settle(order);
      this.emit();
    }, Math.max(0, remainingMs));
    this.timers.set(key, timer);
  }

  /** 把某单指定版推迟到 afterMs 之后才可领取；对已领取的版也会撤回重压。 */
  delayPlate(id: string, plate: Plate, delayMs: number): void {
    const order = this.find(id);
    if (!order || order.state === 'cancelled') return;
    const slot = order.plates[plate];
    const now = performance.now();
    // 若已交付，先撤回链接，保留已编码的 PNG 字节，等延迟到点再由同一路径交接。
    if (slot.url) {
      URL.revokeObjectURL(slot.url);
      slot.url = null;
      slot.handedAt = null;
    }
    slot.delayMs = delayMs;
    slot.dueAt = now + delayMs;
    order.state = 'delivering';
    order.completedAt = null;
    this.note(
      `${id} ${plateLabel(plate)}交付延迟 ${delayMs.toFixed(0)}ms（最早 ${slot.dueAt.toFixed(1)}）`,
    );
    this.settle(order);
    this.emit();
  }

  /** 立即解除某版延迟：若已编码则马上可领。 */
  releasePlate(id: string, plate: Plate): void {
    const order = this.find(id);
    if (!order) return;
    order.plates[plate].dueAt = null;
    this.settle(order);
    this.emit();
  }

  cancel(id: string, reason = '用户取消'): void {
    const order = this.find(id);
    if (!order || order.state === 'cancelled') {
      return;
    }
    order.state = 'cancelled';
    order.cancelledAt = performance.now();
    order.cancelReason = reason;
    for (const slot of order.plates) {
      if (slot.url) {
        URL.revokeObjectURL(slot.url);
        slot.url = null;
      }
      slot.png = null;
      slot.dueAt = null;
    }
    for (const key of [...this.timers.keys()]) {
      if (key.startsWith(`${id}:`)) {
        window.clearTimeout(this.timers.get(key)!);
        this.timers.delete(key);
      }
    }
    // 不在此处删除 active：worker 仍持有该单的索引图，等它发来 release 再释放，
    // 这样并发槽位始终对应“真实存活的像素缓冲”，最坏也只有 3 张索引图同驻。
    this.note(`取消 ${id}：两版永久不可领（${reason}）`);
    this.pump();
    this.emit();
  }

  private find(id: string): Order | undefined {
    return this.orders.find((order) => order.id === id);
  }

  getPlateBytes(id: string, plate: Plate): Uint8Array | null {
    const order = this.find(id);
    return order ? order.plates[plate].png : null;
  }

  resetPeak(): void {
    this.peakBytes = this.liveBytes;
    this.ledger = [];
    this.emit();
  }

  getSnapshot(): StationSnapshot {
    if (!this.snapshotCache) {
      this.snapshotCache = {
        orders: this.orders.map(cloneOrder),
        active: this.active.size,
        maxConcurrent: MAX_CONCURRENT,
        buffer: {
          live: this.liveBytes,
          peak: this.peakBytes,
          liveMaps: this.liveMaps,
          budget: PIXEL_BUDGET,
        },
        ledger: [...this.ledger],
        log: [...this.logLines],
      };
    }
    return this.snapshotCache;
  }
}

function emptySlot(): PlateSlot {
  return { png: null, url: null, readyAt: null, dueAt: null, handedAt: null, delayMs: 0 };
}

function cloneOrder(order: Order): Order {
  return {
    ...order,
    plates: [{ ...order.plates[0] }, { ...order.plates[1] }],
  };
}

export function plateLabel(plate: Plate): string {
  return plate === 0 ? '青版' : '橙版';
}
