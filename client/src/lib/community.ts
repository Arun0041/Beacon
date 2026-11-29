import { openSealed, sealToResponder, seedFromBase64, seedToBase64 } from "@beacon/crypto";
import { createIdentity, identityFromSeed } from "@beacon/crypto";
import { openDB, type IDBPDatabase } from "idb";

/**
 * Community E2E messaging helpers.
 *
 * Private messages (DMs + family groups) are sealed per recipient with the
 * same audited X25519 + XChaCha20-Poly1305 primitive the SOS medical card
 * uses — no custom crypto. Plaintext never leaves the device unencrypted;
 * relays and the portal store only sealed envelopes.
 */

const DB_NAME = "beacon-community";
const STORE = "keys";
const MY_ENC_KEY = "my-x25519-seed";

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

export type CommunityIdentity = {
  deviceId: string;
  encryptionPublicKeyB64: string;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
};

/** Load or create this device's community encryption keypair. */
export async function communityIdentity(deviceId: string): Promise<CommunityIdentity> {
  const d = await db();
  const stored = (await d.get(STORE, MY_ENC_KEY)) as string | undefined;
  if (stored) {
    const identity = identityFromSeed(seedFromBase64(stored));
    return {
      deviceId,
      encryptionPublicKeyB64: seedToBase64(identity.encryptionPublicKey).slice(0, 43),
      publicKey: identity.encryptionPublicKey,
      privateKey: identity.encryptionPrivateKey,
    };
  }
  const identity = createIdentity();
  await d.put(STORE, seedToBase64(identity.seed), MY_ENC_KEY);
  return {
    deviceId,
    encryptionPublicKeyB64: seedToBase64(identity.encryptionPublicKey).slice(0, 43),
    publicKey: identity.encryptionPublicKey,
    privateKey: identity.encryptionPrivateKey,
  };
}

/** Publish this device's X25519 key to the citizen directory. */
export async function publishCommunityKey(deviceId: string): Promise<boolean> {
  try {
    const me = await communityIdentity(deviceId);
    const res = await fetch("/api/chat/keys/citizen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, encryptionPublicKey: me.encryptionPublicKeyB64 }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchCitizenKey(deviceId: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/chat/keys/citizen/${encodeURIComponent(deviceId)}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { encryptionPublicKey: string };
    return body.encryptionPublicKey;
  } catch {
    return null;
  }
}

export type SealedPrivateMessage = {
  recipientDeviceId: string;
  keyId: string;
  ephemeralPublicKey: string;
  nonce: string;
  ciphertext: string;
};

/** Seal a private message to one or more recipients. */
export async function sealPrivateMessage(
  text: string,
  recipients: Array<{ deviceId: string; encryptionPublicKey: string }>,
): Promise<SealedPrivateMessage[]> {
  const sealed: SealedPrivateMessage[] = [];
  for (const r of recipients.slice(0, 12)) {
    const envelope = sealToResponder(text, seedFromBase64(r.encryptionPublicKey));
    sealed.push({
      recipientDeviceId: r.deviceId,
      keyId: envelope.keyId,
      ephemeralPublicKey: envelope.ephemeralPublicKey,
      nonce: envelope.nonce,
      ciphertext: envelope.ciphertext,
    });
  }
  return sealed;
}

/** Open a sealed private message addressed to this device (null otherwise). */
export async function openPrivateMessage(
  envelopes: SealedPrivateMessage[],
  myDeviceId: string,
): Promise<string | null> {
  const me = await communityIdentity(myDeviceId);
  for (const env of envelopes) {
    if (env.recipientDeviceId !== myDeviceId) continue;
    try {
      const text = openSealed(
        {
          keyId: env.keyId,
          ephemeralPublicKey: env.ephemeralPublicKey,
          nonce: env.nonce,
          ciphertext: env.ciphertext,
        },
        me.privateKey,
        me.publicKey,
      );
      return text;
    } catch {
      return null; // sealed but not readable by this device
    }
  }
  return null; // not addressed to us — ciphertext stays opaque
}

/* ---------------- client block list ---------------- */

const BLOCK_KEY = "beacon.chat.blocks";

export function blockedDevices(): string[] {
  try {
    return JSON.parse(localStorage.getItem(BLOCK_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

export function blockDevice(deviceId: string): void {
  const blocks = blockedDevices();
  if (!blocks.includes(deviceId)) {
    localStorage.setItem(BLOCK_KEY, JSON.stringify([...blocks, deviceId]));
  }
}

export function unblockDevice(deviceId: string): void {
  localStorage.setItem(BLOCK_KEY, JSON.stringify(blockedDevices().filter((d) => d !== deviceId)));
}

export function isBlocked(deviceId: string): boolean {
  return blockedDevices().includes(deviceId);
}

/** Report a message to responders (moderation pipeline). */
export async function reportMessage(
  messageEventId: string,
  channel: string,
  reason: "spam" | "abuse" | "misinformation" | "other",
): Promise<boolean> {
  try {
    const { getDeviceId } = await import("./store");
    const res = await fetch("/api/chat/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageEventId, channel, reporterDeviceId: getDeviceId(), reason }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
