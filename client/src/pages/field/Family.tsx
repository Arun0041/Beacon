import { useCallback, useEffect, useState } from "react";
import { Home, Loader2, MapPin, ShieldCheck, UserPlus, X } from "lucide-react";
import { api } from "../../lib/api";
import { communityIdentity } from "../../lib/community";
import { mesh } from "../../lib/net";
import { getDeviceId, useNet } from "../../lib/store";
import { toast } from "../../lib/toast";
import { getLocation } from "../../lib/geo";

type FamilyStatus = {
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
};

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  safe: { label: "Safe", cls: "border-greenline bg-greenbg text-green" },
  requesting_assistance: { label: "Requesting help", cls: "border-redline bg-redbg text-red" },
  unknown: { label: "Unknown (evidence stale)", cls: "border-amberline bg-amberbg text-amber" },
  awaiting_update: { label: "Awaiting update", cls: "border-line bg-surface2 text-ink2" },
};

const GROUP_KEY = "beacon.family.groupId";
const cacheKey = (gid: string) => `beacon.family.cache.${gid}`;
const sharingKey = (gid: string) => `beacon.family.sharing.${gid}`;
const pendingShareKey = (gid: string) => `beacon.family.pendingShare.${gid}`;

function loadCachedStatus(gid: string | null): FamilyStatus | null {
  if (!gid) return null;
  try {
    const raw = localStorage.getItem(cacheKey(gid));
    return raw ? (JSON.parse(raw) as FamilyStatus) : null;
  } catch {
    return null;
  }
}

/** Family safety + reunification: voluntary location sharing, status from
 * fresh evidence only, meeting points, E2E family messages. */
