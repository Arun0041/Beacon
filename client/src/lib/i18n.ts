/**
 * Centralized i18n — lightweight dictionary with en/hi/pa. Citizen-generated
 * content (chat, reports) is always preserved verbatim; only UI labels,
 * statuses, categories, errors and notifications are translated.
 */

import { useSyncExternalStore } from "react";

export type Language = "en" | "hi" | "pa";

const LANG_KEY = "beacon.language";

export const LANGUAGES: Array<{ id: Language; label: string; nativeLabel: string }> = [
  { id: "en", label: "English", nativeLabel: "English" },
  { id: "hi", label: "Hindi", nativeLabel: "हिन्दी" },
  { id: "pa", label: "Punjabi", nativeLabel: "ਪੰਜਾਬੀ" },
];

type Dict = Record<string, string>;

const en: Dict = {
  "nav.home": "Home",
  "nav.map": "Map",
  "nav.offline": "Offline",
  "nav.family": "Family",
  "nav.chat": "Chat",
  "nav.guides": "Guides",
  "nav.profile": "Profile",
  "nav.missions": "Missions",
  "nav.hazardVerify": "Hazards",
  "nav.offlineNavigation": "Offline navigation",
  "nav.commandCentre": "Command centre",
  "status.safe": "Safe",
  "status.requestingHelp": "Requesting help",
  "status.unknown": "Unknown (evidence stale)",
  "status.awaitingUpdate": "Awaiting update",
  "status.open": "Open",
  "status.acknowledged": "Acknowledged",
  "status.assigned": "Assigned",
  "status.enRoute": "En route",
  "status.arrived": "Arrived",
  "status.resolved": "Resolved",
  "delivery.saved": "Saved",
  "delivery.shared": "Shared",
  "delivery.server": "Server",
  "delivery.responded": "Responded",
  "category.medical_emergency": "Medical emergency",
  "category.trapped": "Trapped",
  "category.building_collapse": "Building collapse",
  "category.flood": "Flood",
  "category.fire": "Fire",
  "category.earthquake": "Earthquake",
  "category.landslide": "Landslide",
  "category.accident": "Accident",
  "category.other": "Other",
  "error.network": "Network unreachable — check your connection",
  "error.gps": "GPS unavailable — use manual pin",
  "error.offline": "Saved offline — replays after reconnection",
  "mesh.scanning": "Scanning",
  "mesh.noPeers": "no peers",
  "sos.hold": "Hold for SOS",
  "sos.holding": "Keep holding…",
  "sos.broadcast": "Emergency SOS active",
  "help.active": "Help request active",
  "checkin.button": "Mark safe",
  "share.location": "Share my location (voluntary)",
  "revoke.location": "Revoke location sharing",
  "chat.placeholder": "Message neighbours and responders…",
  "chat.send": "Send",
};

const hi: Dict = {
  "nav.home": "होम",
  "nav.map": "नक्शा",
  "nav.offline": "ऑफ़लाइन",
  "nav.family": "परिवार",
  "nav.chat": "चैट",
  "nav.guides": "गाइड",
  "nav.profile": "प्रोफ़ाइल",
  "nav.missions": "मिशन",
  "nav.hazardVerify": "खतरे",
  "nav.offlineNavigation": "ऑफ़लाइन नेविगेशन",
  "nav.commandCentre": "कमांड सेंटर",
  "status.safe": "सुरक्षित",
  "status.requestingHelp": "सहायता मांग रहे हैं",
  "status.unknown": "अज्ञात (जानकारी पुरानी)",
  "status.awaitingUpdate": "अपडेट की प्रतीक्षा",
  "status.open": "खुला",
  "status.acknowledged": "स्वीकृत",
  "status.assigned": "नियुक्त",
  "status.enRoute": "रास्ते में",
  "status.arrived": "पहुंचे",
  "status.resolved": "हल हो गया",
  "delivery.saved": "सहेजा गया",
  "delivery.shared": "साझा किया",
  "delivery.server": "सर्वर",
  "delivery.responded": "प्रतिक्रिया मिली",
  "category.medical_emergency": "मेडिकल आपातकाल",
  "category.trapped": "फंसे हुए",
  "category.building_collapse": "इमारत गिरना",
  "category.flood": "बाढ़",
  "category.fire": "आग",
  "category.earthquake": "भूकंप",
  "category.landslide": "भूस्खलन",
  "category.accident": "दुर्घटना",
  "category.other": "अन्य",
  "error.network": "नेटवर्क उपलब्ध नहीं — कनेक्शन जांचें",
  "error.gps": "GPS उपलब्ध नहीं — मैन्युअल पिन का उपयोग करें",
  "error.offline": "ऑफ़लाइन सहेजा गया — कनेक्शन के बाद दोबारा भेजा जाएगा",
  "mesh.scanning": "स्कैन कर रहे हैं",
  "mesh.noPeers": "कोई पीयर नहीं",
  "sos.hold": "SOS के लिए दबाए रखें",
  "sos.holding": "दबाए रखें…",
  "sos.broadcast": "आपातकालीन SOS सक्रिय",
  "help.active": "सहायता अनुरोध सक्रिय",
  "checkin.button": "सुरक्षित चिह्नित करें",
  "share.location": "मेरी स्थिति साझा करें (स्वैच्छिक)",
  "revoke.location": "स्थिति साझा करना रद्द करें",
  "chat.placeholder": "पड़ोसियों और रेस्क्यू टीम को संदेश लिखें…",
  "chat.send": "भेजें",
};

