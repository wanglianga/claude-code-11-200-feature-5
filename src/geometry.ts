// 单幅星图的统一几何定义：环上经度、240×120 原生画布、7×7 方块与双色墨。
// 放映台出画与分色台制版共用同一套投影，保证“按下时已呈现的画面”与成品一致。

export const WIDTH = 240; // 原生像素宽（图全宽对应 60 度）
export const HEIGHT = 120; // 原生像素高
export const WORLD = 1440; // 360 度 × 每度 4 列
export const HALF_WORLD = WORLD / 2;
export const COLUMNS_PER_DEGREE = 4;
export const BOX_RADIUS = 3; // 半边长，7 = 2*3+1
export const BOX_SIZE = BOX_RADIUS * 2 + 1;

export const DAY_SKY = '#0b1328'; // 背景
export const INK = ['#64e5e0', '#f8b640'] as const; // 0 青、1 橙

export type Edition = 'A' | 'B';
export type Plate = 0 | 1; // 0 青版、1 橙版

export interface Star {
  id: number;
  longitude: number; // 环上列坐标，0..1439
  height: number; // 幕布 y，0..119
  ink: 0 | 1;
}

/** 画面上的一颗星：方块中心与墨色。 */
export interface Point {
  id: number;
  x: number;
  y: number;
  ink: 0 | 1;
}

/** 环上最短有向差，结果落在 [-720, 720)。 */
export function wrapDelta(dx: number): number {
  return ((((dx + WORLD + HALF_WORLD) % WORLD) + WORLD) % WORLD) - HALF_WORLD;
}

/**
 * 按中心朝向把星表投影到 240×120 画面。
 * 中心 dx 落在 [-120, 120) 才进入画面（左边含、右边为下一窗起点），
 * 与放映台出画完全一致。返回按编号升序排列，便于“较大编号盖上面”。
 */
export function projectStars(stars: readonly Star[], bearing: number): Point[] {
  const origin = bearing * COLUMNS_PER_DEGREE;
  const out: Point[] = [];
  for (const star of stars) {
    const delta = wrapDelta(star.longitude - origin);
    if (delta < -WIDTH / 2 || delta >= WIDTH / 2) continue;
    out.push({ id: star.id, x: delta + WIDTH / 2, y: star.height, ink: star.ink });
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}
