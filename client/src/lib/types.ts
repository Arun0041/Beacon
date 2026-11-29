/*
 * Record types are the single source of truth in @beacon/shared (the server
 * validates against the same schemas). This module re-exports them so client
 * imports stay short and the two models cannot drift. `ICECard` is kept as a
 * legacy alias for the shared `IceCard`.
 */

import type { Severity, SosStatus } from "@beacon/shared";

export type {
  Severity,
  SosStatus,
  SosStatusV2,
  RequestKind,
  HazardKind,
  Channel,
  IceCard,
  SosRecord,
  HazardRecord,
  ChatMessage,
  CheckinRecord,
  ShelterRecord,
  PeerInfo,
  DeliveryState,
  SosCategory,
  Accessibility,
  EventEnvelope,
  EventType,
  SealedIce,
  Incident,
  IncidentStatus,
  ResponderRoleV2,
  ServerReceipt,
} from "@beacon/shared";

/** Legacy alias — the field-app code historically spelled it ICECard. */
export type ICECard = import("@beacon/shared").IceCard;

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];
export const SOS_TAGS = [
  "trapped",
  "injured",
  "medical",
  "water",
  "shelter",
  "fire",
  "elderly",
  "child",
];
export const HELP_CATEGORIES = [
  { id: "water", label: "Drinking water" },
  { id: "food", label: "Food" },
  { id: "shelter", label: "Shelter" },
  { id: "medical", label: "Medical supplies" },
  { id: "transport", label: "Transport" },
  { id: "other", label: "Other help" },
] as const;
export const STATUSES: SosStatus[] = ["open", "acknowledged", "dispatched", "rescued"];

/* ---- phase 1: structured SOS + emergency dialing ---- */

import { SosCategorySchema, AccessibilitySchema } from "@beacon/shared";

export const SOS_CATEGORIES = SosCategorySchema.options.map((value) => ({
  value,
  label: value.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
}));

export const ACCESSIBILITY_OPTIONS = AccessibilitySchema.options;

/** Regional emergency shortcuts (India default). Dialer-only — no automatic
 * calls are placed, and no emergency-service integration is claimed. */
export const EMERGENCY_NUMBERS = [
  { number: "112", label: "Universal" },
  { number: "108", label: "Ambulance" },
  { number: "101", label: "Fire" },
  { number: "100", label: "Police" },
] as const;

/** Operational status labels — legacy values mapped to their v2 meaning. */
export const STATUS_V2_LABELS: Record<string, string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  assigned: "Assigned",
  en_route: "En route",
  arrived: "Arrived",
  resolved: "Resolved",
  dispatched: "En route (legacy)",
  rescued: "Resolved (legacy)",
};

/** Delivery-state labels for the evidence-based progress strip. */
export const DELIVERY_LABELS: Record<string, string> = {
  saved_locally: "Saved",
  shared_with_peers: "Shared",
  received_by_server: "Server",
  acknowledged_by_responder: "Responded",
};
