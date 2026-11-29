import crypto from "node:crypto";

/** Verify the SHA-256 of a downloaded map-pack archive. */
export async function verifyPackHash(bytes: ArrayBuffer, expected: string): Promise<boolean> {
  const digest = crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  return digest === expected;
}
