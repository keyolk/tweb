"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const zlib = require("node:zlib");
const { encodePng, crc32 } = require("./png-encode.cjs");
const { frameCommands } = require("./gfx-worker.cjs");

// Reads back what encodePng wrote: chunk CRCs checked, every filter type undone, so the test
// does not assume the filter the encoder happened to pick.
function decode(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let offset = 8;
  let width;
  let height;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(png.readUInt32BE(offset + 8 + length), crc32([type, data]), `${type} crc`);
    if (type.toString() === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.deepEqual([...data.subarray(8)], [8, 2, 0, 0, 0]);
    }
    if (type.toString() === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const rgb = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i += 1) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= 3 ? rgb[y * stride + i - 3] : 0;
      const b = y > 0 ? rgb[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= 3 ? rgb[(y - 1) * stride + i - 3] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
        ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      rgb[y * stride + i] = (x + [0, a, b, (a + b) >> 1, paeth][filter]) & 0xff;
    }
  }
  return { width, height, rgb };
}

function bitmap(width, height, pixel) {
  const bgra = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixel(x, y);
      bgra.set([b, g, r, 255], (y * width + x) * 4);
    }
  }
  return bgra;
}

test("a BGRA bitmap comes back as the same RGB pixels", () => {
  const pixel = (x, y) => [(x * 37) & 0xff, (y * 91) & 0xff, (x * y) & 0xff];
  const out = encodePng(bitmap(7, 5, pixel), 7, 5);
  const back = decode(out.png);
  assert.deepEqual([back.width, back.height, out.width, out.height], [7, 5, 7, 5]);
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 7; x += 1) {
      assert.deepEqual([...back.rgb.subarray((y * 7 + x) * 3, (y * 7 + x) * 3 + 3)], pixel(x, y), `${x},${y}`);
    }
  }
});

test("halving averages each 2x2 block and drops an odd last row and column", () => {
  // Block (0,0) holds 0, 10, 20, 30 in red: average 15. Green is the block's x index.
  const pixel = (x, y) => [(x % 2) * 10 + (y % 2) * 20, (x >> 1) * 40, 200];
  const out = encodePng(bitmap(5, 3, pixel), 5, 3, { halve: true });
  const back = decode(out.png);
  assert.deepEqual([back.width, back.height], [2, 1]);
  assert.deepEqual([...back.rgb], [15, 0, 200, 15, 40, 200]);
});

test("the gfx worker encodes a bgra frame and says how", () => {
  const width = 64;
  const height = 32;
  const pixels = bitmap(width, height, (x, y) => [x * 4, y * 8, 128]);
  const commands = frameCommands({
    header: "a=T,i=42,C=1,c=80,r=24,f=100", transport: "direct", format: "bgra", width, height, halve: true,
    buffer: pixels.buffer, byteOffset: pixels.byteOffset, byteLength: pixels.byteLength,
  });
  assert.match(commands[0].header, /^a=T,i=42,C=1,c=80,r=24,f=100,t=d,q=2/);
  const png = Buffer.from(commands.map((command) => command.payload).join(""), "base64");
  const back = decode(png);
  assert.deepEqual([back.width, back.height], [32, 16]);
});

test("a bitmap shorter than its size is refused rather than read past", () => {
  assert.throws(() => encodePng(Buffer.alloc(10), 4, 4), /smaller than 4x4/);
});
