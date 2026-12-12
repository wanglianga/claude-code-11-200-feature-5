// 星表装载：A/B 两版随 public/sky 发布。进入页面按“无缓存”抓取一次，
// 之后转向都走内存；验收在 Chromium 禁用 HTTP 缓存复核换版。
import type { Edition, Star } from './geometry';

const store = new Map<Edition, Star[]>();

export async function loadCatalog(edition: Edition): Promise<Star[]> {
  const cached = store.get(edition);
  if (cached) return cached;
  const response = await fetch(`${import.meta.env.BASE_URL}sky/${edition}.json`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`星表 ${edition} 无法读取：${response.status}`);
  }
  const rows = (await response.json()) as Star[];
  store.set(edition, rows);
  return rows;
}

export async function loadAllCatalogs(): Promise<Record<Edition, Star[]>> {
  const [a, b] = await Promise.all([loadCatalog('A'), loadCatalog('B')]);
  return { A: a, B: b };
}
