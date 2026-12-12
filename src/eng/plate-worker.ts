// 后台制版线程：收到“已锁定的索引图”，分别产出青版(0)与橙版(1) PNG。
// 每版编完即把 PNG 转移回主线程；两版都编完后归还索引图裸像素供缓冲核销。
import { encodePlate, type IndexMap } from '../png';
import type { Plate } from '../geometry';

interface MakeRequest {
  type: 'make';
  jobId: string;
  indexMap: IndexMap;
}

const scope = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<MakeRequest>) => void) | null;
};

scope.onmessage = async (event: MessageEvent<MakeRequest>) => {
  const message = event.data;
  if (!message || message.type !== 'make') return;
  const { jobId, indexMap } = message;
  scope.postMessage({ type: 'started', jobId });
  for (const plate of [0, 1] as Plate[]) {
    const png = await encodePlate(indexMap, plate);
    scope.postMessage({ type: 'plate', jobId, plate, png }, [png.buffer]);
  }
  scope.postMessage({ type: 'release', jobId, indexMap }, [indexMap.buffer]);
};