export default function Family() {
  const me = useNet((s) => s.me);
  const meshCheckins = useNet((s) => s.checkins);
  const [groupId, setGroupId] = useState<string | null>(localStorage.getItem(GROUP_KEY));
  const [status, setStatus] = useState<FamilyStatus | null>(() =>
    loadCachedStatus(localStorage.getItem(GROUP_KEY)),
  );
  const [loading, setLoading] = useState(true);
  const [joinToken, setJoinToken] = useState("");
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState<boolean>(() => {
    const gid = localStorage.getItem(GROUP_KEY);
    return gid ? localStorage.getItem(sharingKey(gid)) === "1" : false;
  });

  const refresh = useCallback(async () => {
    if (!groupId) {
      setLoading(false);
      return;
    }
    try {
      // Flush any offline location-share toggle queued while portal was unreachable.
      const pendingRaw = localStorage.getItem(pendingShareKey(groupId));
      if (pendingRaw) {
        try {
          const pending = JSON.parse(pendingRaw) as Record<string, unknown>;
          await api.familyLocationShare(groupId, pending);
          localStorage.removeItem(pendingShareKey(groupId));
        } catch {
          /* still offline or transient error — keep queued */
        }
      }
      const fresh = await api.familyStatus(groupId);
      localStorage.setItem(cacheKey(groupId), JSON.stringify(fresh));
      setStatus(fresh);
    } catch {
      const cached = loadCachedStatus(groupId);
      if (cached) setStatus(cached);
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20000);
    return () => clearInterval(t);
  }, [refresh]);

  // Overlay fresher offline mesh check-ins onto cached/server family members.
  const displayStatus: FamilyStatus | null = status
    ? {
        ...status,
        members: status.members.map((m) => {
          const mc = meshCheckins.find((c) => c.deviceId === m.deviceId);
          if (!mc) return m;
          const serverTs = m.lastLocation?.ts ?? 0;
          if (mc.ts > serverTs) {
            return {
              ...m,
              status: m.status === "awaiting_update" || m.status === "unknown" ? "safe" : m.status,
              lastLocation: { lat: mc.lat, lng: mc.lng, ts: mc.ts },
              locationFresh: Date.now() - mc.ts < 30 * 60_000,
              evidenceAgeMs: Math.max(0, Date.now() - mc.ts),
            };
          }
          return m;
        }),
      }
    : null;

  const create = async () => {
    if (busy || !groupName.trim() || !me) return;
    setBusy(true);
    try {
      const identity = await communityIdentity(getDeviceId());
      const res = await api.createFamilyGroup({
        name: groupName.trim(),
        creatorDeviceId: getDeviceId(),
        creatorName: me.name,
        creatorEncryptionPublicKey: identity.encryptionPublicKeyB64,
        meetingPoint: "",
      });
      localStorage.setItem(GROUP_KEY, res.groupId);
      setGroupId(res.groupId);
      toast("Family group created", "Share the invite token with family members.", "ok");
      await refresh();
    } catch {
      toast("Could not create group", "Check your connection to the portal.", "error");
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    if (busy || !joinToken.trim() || !me) return;
    setBusy(true);
    try {
      const identity = await communityIdentity(getDeviceId());
      const gid = groupId ?? "";
      if (!gid) {
        toast("No group selected", "Ask a family member for their group first.", "error");
        return;
      }
      await api.familyJoin(gid, {
        token: joinToken.trim(),
        deviceId: getDeviceId(),
        displayName: me.name,
        encryptionPublicKey: identity.encryptionPublicKeyB64,
      });
      setJoinToken("");
      toast("Joined family group", "Your safety status will now appear for family.", "ok");
      await refresh();
    } catch (err) {
      toast(
        "Could not join",
        err instanceof Error ? err.message : "check the invite token",
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  const toggleShare = async () => {
    if (!groupId || busy) return;
    setBusy(true);
    try {
      if (sharing) {
        const body = { deviceId: getDeviceId(), share: false };
        localStorage.setItem(sharingKey(groupId), "0");
        setSharing(false);
        try {
          const res = await api.familyLocationShare(groupId, body);
          setSharing(res.sharing);
          localStorage.removeItem(pendingShareKey(groupId));
          toast("Location sharing revoked", "Family can no longer see your location.", "ok");
        } catch {
          localStorage.setItem(pendingShareKey(groupId), JSON.stringify(body));
          toast("Revoked locally", "Will sync revocation when portal reconnects.", "info");
        }
      } else {
        const loc = await getLocation();
        if (!loc) {
          toast("No GPS fix", "Grant location permission or try again outdoors.", "error");
          return;
        }
        // Always broadcast to offline P2P mesh first so nearby family sees it with zero internet.
        await mesh.createCheckin(loc.lat, loc.lng);
        const body = { deviceId: getDeviceId(), share: true, lat: loc.lat, lng: loc.lng };
        localStorage.setItem(sharingKey(groupId), "1");
        setSharing(true);
        try {
          const res = await api.familyLocationShare(groupId, body);
          setSharing(res.sharing);
          localStorage.removeItem(pendingShareKey(groupId));
          toast("Sharing with family", "Voluntary — synced on mesh and portal.", "ok");
        } catch {
          localStorage.setItem(pendingShareKey(groupId), JSON.stringify(body));
          toast("Shared on offline mesh", "Queued for portal sync when reachable.", "ok");
        }
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto pb-24">
      <div className="mx-auto max-w-[520px] space-y-3 p-4">
        {loading ? (
          <div className="flex items-center gap-2 py-6 text-[13px] text-ink2">
            <Loader2 size={15} className="animate-spin" /> Loading family…
          </div>
        ) : !groupId ? (
          <>
            <p className="text-[12.5px] leading-relaxed text-ink2">
              Create a private family group for safety status, meeting points and E2E-encrypted
              messages. Location sharing is voluntary and revocable.
            </p>
            <input
              className="input"
              placeholder="Family group name (e.g. Sharma family)"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              maxLength={80}
            />
            <button
              className="btn btn-primary w-full"
              disabled={!groupName.trim()}
              onClick={() => void create()}
            >
              <Home size={14} className="mr-1.5 inline" /> Create family group
            </button>
            <div className="rounded-xl border border-line bg-surface2 p-3">
              <p className="text-[12px] font-medium text-ink2">Have a family invite?</p>
              <input
                className="input mt-1.5"
                placeholder="Invite token"
                value={joinToken}
                onChange={(e) => setJoinToken(e.target.value)}
              />
              <button
                className="btn btn-secondary mt-1.5 w-full"
                disabled={!joinToken.trim()}
                onClick={() => void join()}
              >
                <UserPlus size={14} className="mr-1.5 inline" /> Join with token
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">
                {displayStatus?.name || "Family group"}
              </h2>
              <button
                className="text-[12px] font-medium text-red"
                onClick={() => {
                  localStorage.removeItem(GROUP_KEY);
                  setGroupId(null);
                  setStatus(null);
                }}
              >
                Leave view
              </button>
            </div>
            {displayStatus?.meetingPoint.text && (
              <div className="flex items-start gap-2 rounded-xl border border-blueline bg-bluebg px-3 py-2.5 text-[12.5px] text-blue">
                <MapPin size={14} className="mt-0.5 flex-none" />
                <span>Family meeting point: {displayStatus.meetingPoint.text}</span>
              </div>
            )}
            <div className="space-y-2">
              {displayStatus?.members.map((m) => {
                const style = STATUS_STYLE[m.status] ?? STATUS_STYLE.unknown;
                return (
                  <div key={m.deviceId} className="rounded-xl border border-line bg-surface p-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-medium text-ink">{m.displayName}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${style.cls}`}
                      >
                        {style.label}
                      </span>
                      {m.deviceId === getDeviceId() && (
                        <span className="ml-auto text-[10.5px] text-ink3">you</span>
                      )}
                    </div>
                    {m.lastLocation && m.locationFresh && (
                      <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-ink2">
                        <MapPin size={12} />
                        Last shared location {m.lastLocation.lat.toFixed(4)},{" "}
                        {m.lastLocation.lng.toFixed(4)}
                      </div>
                    )}
                    {m.intendedShelter && (
                      <div className="mt-0.5 text-[11.5px] text-ink2">
                        Intended shelter: {m.intendedShelter}
                      </div>
                    )}
                    {m.evidenceAgeMs !== null && m.evidenceAgeMs > 30 * 60_000 && (
                      <div className="mt-0.5 text-[10.5px] text-ink3">
                        Last evidence {(m.evidenceAgeMs / 3600000).toFixed(1)}h ago — not current
                      </div>
                    )}
                    {m.status === "requesting_assistance" && (
                      <div className="mt-0.5 text-[11px] font-semibold text-red">
                        Active emergency request — contact responders
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {displayStatus && displayStatus.members.some((m) => m.deviceId === getDeviceId()) && (
              <div className="flex gap-2">
                <button
                  className="btn btn-secondary flex-1"
                  onClick={() => void toggleShare()}
                  disabled={busy}
                >
                  {busy ? (
                    <Loader2 size={14} className="mr-1.5 inline animate-spin" />
                  ) : sharing ? (
                    <X size={14} className="mr-1.5 inline" />
                  ) : (
                    <ShieldCheck size={14} className="mr-1.5 inline" />
                  )}
                  {sharing ? "Revoke location sharing" : "Share my location (voluntary)"}
                </button>
              </div>
            )}
            {groupId && (
              <div className="rounded-xl border border-line bg-surface2 p-3">
                <p className="text-[12px] font-medium text-ink2">Invite a family member</p>
                <p className="mt-0.5 text-[10.5px] text-ink3">
                  Share this token (72h validity) — they join from their device.
                </p>
                <InviteTokenRow groupId={groupId} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function InviteTokenRow({ groupId }: { groupId: string }) {
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const generate = async () => {
    setBusy(true);
    try {
      const res = await api.familyInvite(groupId, { createdBy: getDeviceId() });
      setToken(res.token);
    } catch {
      toast("Could not create invite", "Check your connection.", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1.5">
      {token ? (
        <button
          className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-left font-mono text-[11px] text-ink"
          onClick={() => {
            void navigator.clipboard?.writeText(token);
            toast("Invite token copied", "Share privately with your family member.", "ok");
          }}
        >
          {token} <span className="text-ink3">(tap to copy)</span>
        </button>
      ) : (
        <button
          className="btn btn-secondary w-full"
          disabled={busy}
          onClick={() => void generate()}
        >
          {busy ? (
            <Loader2 size={14} className="mr-1.5 inline animate-spin" />
          ) : (
            <UserPlus size={14} className="mr-1.5 inline" />
          )}{" "}
          Generate invite token
        </button>
      )}
    </div>
  );
}
