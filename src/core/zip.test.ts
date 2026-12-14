import { describe, expect, it } from "vitest";
import { crc32, createZip } from "./zip";

/** Reads a stored zip back by walking its central directory. */
function readZip(zip: Uint8Array): Array<{ name: string; data: Uint8Array }> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let central = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const files = [];
  for (let index = 0; index < count; index += 1) {
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    const size = view.getUint32(central + 20, true);
    const nameLength = view.getUint16(central + 28, true);
    const local = view.getUint32(central + 42, true);
    const name = decoder.decode(zip.subarray(central + 46, central + 46 + nameLength));
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const start = local + 30 + view.getUint16(local + 26, true);
    const data = zip.subarray(start, start + size);
    expect(crc32(data)).toBe(view.getUint32(central + 16, true));
    files.push({ name, data });
    central += 46 + nameLength;
  }
  return files;
}

describe("createZip", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("hello"))).toBe(0x3610a686);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("stores files that read back unchanged, in order", () => {
    const one = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const two = new Uint8Array(1000).map((_, index) => index % 251);
    const files = readZip(createZip([{ name: "1.png", data: one }, { name: "2.png", data: two }]));
    expect(files.map((file) => file.name)).toEqual(["1.png", "2.png"]);
    expect(Array.from(files[0]!.data)).toEqual(Array.from(one));
    expect(Array.from(files[1]!.data)).toEqual(Array.from(two));
  });

  it("writes a valid empty archive", () => {
    expect(readZip(createZip([]))).toEqual([]);
  });
});
