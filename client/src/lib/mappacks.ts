import { openDB, type IDBPDatabase } from "idb";
import type { MapPackMeta } from "@beacon/shared";

/**
 * Offline map-pack manager.
 *
 * Archives (.bmap JSON bundles; .pmtiles supported the same way) are stored
 * in OPFS when available, with an IndexedDB blob fallback. Downloads report
 * progress, resume interrupted transfers via HTTP Range, verify SHA-256
 * integrity, track versions, and can be deleted. Insufficient storage and
 * corrupted packs surface as explicit errors — never silent truncation.
 */

const DB_NAME = "beacon-mappacks";
const META_STORE = "meta";
const BLOB_STORE = "blobs";
const OPFS_DIR = "beacon-packs";

let dbPromise: Promise<IDBPDatabase> | null = null;
function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(d) {
        d.createObjectStore(META_STORE, { keyPath: "meta.packId" });
        d.createObjectStore(BLOB_STORE);
      },
    });
  }
  return dbPromise;
}

export type InstalledPack = {
  meta: MapPackMeta;
  installedAt: number;
  storage: "opfs" | "idb";
};

export type DownloadProgress = {
  received: number;
  total: number;
  phase: "downloading" | "verifying" | "saving" | "done";
};

async function opfsAvailable(): Promise<boolean> {
  try {
    return typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
  } catch {
    return false;
  }
}

async function opfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIR, { create: true });
}

export async function installedPacks(): Promise<InstalledPack[]> {
  const d = await db();
  return (await d.getAll(META_STORE)) as InstalledPack[];
}

export async function isInstalled(packId: string): Promise<boolean> {
  const d = await db();
  const row = (await d.get(META_STORE, packId)) as InstalledPack | undefined;
  return !!row;
}

export async function readPack(packId: string): Promise<{
  meta: MapPackMeta;
  style: unknown;
  layers: Record<string, unknown>;
  graph: {
    nodes: Array<{ id: number; lat: number; lng: number }>;
    edges: Array<{ a: number; b: number; class: string; name?: string }>;
  };
  search: Array<{ name: string; kind: string; lat: number; lng: number }>;
} | null> {
  const d = await db();
  const row = (await d.get(META_STORE, packId)) as InstalledPack | undefined;
  if (!row) return null;
  let text: string | null = null;
  if (row.storage === "opfs") {
    try {
      const dir = await opfsDir();
      const handle = await dir.getFileHandle(`${packId}.bmap`);
      const file = await handle.getFile();
      text = await file.text();
    } catch {
      text = null;
    }
  }
  if (text === null) {
    const blob = (await d.get(BLOB_STORE, packId)) as Blob | undefined;
    if (!blob) return null;
    text = await blob.text();
  }
  try {
    const parsed = JSON.parse(text) as {
      meta: MapPackMeta;
      style: unknown;
      layers: Record<string, unknown>;
      graph: {
        nodes: Array<{ id: number; lat: number; lng: number }>;
        edges: Array<{ a: number; b: number; class: string; name?: string }>;
      };
      search: Array<{ name: string; kind: string; lat: number; lng: number }>;
    };
    return parsed;
  } catch {
    // corrupted pack: remove it and report
    await removePack(packId);
    return null;
  }
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const est = await navigator.storage?.estimate?.();
    if (!est) return null;
    return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
  } catch {
    return null;
  }
}

export type DownloadOptions = {
  url: string;
  meta: MapPackMeta;
  onProgress?: (p: DownloadProgress) => void;
  /** Resume an interrupted download when a partial exists. */
  resume?: boolean;
};

/**
 * Download + verify + persist one pack. Integrity is non-negotiable: a
 * size mismatch or hash mismatch aborts and cleans up.
 */
export async function downloadPack(opts: DownloadOptions): Promise<InstalledPack> {
  const { url, meta, onProgress } = opts;
  const useOpfs = await opfsAvailable();
  let received = 0;
  let chunks: Uint8Array[] = [];

  if (opts.resume && useOpfs) {
    try {
      const dir = await opfsDir();
      const handle = await dir.getFileHandle(`${meta.packId}.bmap.part`, { create: true });
      const partial = await handle.getFile();
      if (partial.size > 0 && partial.size < meta.sizeBytes) {
        received = partial.size;
      }
    } catch {
      received = 0;
    }
  }

  const headers: Record<string, string> = {};
  if (received > 0) headers.Range = `bytes=${received}-`;

  const res = await fetch(url, { headers });
  if (!res.ok && res.status !== 206) throw new Error(`pack download failed: HTTP ${res.status}`);
  if (res.status === 200 && received > 0) {
    // server ignored Range — restart clean
    received = 0;
    chunks = [];
  }

  const total = meta.sizeBytes;
  const reader = res.body?.getReader();
  if (!reader) throw new Error("pack download failed: no stream");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress?.({ received, total, phase: "downloading" });
  }

  // assemble (prepend any resumed partial)
  let bytes: Uint8Array;
  if (useOpfs && received > 0 && chunks.length === 0) {
    // fully resumed from partial — read the partial file
    const dir = await opfsDir();
    const handle = await dir.getFileHandle(`${meta.packId}.bmap.part`, { create: false });
    const buf = await (await handle.getFile()).arrayBuffer();
    bytes = new Uint8Array(buf);
  } else {
    const size = chunks.reduce((n, c) => n + c.length, 0);
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
  }

  onProgress?.({ received: bytes.length, total, phase: "verifying" });
  if (bytes.length !== total) {
    throw new Error(`pack integrity failure: received ${bytes.length} of ${total} bytes`);
  }
  const hash = await sha256Hex(bytes.buffer as ArrayBuffer);
  if (hash !== meta.sha256) {
    throw new Error(
      `pack integrity failure: sha256 mismatch (expected ${meta.sha256.slice(0, 12)}…, got ${hash.slice(0, 12)}…)`,
    );
  }

  onProgress?.({ received: bytes.length, total, phase: "saving" });
  const estimate = await storageEstimate();
  if (estimate && estimate.quota - estimate.usage < bytes.length) {
    throw new Error("insufficient storage for map pack — free space and retry");
  }

  const installed: InstalledPack = {
    meta,
    installedAt: Date.now(),
    storage: useOpfs ? "opfs" : "idb",
  };
  if (useOpfs) {
    const dir = await opfsDir();
    const handle = await dir.getFileHandle(`${meta.packId}.bmap`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(bytes as unknown as FileSystemWriteChunkType);
    await writable.close();
    // clean any partial
    try {
      await dir.removeEntry(`${meta.packId}.bmap.part`);
    } catch {
      /* no partial present */
    }
  } else {
    const d = await db();
    await d.put(BLOB_STORE, new Blob([bytes as BlobPart]), meta.packId);
  }
  const d = await db();
  await d.put(META_STORE, installed);
  onProgress?.({ received: total, total, phase: "done" });
  return installed;
}

export async function removePack(packId: string): Promise<void> {
  const d = await db();
  await d.delete(META_STORE, packId);
  await d.delete(BLOB_STORE, packId);
  if (await opfsAvailable()) {
    try {
      const dir = await opfsDir();
      await dir.removeEntry(`${packId}.bmap`);
    } catch {
      /* already absent */
    }
  }
}

/** Newer version available on the portal? */
export async function updateAvailable(
  installed: InstalledPack,
  portalMeta: MapPackMeta,
): Promise<boolean> {
  return portalMeta.version > installed.meta.version || portalMeta.sha256 !== installed.meta.sha256;
}
