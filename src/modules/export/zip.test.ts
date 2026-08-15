import { describe, expect, it } from "vitest";
import { buildZip, crc32, readZip, ZipReadError } from "./zip";

describe("crc32", () => {
  it("matches the well-known CRC-32 of \"123456789\"", () => {
    // Canonical CRC-32 check value (ISO 3309), used across every CRC-32
    // implementation's test suite.
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });

  it("is 0 for an empty buffer", () => {
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });
});

describe("buildZip / readZip round trip", () => {
  it("round-trips a single small text entry byte-for-byte", () => {
    const entries = [{ name: "hello.txt", data: Buffer.from("hello world\n", "utf-8") }];
    const zip = buildZip(entries);
    const read = readZip(zip);
    expect(read).toHaveLength(1);
    expect(read[0]!.name).toBe("hello.txt");
    expect(read[0]!.data.toString("utf-8")).toBe("hello world\n");
  });

  it("round-trips multiple entries, including nested paths and an empty file", () => {
    const entries = [
      { name: "company/company.json", data: Buffer.from(JSON.stringify({ name: "Acme Roofing" })) },
      { name: "customers/customers.csv", data: Buffer.from("id,name\r\n1,Jane Doe\r\n") },
      { name: "media/manifest.json", data: Buffer.from("[]") },
      { name: "empty.txt", data: Buffer.alloc(0) },
    ];
    const zip = buildZip(entries);
    const read = readZip(zip);
    expect(read.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    for (let i = 0; i < entries.length; i += 1) {
      expect(read[i]!.data.equals(entries[i]!.data)).toBe(true);
    }
  });

  it("round-trips binary data (all 256 byte values) and UTF-8 filenames/content", () => {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const entries = [
      { name: "binary.bin", data: binary },
      { name: "unicode/café-résumé.json", data: Buffer.from(JSON.stringify({ note: "roofers ☂ café" }), "utf-8") },
    ];
    const zip = buildZip(entries);
    const read = readZip(zip);
    expect(read[0]!.data.equals(binary)).toBe(true);
    expect(read[1]!.name).toBe("unicode/café-résumé.json");
    expect(JSON.parse(read[1]!.data.toString("utf-8"))).toEqual({ note: "roofers ☂ café" });
  });

  it("round-trips an entry containing commas/quotes/newlines (CSV-shaped content)", () => {
    const csv = 'name,note\r\n"Smith, John","says ""hi""\nline two"\r\n';
    const entries = [{ name: "customers.csv", data: Buffer.from(csv, "utf-8") }];
    const read = readZip(buildZip(entries));
    expect(read[0]!.data.toString("utf-8")).toBe(csv);
  });

  it("produces a valid archive with zero entries", () => {
    const zip = buildZip([]);
    expect(readZip(zip)).toEqual([]);
  });

  it("is deterministic given the same entries and clock", () => {
    const entries = [{ name: "a.txt", data: Buffer.from("a") }];
    const now = new Date("2026-01-01T00:00:00Z");
    expect(buildZip(entries, now).equals(buildZip(entries, now))).toBe(true);
  });
});

describe("readZip error handling", () => {
  it("throws ZipReadError for a non-ZIP buffer", () => {
    expect(() => readZip(Buffer.from("not a zip file"))).toThrow(ZipReadError);
  });
});
