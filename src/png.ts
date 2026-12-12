// 把“已锁定的画面”压成一张 240×120 透明 PNG。
// 像素一律用 1 字节索引图（0=空，1=青，2=橙）表达，避免额外整幅 RGBA 缓冲；
// PNG 编码逐行写入 CompressionStream，只在内存里保留一行暂存。
import { HEIGHT, INK, WIDTH } from './geometry';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc);
  return out;
}

const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/**
 * 索引图：长 WIDTH*HEIGHT，值 0 空、1 青、2 橙。
 * 由锁定画面按编号升序落笔得到，因此重叠处归最后（最大编号）落笔者。
 */
export type IndexMap = Uint8Array;

/**
 * 用索引图生成某个墨版的透明 PNG。
 * 只有属于本版的像素写入墨色（alpha 255）；其余（背景/被遮挡/他色）一律透明。
 * 逐行喂入流式 deflate，峰值只多一行暂存与压缩过程的碎片。
 */
export async function encodePlate(
  indexMap: IndexMap,
  plate: 0 | 1,
): Promise<Uint8Array> {
  const [r, g, b] = hexToRgb(INK[plate]);
  const want = plate + 1;
  const rowBytes = new Uint8Array(WIDTH * 4 + 1); // 过滤器 0 + 一行 RGBA

  const compression = new CompressionStream('deflate');
  const writer = compression.writable.getWriter();
  const reader = compression.readable.getReader();

  const parts: Uint8Array[] = [];
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  })();

  for (let y = 0; y < HEIGHT; y += 1) {
    rowBytes[0] = 0; // filter: None
    const base = y * WIDTH;
    for (let x = 0; x < WIDTH; x += 1) {
      const p = 1 + x * 4;
      if (indexMap[base + x] === want) {
        rowBytes[p] = r;
        rowBytes[p + 1] = g;
        rowBytes[p + 2] = b;
        rowBytes[p + 3] = 255;
      } else {
        rowBytes[p] = 0;
        rowBytes[p + 1] = 0;
        rowBytes[p + 2] = 0;
        rowBytes[p + 3] = 0;
      }
    }
    await writer.write(rowBytes);
  }
  await writer.close();
  await pump;

  const idat = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    idat.set(part, offset);
    offset += part.length;
  }

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, WIDTH);
  view.setUint32(4, HEIGHT);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let at = 0;
  for (const part of chunks) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}
