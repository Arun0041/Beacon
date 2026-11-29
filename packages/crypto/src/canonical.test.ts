import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/index.js";

describe("canonical serialization (RFC 8785-style canonical JSON)", () => {
  it("is key-order independent (signatures verify across reordering)", () => {
    const a = canonicalJson({ b: 1, a: 2, nested: { y: 1, x: 2 } });
    const b = canonicalJson({ a: 2, b: 1, nested: { x: 2, y: 1 } });
    expect(a).toBe(b);
  });

  it("serializes arrays order-preservingly and escapes strings deterministically", () => {
    const s = canonicalJson({ list: ["b", "a"], text: 'quote"backslash\\new\n' });
    expect(s).toBe('{"list":["b","a"],"text":"quote\\"backslash\\\\new\\n"}');
  });

  it("handles unicode consistently (not raw surrogate-split)", () => {
    const s = canonicalJson({ city: "ਪੰਜਾਬ" });
    expect(JSON.parse(s).city).toBe("ਪੰਜਾਬ");
    // canonical form is stable across stringify implementations
    expect(canonicalJson(JSON.parse(s))).toBe(s);
  });

  it("rejects non-finite numbers (canonical JSON has no NaN/Infinity)", () => {
    expect(() => canonicalJson({ x: Number.NaN })).toThrow();
  });
});
