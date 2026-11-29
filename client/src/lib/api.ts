import type { SyncEnvelope, SyncV2Push } from "@beacon/shared";
import type { HazardRecord, ShelterRecord, SosRecord, SosStatus } from "./types";
import { ensureToken, getAccessToken } from "./auth";
import { signRecord, seedToBase64 } from "@beacon/crypto";
import { ensureIdentity } from "./identity";

async function jfetch<T>(input: string, init?: RequestInit & { timeout?: number }): Promise<T> {
  const attempt = async (): Promise<Response> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), init?.timeout ?? 6000);
    try {
      const headers = new Headers(init?.headers);
      const token = getAccessToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return await fetch(input, { ...init, headers, signal: ctrl.signal });
    } finally {
      clearTimeout(t);
    }
  };

  let res = await attempt();
  // Access tokens expire after 15 minutes — refresh once and retry rather
  // than surfacing an error to an operator mid-incident.
  if (res.status === 401 && getAccessToken() && (await ensureToken())) {
    res = await attempt();
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

const post = (body: unknown, timeout?: number) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
  timeout,
});

const patch = (body: unknown, timeout?: number) => ({
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
  timeout,
});

/* ---- device-signed requests ----
 * Family (and hazard) endpoints authenticate with the device Ed25519
 * identity instead of a responder token: the signature covers the merged
 * {body, groupId} canonical object; the key travels in x-beacon-key.
 * A claimed deviceId that does not match the signing key is rejected. */
async function signedPost(
  body: Record<string, unknown>,
  timeout?: number,
): Promise<RequestInit & { timeout?: number }> {
  const identity = await ensureIdentity();
  const sig = signRecord(body, identity.signingPrivateKey);
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-beacon-key": seedToBase64(identity.signingPublicKey),
    },
    body: JSON.stringify({ ...body, sig }),
    timeout,
  };
}

async function signedRead(
  groupId: string,
  timeout = 6000,
): Promise<RequestInit & { timeout?: number }> {
  const identity = await ensureIdentity();
  const sig = signRecord({ groupId }, identity.signingPrivateKey);
  return {
    headers: { "x-beacon-key": seedToBase64(identity.signingPublicKey), "x-beacon-sig": sig },
    timeout,
  };
}

export type Stats = {
  open: number;
  critical: number;
  emergencies: number;
  helpRequests: number;
  byStatus: Record<string, number>;
  hazards: number;
  devices: number;
  safe: number;
  shelters: number;
  lastSync: string | null;
};

export type ClusterInfo = {
  id: number;
  size: number;
  centroid: { lat: number; lng: number };
  radius: number;
  severities: Record<string, number>;
};

