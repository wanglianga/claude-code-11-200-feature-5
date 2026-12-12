// 放映台：唯一可见的 240×120 画布。
// 转向与换版同步重绘（星表已预载，纯计算+落笔），立即“出画”并置 ready，
// 因此制版在后台 Worker 进行时，主线程仍可 150ms 内完成转向/取消响应。
import {
  BOX_RADIUS,
  BOX_SIZE,
  DAY_SKY,
  HEIGHT,
  INK,
  WIDTH,
  projectStars,
  type Edition,
  type Point,
  type Star,
} from './geometry';

export type { Edition };

export interface VisibleFrame {
  edition: Edition;
  bearing: number;
  /** 自增的呈现序号：每次出画 +1，用于记录“按下时已呈现的画面”。 */
  renderSeq: number;
  /** 该画面最终落笔的星点（已按编号升序），即被锁定的“画面”。 */
  points: readonly Point[];
}

export class DisplayController {
  private ctx: CanvasRenderingContext2D | null = null;
  private catalogs: Record<Edition, readonly Star[]> | null = null;
  private listeners = new Set<() => void>();

  edition: Edition = 'A';
  bearing = 0;
  ready = false;
  renderSeq = 0;
  points: Point[] = [];
  private snapshotCache: VisibleFrame | null = null;

  /** 预载两版星表，随后的转向不再触发网络等待。 */
  setCatalogs(catalogs: Record<Edition, readonly Star[]>): void {
    this.catalogs = catalogs;
  }

  bind(canvas: HTMLCanvasElement): void {
    if (canvas.width !== WIDTH) canvas.width = WIDTH;
    if (canvas.height !== HEIGHT) canvas.height = HEIGHT;
    this.ctx = canvas.getContext('2d', { willReadFrequently: true });
    // 已经有过一帧时（例如 ref 重绑），把当前画面重绘回来，避免被清空。
    if (this.catalogs && this.renderSeq > 0) {
      this.show(this.edition, this.bearing);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snapshotCache = null;
    this.listeners.forEach((listener) => listener());
  }

  /** 当前可见画面的只读快照；press 时用它锁定画面。 */
  snapshot(): VisibleFrame {
    if (!this.snapshotCache) {
      this.snapshotCache = {
        edition: this.edition,
        bearing: this.bearing,
        renderSeq: this.renderSeq,
        points: this.points,
      };
    }
    return this.snapshotCache;
  }

  /**
   * 切到指定版次/朝向，同步落笔到画布，立即置 ready。
   * 返回本次出画的帧；调用方据此获知“已呈现”的时刻。
   */
  show(edition: Edition, bearing: number): VisibleFrame {
    if (!this.ctx || !this.catalogs) {
      throw new Error('放映台尚未就绪');
    }
    const stars = this.catalogs[edition];
    const points = projectStars(stars, bearing);

    const ctx = this.ctx;
    ctx.fillStyle = DAY_SKY;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    // points 已按编号升序，后画者（大编号）覆盖先画者，与成品分色一致。
    for (const point of points) {
      ctx.fillStyle = INK[point.ink];
      ctx.fillRect(
        Math.round(point.x) - BOX_RADIUS,
        point.y - BOX_RADIUS,
        BOX_SIZE,
        BOX_SIZE,
      );
    }

    this.edition = edition;
    this.bearing = bearing;
    this.points = points;
    this.renderSeq += 1;
    this.ready = true;
    this.emit();
    return { edition, bearing, renderSeq: this.renderSeq, points };
  }

  /** 读出当前画布 RGBA，供验收逐像素比对。 */
  readPixels(): Uint8ClampedArray {
    if (!this.ctx) throw new Error('放映台尚未绑定');
    return this.ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
  }
}
