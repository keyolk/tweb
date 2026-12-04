// A PNG encoder for the gfx worker, so a remote pane's whole frame is encoded off the main thread.
//
// A remote pane cannot take raw pixels (`t=f`/`t=s` name a file or a shared-memory object on THIS
// machine), so its frames go inline as PNG. `NativeImage.toPNG()` is synchronous and runs on the
// Electron main thread: measured 400ms p50 for a 2560x1312 frame on a loaded warren workspace,
// which capped the pane near 2.5fps and froze input for as long. Here the main thread pays only
// `toBitmap()` (a copy) and this file, run in the worker, does the rest.
//
// `halve` averages each 2x2 block into one pixel first. The terminal scales the image into the
// pane's cell box anyway (`c=`/`r=`), so a half-size frame fills the same cells at a quarter of
// the encode and the bytes, a little softer.
//
// Filter: Sub (1) on every row, against the per-row adaptive choice a full encoder makes. On
// pages it lands within a few percent of adaptive at a fraction of the cost — measured in
// png-encode.test.cjs's companion bench numbers in the commit that added this file.

const { deflateSync } = require("node:zlib");

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable = null;
function crc32(buffers) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (const buffer of buffers) {
    for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32([head.subarray(4), data]), 0);
  return [head, data, tail];
}

// BGRA (Chromium's bitmap order on every platform the engine runs on) to RGB scanlines, each led
// by its filter byte. Alpha is dropped: a page frame is opaque, and the transparent-tab case never
// reaches here (it is drawn locally). Three channels are a quarter fewer bytes to deflate.
function scanlines(bgra, width, height, halve) {
  const outWidth = halve ? width >> 1 : width;
  const outHeight = halve ? height >> 1 : height;
  const stride = outWidth * 3 + 1;
  const out = Buffer.allocUnsafe(stride * outHeight);
  const rowBytes = width * 4;
  for (let y = 0; y < outHeight; y += 1) {
    const row = y * stride;
    out[row] = 1; // Sub
    let prevR = 0;
    let prevG = 0;
    let prevB = 0;
    if (halve) {
      const top = y * 2 * rowBytes;
      const bottom = top + rowBytes;
      for (let x = 0; x < outWidth; x += 1) {
        const a = top + x * 8;
        const b = bottom + x * 8;
        const blue = (bgra[a] + bgra[a + 4] + bgra[b] + bgra[b + 4] + 2) >> 2;
        const green = (bgra[a + 1] + bgra[a + 5] + bgra[b + 1] + bgra[b + 5] + 2) >> 2;
        const red = (bgra[a + 2] + bgra[a + 6] + bgra[b + 2] + bgra[b + 6] + 2) >> 2;
        const o = row + 1 + x * 3;
        out[o] = (red - prevR) & 0xff;
        out[o + 1] = (green - prevG) & 0xff;
        out[o + 2] = (blue - prevB) & 0xff;
        prevR = red;
        prevG = green;
        prevB = blue;
      }
    } else {
      const src = y * rowBytes;
      for (let x = 0; x < outWidth; x += 1) {
        const p = src + x * 4;
        const red = bgra[p + 2];
        const green = bgra[p + 1];
        const blue = bgra[p];
        const o = row + 1 + x * 3;
        out[o] = (red - prevR) & 0xff;
        out[o + 1] = (green - prevG) & 0xff;
        out[o + 2] = (blue - prevB) & 0xff;
        prevR = red;
        prevG = green;
        prevB = blue;
      }
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

/**
 * Encode a BGRA bitmap as an RGB PNG.
 * @returns {{ png: Buffer, width: number, height: number }}
 */
function encodePng(bgra, width, height, { halve = false, level = 3 } = {}) {
  if (bgra.length < width * height * 4) throw new Error(`bitmap of ${bgra.length} bytes is smaller than ${width}x${height}`);
  const lines = scanlines(bgra, width, height, halve && width >= 2 && height >= 2);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(lines.width, 0);
  header.writeUInt32BE(lines.height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  // compression, filter method, interlace: all 0
  const idat = deflateSync(lines.data, { level });
  const png = Buffer.concat([
    SIGNATURE,
    ...chunk("IHDR", header),
    ...chunk("IDAT", idat),
    ...chunk("IEND", Buffer.alloc(0)),
  ]);
  return { png, width: lines.width, height: lines.height };
}

module.exports = { encodePng, crc32 };