export const api = {
  health: () => jfetch<{ ok: boolean; protocol?: number }>("/api/health", { timeout: 2500 }),
  serverKey: () =>
    jfetch<{ server: boolean; keyId: string; signingPublicKey: string; alg: "Ed25519" }>(
      "/api/keys/server",
      { timeout: 4000 },
    ),
  pullEvents: (since: number) =>
    jfetch<{ protocol: 2; cursor: number; drained: boolean; events: unknown[] }>(
      `/api/events?since=${since}&limit=200`,
      { timeout: 8000 },
    ),
  syncV2: (body: SyncV2Push) =>
    jfetch<{
      ok: boolean;
      protocol: 2;
      applied: number;
      duplicates: number;
      rejected: Array<{ eventId: string; reason: string }>;
      cursor: number;
      receipts: Array<{ eventId: string; state: string; ts: number; sig: string }>;
    }>("/api/sync", post(body, 10000)),
  login: (username: string, password: string) =>
    jfetch<{
      accessToken: string;
      role: string;
      region: string;
      userId: string;
      mustChangePassword?: boolean;
    }>("/api/auth/login", post({ username, password }, 6000)),
  me: () =>
    jfetch<{ userId: string; role: string; region: string; can: Record<string, boolean> }>(
      "/api/auth/me",
    ),
  registerKey: (encryptionPublicKey: string) =>
    jfetch<{ ok: boolean; keyId?: string }>(
      "/api/keys/responders",
      post({ encryptionPublicKey }, 6000),
    ),
  incidents: () => jfetch<unknown[]>("/api/incidents"),
  createIncident: (body: Record<string, unknown>) =>
    jfetch<Record<string, unknown>>("/api/incidents", post(body, 8000)),
  setIncidentStatus: (id: string, status: string) =>
    jfetch<Record<string, unknown>>(`/api/incidents/${id}/status`, post({ status }, 8000)),
  sync: (body: SyncEnvelope) =>
    jfetch<{ ok: boolean; pushed: number; removed: number; skipped: number; failed?: number }>(
      "/api/sync",
      post(body, 8000),
    ),
  sos: (status?: string, incident?: string) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (incident) params.set("incident", incident);
    const qs = params.toString();
    return jfetch<SosRecord[]>(`/api/sos${qs ? `?${qs}` : ""}`);
  },
  entityEvents: (entityId: string) =>
    jfetch<{ events: Array<{ type: string; payload: { iceSealed?: unknown[] } }> }>(
      `/api/events/entity/${encodeURIComponent(entityId)}`,
      { timeout: 6000 },
    ),
  setStatus: (id: string, status: SosStatus) =>
    jfetch<SosRecord & { verified?: boolean }>(`/api/sos/${id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    }),
  hazards: () => jfetch<HazardRecord[]>("/api/hazards"),
  shelters: () => jfetch<ShelterRecord[]>("/api/shelters"),
  addShelter: (body: Omit<ShelterRecord, "id"> & { id?: string }) =>
    jfetch<{ ok: boolean }>("/api/shelters", post(body, 6000)),
  cluster: (eps: number, minPts: number) =>
    jfetch<{ eps: number; minPts: number; total: number; clusters: ClusterInfo[] }>(
      `/api/cluster?eps=${eps}&minPts=${minPts}`,
    ),
  stats: () => jfetch<Stats>("/api/stats"),

  /* ---- phase 2: operations ---- */
  hazards2: (verification?: string) =>
    jfetch<unknown[]>(`/api/hazards2${verification ? `?verification=${verification}` : ""}`),
  corroborateHazard: (hazardId: string, authorDeviceId: string) =>
    jfetch<{ ok: boolean; fresh: boolean }>(
      `/api/hazards2/${hazardId}/corroborate`,
      post({ authorDeviceId }, 6000),
    ),
  verifyHazard: (hazardId: string, action: "verify" | "clear", note = "") =>
    jfetch<{ ok: boolean; verification: string }>(
      `/api/hazards2/${hazardId}/verify`,
      post({ action, note }, 6000),
    ),
  createHazardObservation: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; hazardId: string }>("/api/hazards2", post(body, 8000)),
  dangerZones: () => jfetch<unknown[]>("/api/hazards2/zones"),
  packs: () =>
    jfetch<{
      packs: Array<{
        packId: string;
        version: number;
        name: string;
        sha256: string;
        sizeBytes: number;
        roadNodes: number;
        roadEdges: number;
        license: string;
        provenance: string;
        url: string;
      }>;
    }>("/api/packs", { timeout: 6000 }),
  alerts: () => jfetch<unknown[]>("/api/alerts"),
  allAlerts: () => jfetch<unknown[]>("/api/alerts/all"),
  createAlert: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; alertId: string }>("/api/alerts", post(body, 8000)),
  setAlertStatus: (id: string, status: string) =>
    jfetch<Record<string, unknown>>(`/api/alerts/${id}/status`, post({ status }, 8000)),
  updateAlert: (id: string, body: Record<string, unknown>) =>
    jfetch<Record<string, unknown>>(`/api/alerts/${id}/update`, post(body, 8000)),
  teams: () => jfetch<unknown[]>("/api/teams"),
  createTeam: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; id: string }>("/api/teams", post(body, 8000)),
  setTeamDuty: (id: string, onDuty: boolean) =>
    jfetch<{ ok: boolean }>(`/api/teams/${id}/duty`, post({ onDuty }, 6000)),
  missions: (status?: string) =>
    jfetch<unknown[]>(`/api/missions${status ? `?status=${status}` : ""}`),
  createMission: (body: Record<string, unknown>) =>
    jfetch<Record<string, unknown>>("/api/missions", post(body, 8000)),
  assignMission: (id: string, teamId: string) =>
    jfetch<{ ok: boolean }>(`/api/missions/${id}/assign`, post({ teamId }, 8000)),
  missionStatus: (id: string, status: string, note = "") =>
    jfetch<Record<string, unknown>>(`/api/missions/${id}/status`, post({ status, note }, 8000)),
  missionTrack: (id: string, lat: number, lng: number) =>
    jfetch<{ ok: boolean }>(`/api/missions/${id}/track`, post({ lat, lng }, 8000)),
  recommendTeams: (kind: string, targetLat: number, targetLng: number) =>
    jfetch<{
      recommendations: Array<{
        teamId: string;
        name: string;
        score: number;
        reasons: Record<string, number>;
      }>;
      note: string;
    }>("/api/missions/recommend", post({ kind, targetLat, targetLng }, 8000)),
  shelterOps: () => jfetch<unknown[]>("/api/shelters/ops"),
  shelterEvent: (id: string, body: Record<string, unknown>) =>
    jfetch<{
      ok: boolean;
      occupancy: number;
      capacityWarning: boolean;
      clamped?: boolean;
      duplicate?: boolean;
    }>(`/api/shelters/ops/${id}/events`, post(body, 8000)),
  updateShelter: (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean }>(`/api/shelters/ops/${id}`, patch(body, 8000)),
  facilities: (kind?: string) => jfetch<unknown[]>(`/api/facilities${kind ? `?kind=${kind}` : ""}`),
  createFacility: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; id: string }>("/api/facilities", post(body, 8000)),
  reliefItems: () => jfetch<unknown[]>("/api/relief/items"),
  createReliefItem: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; id: string }>("/api/relief/items", post(body, 8000)),
  reliefTx: (body: Record<string, unknown>) =>
    jfetch<{
      ok: boolean;
      id: string;
      stock: { total: number; reserved: number; available: number };
    }>("/api/relief/transactions", post(body, 8000)),
  reliefRequests: (status?: string) =>
    jfetch<unknown[]>(`/api/relief/requests${status ? `?status=${status}` : ""}`),
  createReliefRequest: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; id: string }>("/api/relief/requests", post(body, 8000)),
  recommendAllocation: (id: string) =>
    jfetch<{
      options: Array<{
        itemId: string;
        name: string;
        available: number;
        covers: boolean;
        portion: number;
      }>;
      note: string;
    }>(`/api/relief/requests/${id}/recommend`, post({}, 8000)),
  allocateRelief: (id: string, itemId: string) =>
    jfetch<{ ok: boolean; reserved: number; requested: number; partial: boolean }>(
      `/api/relief/requests/${id}/allocate`,
      post({ itemId }, 8000),
    ),
  reliefRequestStatus: (id: string, status: string, note = "") =>
    jfetch<{ ok: boolean }>(`/api/relief/requests/${id}/status`, post({ status, note }, 8000)),
  reliefDashboard: () =>
    jfetch<{
      shortages: Array<{ category: string; requested: number }>;
      pendingByStatus: Array<{ status: string; count: number }>;
      shelterUtilization: { occupancy: number; capacity: number };
    }>("/api/relief/dashboard", { timeout: 6000 }),

  /* ---- phase 3: community ---- */
  publishCitizenKey: (deviceId: string, encryptionPublicKey: string) =>
    jfetch<{ ok: boolean }>(
      "/api/chat/keys/citizen",
      post({ deviceId, encryptionPublicKey }, 6000),
    ),
  citizenKey: (deviceId: string) =>
    jfetch<{ deviceId: string; encryptionPublicKey: string }>(
      `/api/chat/keys/citizen/${encodeURIComponent(deviceId)}`,
      { timeout: 5000 },
    ),
  reportMessage: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean }>("/api/chat/reports", post(body, 6000)),
  createFamilyGroup: async (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; groupId: string }>("/api/family/groups", await signedPost(body, 8000)),
  familyInvite: async (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; token: string; expiresAt: number }>(
      `/api/family/groups/${id}/invite`,
      await signedPost({ ...body, groupId: id }, 8000),
    ),
  familyJoin: async (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean }>(
      `/api/family/groups/${id}/join`,
      await signedPost({ ...body, groupId: id }, 8000),
    ),
  familyRevoke: async (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean }>(
      `/api/family/groups/${id}/revoke`,
      await signedPost({ ...body, groupId: id }, 8000),
    ),
  familyLocationShare: async (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; sharing: boolean }>(
      `/api/family/groups/${id}/location-share`,
      await signedPost({ ...body, groupId: id }, 8000),
    ),
  familyMeetingPoint: async (id: string, body: Record<string, unknown>) =>
    jfetch<{ ok: boolean }>(
      `/api/family/groups/${id}/meeting-point`,
      await signedPost({ ...body, groupId: id }, 8000),
    ),
  familyStatus: async (id: string) =>
    jfetch<{
      groupId: string;
      name: string;
      meetingPoint: { text: string; lat: number | null; lng: number | null };
      members: Array<{
        deviceId: string;
        displayName: string;
        status: string;
        lastLocation: { lat: number; lng: number; ts: number } | null;
        intendedShelter: string | null;
        locationFresh: boolean;
        evidenceAgeMs: number | null;
      }>;
      note: string;
    }>(`/api/family/groups/${id}/status`, await signedRead(id)),
  missingCases: (state?: string) =>
    jfetch<unknown[]>(`/api/missing/cases${state ? `?state=${state}` : ""}`),
  missingCase: (id: string, deviceId?: string) =>
    jfetch<Record<string, unknown>>(
      `/api/missing/cases/${id}${deviceId ? `?deviceId=${deviceId}` : ""}`,
    ),
  createMissingCase: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; caseId: string }>("/api/missing/cases", post(body, 10000)),
  setMissingState: (id: string, state: string) =>
    jfetch<{ ok: boolean }>(`/api/missing/cases/${id}/state`, post({ state }, 8000)),
  reportSighting: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; sightingId: string }>("/api/missing/sightings", post(body, 8000)),
  caseSightings: (id: string) => jfetch<unknown[]>(`/api/missing/cases/${id}/sightings`),
  reviewSighting: (sightingId: string) =>
    jfetch<{ ok: boolean }>(`/api/missing/sightings/${sightingId}/review`, post({}, 6000)),
  caseMatches: (id: string) =>
    jfetch<{
      suggestions: Array<{ otherCaseId: string; score: number; factors: Record<string, number> }>;
      note: string;
    }>(`/api/missing/cases/${id}/matches`),
  medicalFieldReports: (sosId?: string) =>
    jfetch<unknown[]>(`/api/medical/field-reports${sosId ? `?sosId=${sosId}` : ""}`),
  createMedicalFieldReport: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; reportId: string }>("/api/medical/field-reports", post(body, 8000)),
  medicalDirectory: () => jfetch<unknown[]>("/api/medical/directory"),
  volunteers: () => jfetch<unknown[]>("/api/volunteers"),
  registerVolunteer: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; volunteerId: string }>("/api/volunteers/register", post(body, 8000)),
  verifyVolunteer: (id: string, verified: boolean) =>
    jfetch<{ ok: boolean }>(`/api/volunteers/${id}/verify`, post({ verified }, 6000)),
  volunteerTasks: () => jfetch<unknown[]>("/api/volunteers/tasks"),
  createVolunteerTask: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; taskId: string }>("/api/volunteers/tasks", post(body, 8000)),
  acceptVolunteerTask: (id: string, volunteerId: string) =>
    jfetch<{ ok: boolean; contactExchange: string }>(
      `/api/volunteers/tasks/${id}/accept`,
      post({ volunteerId }, 8000),
    ),
  recoveryAssessments: () => jfetch<unknown[]>("/api/recovery/assessments"),
  createAssessment: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; assessmentId: string; verified: boolean }>(
      "/api/recovery/assessments",
      post(body, 8000),
    ),
  verifyAssessment: (id: string) =>
    jfetch<{ ok: boolean }>(`/api/recovery/assessments/${id}/verify`, post({}, 6000)),
  recoveryNeeds: (status?: string) =>
    jfetch<unknown[]>(`/api/recovery/needs${status ? `?status=${status}` : ""}`),
  createRecoveryNeed: (body: Record<string, unknown>) =>
    jfetch<{ ok: boolean; needId: string }>("/api/recovery/needs", post(body, 8000)),
  recoveryMilestones: () => jfetch<unknown[]>("/api/recovery/milestones"),
  recoveryMilestoneComplete: (id: string) =>
    jfetch<{ ok: boolean }>(`/api/recovery/milestones/${id}/complete`, patch({}, 8000)),
  recoveryClosure: (incidentId: string) =>
    jfetch<Record<string, unknown>>(`/api/recovery/closure/${incidentId}`),
  analytics: (days = 7) =>
    jfetch<{
      metrics: Array<{
        metric: string;
        timeBase: string;
        buckets: Array<{ label: string; value: number }>;
        definition: string;
      }>;
      generatedAt: number;
    }>(`/api/analytics?days=${days}`),
  aiStatus: () =>
    jfetch<{ configured: boolean; provider: string | null; breaker: { open: boolean } }>(
      "/api/ai/status",
    ),
  aiSummarize: (reports: Array<{ id: string; text: string }>) =>
    jfetch<Record<string, unknown>>("/api/ai/summarize", post({ reports }, 25000)),
  aiExtract: (text: string) =>
    jfetch<Record<string, unknown>>("/api/ai/extract", post({ text }, 25000)),
  aiBriefing: (incidentId?: string) =>
    jfetch<Record<string, unknown>>(
      "/api/ai/briefing",
      post({ incidentId: incidentId ?? null }, 25000),
    ),
};