const pa: Dict = {
  "nav.home": "ਹੋਮ",
  "nav.map": "ਨਕਸ਼ਾ",
  "nav.offline": "ਆਫ਼ਲਾਈਨ",
  "nav.family": "ਪਰਿਵਾਰ",
  "nav.chat": "ਚੈਟ",
  "nav.guides": "ਗਾਈਡ",
  "nav.profile": "ਪ੍ਰੋਫ਼ਾਈਲ",
  "nav.missions": "ਮਿਸ਼ਨ",
  "nav.hazardVerify": "ਖ਼ਤਰੇ",
  "nav.offlineNavigation": "ਆਫ਼ਲਾਈਨ ਨੈਵੀਗੇਸ਼ਨ",
  "nav.commandCentre": "ਕਮਾਂਡ ਸੈਂਟਰ",
  "status.safe": "ਸੁਰੱਖਿਅਤ",
  "status.requestingHelp": "ਮਦਦ ਮੰਗ ਰਹੇ ਹਨ",
  "status.unknown": "ਅਣਜਾਣ (ਜਾਣਕਾਰੀ ਪੁਰਾਣੀ)",
  "status.awaitingUpdate": "ਅੱਪਡੇਟ ਦੀ ਉਡੀਕ",
  "status.open": "ਖੁੱਲ੍ਹਾ",
  "status.acknowledged": "ਸਵੀਕਾਰ",
  "status.assigned": "ਨਿਯੁਕਤ",
  "status.enRoute": "ਰਾਸਤੇ ਵਿੱਚ",
  "status.arrived": "ਪਹੁੰਚੇ",
  "status.resolved": "ਹੱਲ ਹੋ ਗਿਆ",
  "delivery.saved": "ਸੰਭਾਲਿਆ",
  "delivery.shared": "ਸਾਂਝਾ",
  "delivery.server": "ਸਰਵਰ",
  "delivery.responded": "ਜਵਾਬ ਆਇਆ",
  "category.medical_emergency": "ਮੈਡੀਕਲ ਐਮਰਜੈਂਸੀ",
  "category.trapped": "ਫਸੇ ਹੋਏ",
  "category.building_collapse": "ਇਮਾਰਤ ਡਿੱਗਣਾ",
  "category.flood": "ਹੜ੍ਹ",
  "category.fire": "ਅੱਗ",
  "category.earthquake": "ਭੂਚਾਲ",
  "category.landslide": "ਭੂਮੀ ਖਿਸਕਣਾ",
  "category.accident": "ਹਾਦਸਾ",
  "category.other": "ਹੋਰ",
  "error.network": "ਨੈੱਟਵਰਕ ਉਪਲਬਧ ਨਹੀਂ — ਕੁਨੈਕਸ਼ਨ ਜਾਂਚੋ",
  "error.gps": "GPS ਉਪਲਬਧ ਨਹੀਂ — ਮੈਨੂਅਲ ਪਿੰਨ ਵਰਤੋ",
  "error.offline": "ਆਫ਼ਲਾਈਨ ਸੰਭਾਲਿਆ — ਕੁਨੈਕਸ਼ਨ ਬਾਅਦ ਦੁਬਾਰਾ ਭੇਜਿਆ ਜਾਵੇਗਾ",
  "mesh.scanning": "ਸਕੈਨ ਕਰ ਰਹੇ ਹਾਂ",
  "mesh.noPeers": "ਕੋਈ ਪੀਅਰ ਨਹੀਂ",
  "sos.hold": "SOS ਲਈ ਦਬਾਈ ਰੱਖੋ",
  "sos.holding": "ਦਬਾਈ ਰੱਖੋ…",
  "sos.broadcast": "ਐਮਰਜੰਸੀ SOS ਸਰਗਰਮ",
  "help.active": "ਮਦਦ ਬੇਨਤੀ ਸਰਗਰਮ",
  "checkin.button": "ਸੁਰੱਖਿਅਤ ਚਿੰਨ੍ਹਤ ਕਰੋ",
  "share.location": "ਮੇਰੀ ਥਾਂ ਸਾਂਝੀ ਕਰੋ (ਸਵੈਛੱਤ)",
  "revoke.location": "ਥਾਂ ਸਾਂਝਾ ਕਰਨਾ ਰੱਦ ਕਰੋ",
  "chat.placeholder": "ਗੁਆਂਢੀਆਂ ਅਤੇ ਰੈਸਕਿਊ ਟੀਮ ਨੂੰ ਸੁਨੇਹਾ ਲਿਖੋ…",
  "chat.send": "ਭੇਜੋ",
};

const DICTS: Record<Language, Dict> = { en, hi, pa };

let currentLang: Language = (localStorage.getItem(LANG_KEY) as Language) || "en";
const listeners = new Set<() => void>();

export function getLanguage(): Language {
  return currentLang;
}

export function setLanguage(lang: Language): void {
  currentLang = lang;
  localStorage.setItem(LANG_KEY, lang);
  for (const l of listeners) l();
}

export function onLanguageChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Translate a key in the current language; falls back to English, then the key. */
export function t(key: string): string {
  return DICTS[currentLang][key] ?? en[key] ?? key;
}

/** React binding: subscribes the calling component to language changes so a
 * setLanguage() switch re-renders every t() string it renders. */
export function useT(): (key: string) => string {
  useSyncExternalStore(onLanguageChange, getLanguage);
  return t;
}

/** Key parity check (used by tests): every language must have every key. */
export function missingKeys(): Record<Language, string[]> {
  const enKeys = Object.keys(en);
  const out: Record<Language, string[]> = { en: [], hi: [], pa: [] };
  for (const lang of ["hi", "pa"] as Language[]) {
    out[lang] = enKeys.filter((k) => !(k in DICTS[lang]));
  }
  return out;
}
