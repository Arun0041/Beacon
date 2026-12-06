/**
 * Pure-web NFC helper (`NDEFReader`, supported in Android Chrome over HTTPS).
 * Lets two phones exchange `BCN1:` WebRTC pairing codes or `BCE1:` signed
 * chat/location/SOS events by tapping back-to-back with zero Wi-Fi or APK.
 */

type NdefRecordLike = {
  recordType: string;
  data?: BufferSource | string;
};

type NdefReadingEventLike = Event & {
  message?: { records?: NdefRecordLike[] };
};

type NdefReaderLike = {
  scan: (options?: { signal?: AbortSignal }) => Promise<void>;
  write: (message: string | { records: NdefRecordLike[] }) => Promise<void>;
  addEventListener: (type: string, listener: (ev: Event) => void) => void;
};

export function webNfcSupported(): boolean {
  return typeof window !== "undefined" && "NDEFReader" in window;
}

export async function writeNfcText(text: string): Promise<void> {
  const Ctor = (window as unknown as { NDEFReader?: new () => NdefReaderLike }).NDEFReader;
  if (!Ctor) throw new Error("Web NFC is not supported on this browser");
  const reader = new Ctor();
  await reader.write({ records: [{ recordType: "text", data: text }] });
}

export async function startNfcScan(
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const Ctor = (window as unknown as { NDEFReader?: new () => NdefReaderLike }).NDEFReader;
  if (!Ctor) throw new Error("Web NFC is not supported on this browser");
  const reader = new Ctor();
  const decoder = new TextDecoder();
  reader.addEventListener("reading", (ev) => {
    const records = (ev as NdefReadingEventLike).message?.records ?? [];
    for (const r of records) {
      if (typeof r.data === "string") {
        onText(r.data);
      } else if (r.data instanceof ArrayBuffer || ArrayBuffer.isView(r.data)) {
        const text = decoder.decode(r.data);
        if (text) onText(text);
      }
    }
  });
  await reader.scan(signal ? { signal } : undefined);
}
