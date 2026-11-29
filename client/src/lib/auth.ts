/**
 * Responder session state for the command dashboard.
 *
 * The short-lived access token lives in memory only — never localStorage —
 * so a stolen page cannot read a long-lived credential. Sessions survive
 * reloads through the httpOnly `beacon_refresh` cookie (SameSite=Strict),
 * which the silent refresh in ensureToken() exchanges for a new access token.
 * The field/citizen app never imports this module: it stays account-free.
 */

export type ResponderRole =
  | "viewer"
  | "dispatcher"
  | "field_responder"
  | "medical_responder"
  | "shelter_manager"
  | "relief_coordinator"
  | "incident_commander"
  | "admin";

let accessToken: string | null = null;
let role: ResponderRole | null = null;
let region = "";
let permissionSnapshot: Record<string, boolean> = {};
let refreshInFlight: Promise<boolean> | null = null;

export function getAccessToken(): string | null {
  return accessToken;
}

export function getRole(): ResponderRole | null {
  return role;
}

export function getRegion(): string {
  return region;
}

/** Server-provided capability snapshot for the logged-in role. */
export function getPermissions(): Record<string, boolean> {
  return permissionSnapshot;
}

export function canDo(permission: string): boolean {
  return permissionSnapshot[permission] ?? false;
}

async function postJson(
  path: string,
  body?: unknown,
): Promise<{ accessToken: string; role: ResponderRole; region?: string } | null> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: "include",
    });
    if (!res.ok) return null;
    return (await res.json()) as { accessToken: string; role: ResponderRole; region?: string };
  } catch {
    return null;
  }
}

async function loadPermissions(): Promise<void> {
  try {
    const res = await fetch("/api/auth/me", {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    });
    if (!res.ok) return;
    const me = (await res.json()) as { can?: Record<string, boolean>; region?: string };
    permissionSnapshot = me.can ?? {};
    if (me.region !== undefined) region = me.region;
  } catch {
    permissionSnapshot = {};
  }
}

export async function login(
  username: string,
  password: string,
): Promise<{ ok: boolean; error?: string; mustChangePassword?: boolean }> {
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
      credentials: "include",
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, error: body?.error ?? `Login failed (HTTP ${res.status})` };
    }
    const data = (await res.json()) as {
      accessToken: string;
      role: ResponderRole;
      region?: string;
      mustChangePassword?: boolean;
    };
    accessToken = data.accessToken;
    role = data.role;
    region = data.region ?? "";
    await loadPermissions();
    return { ok: true, mustChangePassword: data.mustChangePassword };
  } catch {
    return { ok: false, error: "Network unreachable — check your connection to the portal" };
  }
}

/** Silent refresh via the httpOnly cookie; safe to call repeatedly. */
export async function ensureToken(): Promise<boolean> {
  if (accessToken) return true;
  if (!refreshInFlight) {
    refreshInFlight = postJson("/api/auth/refresh").then(async (data) => {
      if (data) {
        accessToken = data.accessToken;
        role = data.role;
        region = data.region ?? "";
        await loadPermissions();
        return true;
      }
      return false;
    });
    refreshInFlight.finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

export async function logout(): Promise<void> {
  accessToken = null;
  role = null;
  region = "";
  permissionSnapshot = {};
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
  } catch {
    /* the portal may already be gone — the local session is cleared either way */
  }
}
