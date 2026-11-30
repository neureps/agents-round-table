// 앱 아이콘 PNG 생성기(의존성 없음): 사이드바 로고(◉, #dfae68)를 사이드바 배경(#352519) 위에 그린다.
// 사용: node scripts/dev/make-icons.mjs [출력 폴더=public]
// 만드는 파일: icon-192.png, icon-512.png(일반), icon-maskable-512.png(안전 영역 안에 로고), apple-touch-icon.png(180, 둥근 모서리 없음 — iOS가 자른다).
// 같은 입력이면 같은 바이트가 나온다(결정적). 결과 PNG는 저장소에 올려 두고, 로고 색을 바꿀 때만 다시 만든다.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const BACKGROUND = [0x35, 0x25, 0x19], MARK = [0xdf, 0xae, 0x68];

// 부호 있는 거리로 가장자리를 부드럽게 칠한 고리(바깥 반지름 R, 두께 T)와 가운데 원(반지름 r). 값은 로고 비율(◉)에 맞춘다.
function pixel(x, y, size, scale) {
  const c = size / 2, d = Math.hypot(x + 0.5 - c, y + 0.5 - c), unit = size * scale;
  const outer = unit * 0.40, thickness = unit * 0.075, dot = unit * 0.20;
  const cover = (edge, inside) => Math.min(1, Math.max(0, inside ? edge - d + 0.5 : d - edge + 0.5));
  const ring = Math.min(cover(outer, true), cover(outer - thickness, false));
  const middle = cover(dot, true);
  const t = Math.max(ring, middle);
  return MARK.map((m, i) => Math.round(BACKGROUND[i] + (m - BACKGROUND[i]) * t));
}
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8), tail = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
// 필터 바이트(0)가 붙은 원본 픽셀 줄들. 압축 결과는 Node의 zlib 버전에 따라 바이트가 다를 수 있으므로 비교는 이 값으로 한다.
export function raw(size, scale = 1) {
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    rows[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) Buffer.from(pixel(x, y, size, scale)).copy(rows, y * (size * 3 + 1) + 1 + x * 3);
  }
  return rows;
}
export function png(size, scale = 1) {
  const rows = raw(size, scale);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);      // 8비트 RGB, 필터 0
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const SHAPES = [['icon-192', 192, 1], ['icon-512', 512, 1], ['icon-maskable-512', 512, 0.78], ['apple-touch-icon', 180, 1]];
export const ICONS = SHAPES.flatMap(([name,size,scale])=>[[`${name}.png`,size,scale],[`${name}-v2.png`,size,scale]]);

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = path.resolve(process.argv[2] || 'public');
  await mkdir(out, { recursive: true });
  for (const [name, size, scale] of ICONS) await writeFile(path.join(out, name), png(size, scale));
  console.log(`wrote ${ICONS.map(([name]) => name).join(', ')} to ${out}`);
}
