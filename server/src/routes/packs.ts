import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { MapPackMetaSchema } from "@beacon/shared";
import { asyncHandler } from "../http.js";

/**
 * Offline map pack distribution.
 *
 * Packs live in `server/public/packs/` as `.bmap` archives. The registry
 * endpoint serves metadata (with SHA-256 for integrity verification); the
 * download endpoint streams the archive with an ETag so interrupted
 * downloads can resume via HTTP Range requests.
 */

export const packs = Router();

const PACKS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/packs");

type PackEntry = { meta: ReturnType<typeof MapPackMetaSchema.parse>; file: string };

function listPacks(): PackEntry[] {
  if (!fs.existsSync(PACKS_DIR)) return [];
  const out: PackEntry[] = [];
  for (const file of fs
    .readdirSync(PACKS_DIR)
    .filter((f) => f.endsWith(".bmap"))
    .sort()) {
    try {
      const bytes = fs.readFileSync(path.join(PACKS_DIR, file));
      const pack = JSON.parse(bytes.toString("utf8")) as {
        meta?: Record<string, unknown>;
        layers?: unknown;
        style?: unknown;
        graph?: unknown;
        search?: unknown;
      };
      if (!pack.meta) continue;
      const meta = MapPackMetaSchema.parse({
        ...pack.meta,
        sizeBytes: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      });
      out.push({ meta, file });
    } catch {
      // corrupt pack on disk — skip it, do not serve broken archives
    }
  }
  return out;
}

packs.get(
  "/",
  asyncHandler(async (_req, res) => {
    const entries = listPacks().map((e) => ({
      ...e.meta,
      url: `/api/packs/${e.meta.packId}/download`,
    }));
    res.json({ packs: entries });
  }),
);

packs.get(
  "/:packId/download",
  asyncHandler(async (req, res) => {
    const entry = listPacks().find((e) => e.meta.packId === req.params.packId);
    if (!entry) return res.status(404).json({ error: "pack not found" });
    const file = path.join(PACKS_DIR, entry.file);
    const stat = fs.statSync(file);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("ETag", `"${entry.meta.sha256}"`);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Length", String(stat.size));
    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
        if (start >= stat.size || start > end) {
          res.status(416).setHeader("Content-Range", `bytes */${stat.size}`);
          res.end();
          return;
        }
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
        res.setHeader("Content-Length", String(end - start + 1));
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
    }
    fs.createReadStream(file).pipe(res);
  }),
);

void crypto;
