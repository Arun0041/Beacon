import { openDB, type IDBPDatabase } from "idb";
import {
  createIdentity,
  identityFromSeed,
  openSealed,
  seedFromBase64,
  seedToBase64,
  sealToResponder,
  type SignedEnvelope,
} from "@beacon/crypto";
import type { IceCard, SealedIce } from "@beacon/shared";

/**
 * Sealed medical data plumbing.
 *
 * Citizen side: cache the public responder key directory offline and seal the
 * ICE card to up to three active responder keys at SOS time. No keys cached →
 * the SOS is sent WITHOUT medical data (documented graceful degradation).
 *
 * Responder side: the dashboard generates/loads an X25519 keypair in IndexedDB
 * and registers the public half with the portal; sealed envelopes are opened
 * locally — the server never sees plaintext medical information.
 */

const DB_NAME = "beacon-keys";
const STORE = "keys";
const RESPONDER_DIR_KEY = "responder-directory";
const RESPONDER_DIR_FETCHED = "responder-directory-fetched";
const MY_KEYPAIR_KEY = "responder-x25519-seed";
const MAX_SEAL_TARGETS = 3;
const DIRECTORY_TTL_MS = 10 * 60 * 1000;

let dbPromise: Promise<IDBPDatabase> | null = null;
function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(d) {
        d.createObjectStore(STORE);
      },
    });
  }
  return dbPromise;
}

export type ResponderKeyInfo = {
  keyId: string;
  responderUserId: string;
  encryptionPublicKey: string;
  createdAt: number;
  revokedAt: number | null;
};

async function readStored<T>(key: string): Promise<T | undefined> {
  const d = await db();
  return (await d.get(STORE, key)) as T | undefined;
}

async function writeStored(key: string, value: unknown): Promise<void> {
  const d = await db();
  await d.put(STORE, value, key);
}

/** Cached public directory of active responder encryption keys. */
export async function cachedResponderKeys(): Promise<ResponderKeyInfo[]> {
  return (await readStored<ResponderKeyInfo[]>(RESPONDER_DIR_KEY)) ?? [];
}

export async function cacheResponderKeys(keys: ResponderKeyInfo[]): Promise<void> {
  await writeStored(RESPONDER_DIR_KEY, keys);
  await writeStored(RESPONDER_DIR_FETCHED, Date.now());
}

export async function directoryAge(): Promise<number | null> {
  const t = await readStored<number>(RESPONDER_DIR_FETCHED);
  return t === undefined ? null : Date.now() - t;
}

/**
 * Seal the ICE card for responders. Returns empty when no responder key is
 * available — the caller sends a basic SOS without medical information.
 */
export async function sealIceCard(ice: IceCard): Promise<SealedIce[]> {
  const keys = (await cachedResponderKeys()).filter((k) => !k.revokedAt).slice(0, MAX_SEAL_TARGETS);
  if (keys.length === 0) return [];
  const plaintext = JSON.stringify(ice);
  return keys.map((k) => sealToResponder(plaintext, seedFromBase64(k.encryptionPublicKey)));
}

/** Refresh the responder directory from the portal; keeps the cache warm. */
export async function refreshResponderKeys(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl("/api/keys/responders");
    if (!res.ok) return false;
    const body = (await res.json()) as { keys: ResponderKeyInfo[] };
    await cacheResponderKeys(body.keys.filter((k) => !k.revokedAt));
    return true;
  } catch {
    return false;
  }
}

/** Opportunistic refresh: only when the cache is missing or stale. */
export async function ensureResponderKeys(): Promise<ResponderKeyInfo[]> {
  const age = await directoryAge();
  if (age === null || age > DIRECTORY_TTL_MS) await refreshResponderKeys();
  return cachedResponderKeys();
}

/* ---------------- responder dashboard side ---------------- */

export type ResponderKeyPair = {
  keyId: string;
  publicKeyB64: string;
  privateKey: Uint8Array;
  publicKey: Uint8Array;
};

/** Load or create the dashboard's X25519 keypair (IndexedDB-persisted seed). */
export async function responderKeyPair(): Promise<ResponderKeyPair> {
  const stored = await readStored<string>(MY_KEYPAIR_KEY);
  const seed = stored ? seedFromBase64(stored) : undefined;
  const identity = stored ? identityFromSeed(seed!) : createIdentity(seed);
  if (!stored) await writeStored(MY_KEYPAIR_KEY, seedToBase64(identity.seed));
  const publicKeyB64 = seedToBase64(identity.encryptionPublicKey).slice(0, 43);
  return {
    keyId: publicKeyB64.slice(0, 12),
    publicKeyB64,
    privateKey: identity.encryptionPrivateKey,
    publicKey: identity.encryptionPublicKey,
  };
}

/** Register (or rotate) this dashboard's encryption key with the portal. */
export async function registerResponderKey(
  token: string,
): Promise<{ ok: boolean; keyId?: string }> {
  try {
    const pair = await responderKeyPair();
    const res = await fetch("/api/keys/responders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ encryptionPublicKey: pair.publicKeyB64 }),
    });
    if (!res.ok) return { ok: false };
    return { ok: true, keyId: ((await res.json()) as { keyId?: string }).keyId };
  } catch {
    return { ok: false };
  }
}

/**
 * Open sealed ICE envelopes locally (medical responder capability).
 * Returns the first card that opens, or null — plaintext never touches the
 * server or logs.
 */
export async function openSealedIce(
  envelopes: SealedIce[] | undefined | null,
): Promise<IceCard | null> {
  if (!envelopes?.length) return null;
  const pair = await responderKeyPair();
  for (const envelope of envelopes) {
    try {
      const candidate: SignedEnvelope = {
        keyId: envelope.keyId,
        ephemeralPublicKey: envelope.ephemeralPublicKey,
        nonce: envelope.nonce,
        ciphertext: envelope.ciphertext,
      };
      const plaintext = openSealed(candidate, pair.privateKey, pair.publicKey);
      return JSON.parse(plaintext) as IceCard;
    } catch {
      /* not sealed to our key (or tampered) — try the next envelope */
    }
  }
  return null;
}
