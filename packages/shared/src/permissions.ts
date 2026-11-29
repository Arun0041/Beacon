/**
 * Central role-based permission matrix.
 *
 * "Citizen" is not a server role: citizens are unauthenticated devices by
 * design and only ever touch the public mesh-sync surface. Everything here
 * governs authenticated responder capabilities.
 */

export const RESPONDER_ROLE_LIST = [
  "viewer",
  "dispatcher",
  "field_responder",
  "medical_responder",
  "shelter_manager",
  "relief_coordinator",
  "incident_commander",
  "admin",
] as const;
export type ResponderRoleV2 = (typeof RESPONDER_ROLE_LIST)[number];

export const PERMISSIONS = [
  "sos.read",
  "sos.triage", // change operational status
  "hazard.read",
  "hazard.write",
  "hazard.verify", // responder hazard verification workflow
  "dangerzone.manage", // official danger zones / evacuation boundaries
  "shelter.read",
  "shelter.write",
  "shelter.manage", // occupancy, services, status, managers
  "cluster.read",
  "stats.read",
  "incident.read",
  "incident.write", // create + lifecycle transitions
  "incident.associate", // attach reports to an incident
  "ice.open", // decrypt sealed medical cards locally
  "teams.manage", // rescue team registry
  "missions.assign", // dispatcher mission assignment
  "missions.update", // field team mission status updates
  "alerts.manage", // draft/prepare official alerts
  "alerts.publish", // approve + publish official alerts
  "relief.manage", // inventory transactions + allocations
  "audit.read",
  "users.manage", // admin password resets, account management
  "keys.manage", // revoke responder encryption keys
  "missing.review", // review missing-person cases + sightings
  "medical.assist", // record field medical assistance / referrals
  "volunteers.manage", // publish + assign volunteer tasks
  "recovery.manage", // damage assessments + recovery tracking
  "analytics.export", // CSV/JSON/PDF operational exports
  "ai.use", // AI assistance features (summaries, extraction, translation)
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY: Permission[] = [
  "sos.read",
  "hazard.read",
  "shelter.read",
  "cluster.read",
  "stats.read",
  "incident.read",
];

export const ROLE_PERMISSIONS: Record<ResponderRoleV2, readonly Permission[]> = {
  viewer: READ_ONLY,
  dispatcher: [...READ_ONLY, "sos.triage", "shelter.write", "missions.assign", "teams.manage"],
  field_responder: [...READ_ONLY, "sos.triage", "missions.update", "hazard.verify"],
  medical_responder: [
    ...READ_ONLY,
    "ice.open",
    "sos.triage",
    "missions.update",
    "hazard.verify",
    "medical.assist",
  ],
  shelter_manager: [...READ_ONLY, "shelter.write", "shelter.manage", "relief.manage"],
  relief_coordinator: [
    ...READ_ONLY,
    "shelter.write",
    "shelter.manage",
    "relief.manage",
    "volunteers.manage",
    "recovery.manage",
  ],
  incident_commander: [
    ...READ_ONLY,
    "sos.triage",
    "incident.write",
    "incident.associate",
    "hazard.verify",
    "dangerzone.manage",
    "teams.manage",
    "missions.assign",
    "alerts.manage",
    "alerts.publish",
    "shelter.write",
    "shelter.manage",
    "relief.manage",
    "missing.review",
    "medical.assist",
    "volunteers.manage",
    "recovery.manage",
    "analytics.export",
    "ai.use",
    "audit.read",
  ],
  admin: [...PERMISSIONS],
};

/** Legacy 3-role accounts keep working — each maps onto the v2 matrix. */
export function isResponderRoleV2(role: string): role is ResponderRoleV2 {
  return (RESPONDER_ROLE_LIST as readonly string[]).includes(role);
}

export function can(role: ResponderRoleV2, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

/** Roles allowed to perform a permission — handy for middleware + UI gating. */
export function rolesWith(permission: Permission): ResponderRoleV2[] {
  return RESPONDER_ROLE_LIST.filter((role) => can(role, permission));
}
