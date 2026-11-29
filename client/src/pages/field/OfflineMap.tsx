import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CloudDownload, Loader2, Navigation, RefreshCw, Search, Trash2 } from "lucide-react";
import { type StyleSpecification } from "maplibre-gl";
import MapLibreCanvas from "../../components/MapLibreCanvas";
import { toast } from "../../lib/toast";
import { api } from "../../lib/api";
import {
  downloadPack,
  installedPacks,
  readPack,
  removePack,
  type InstalledPack,
} from "../../lib/mappacks";
import { useNet } from "../../lib/store";
import { getLocation } from "../../lib/geo";
import { routeToWorkerMessage } from "../../lib/routingClient";

type PackArchive = {
  meta: {
    packId: string;
    version: number;
    name: string;
    bbox: [number, number, number, number];
    license: string;
    provenance: string;
    roadNodes: number;
    roadEdges: number;
  };
  style: unknown;
  layers: Record<string, unknown>;
  graph: {
    nodes: Array<{ id: number; lat: number; lng: number }>;
    edges: Array<{ a: number; b: number; class: string; name?: string }>;
  };
  search: Array<{ name: string; kind: string; lat: number; lng: number }>;
};

/** Offline map: packs, search, route, proximity warnings. Everything here
 * works with zero connectivity once a pack is installed. */
export default function OfflineMap() {
  const myLocation = useRef<{ lat: number; lng: number } | null>(null);
  const [installed, setInstalled] = useState<InstalledPack[]>([]);
  const [portalPacks, setPortalPacks] = useState<
    Array<{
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
    }>
  >([]);
  const [active, setActive] = useState<PackArchive | null>(null);
  const [progress, setProgress] = useState<{
    received: number;
    total: number;
    phase: string;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [routeInfo, setRouteInfo] = useState<{
    distanceM: number;
    durationS: number;
    limitations: string;
    ok: boolean;
    hazardsOnRoute: Array<{ kind: string; verification: string }>;
  } | null>(null);
  const [routing, setRouting] = useState(false);
  const [flyTo, setFlyTo] = useState<{ lat: number; lng: number; zoom?: number } | undefined>();
  const [nearbyWarn, setNearbyWarn] = useState<string | null>(null);
  const shelters = useNet((s) => s.shelters);

  const refresh = useCallback(async () => {
    setInstalled(await installedPacks());
    try {
      setPortalPacks((await api.packs()).packs);
    } catch {
      /* portal unreachable — offline use continues */
    }
  }, []);

  useEffect(() => {
    void refresh();
    void getLocation().then((loc) => {
      if (loc) myLocation.current = { lat: loc.lat, lng: loc.lng };
    });
  }, [refresh]);

  const openPack = useCallback(async (packId: string) => {
    const pack = await readPack(packId);
    if (!pack) {
      toast("Pack unreadable", "The archive was corrupted and removed — download again.", "error");
      return;
    }
    setActive(pack);
  }, []);

  useEffect(() => {
    if (installed.length > 0 && !active) void openPack(installed[0].meta.packId);
  }, [installed, active, openPack]);

  const download = async (pack: (typeof portalPacks)[number]) => {
    try {
      setProgress({ received: 0, total: pack.sizeBytes, phase: "downloading" });
      await downloadPack({
        url: pack.url,
        meta: pack as never,
        resume: true,
        onProgress: (p) => setProgress({ ...p }),
      });
      toast("Map pack installed", `${pack.name} ready for offline use.`, "ok");
      await refresh();
      void openPack(pack.packId);
    } catch (err) {
      toast("Download failed", err instanceof Error ? err.message : "unknown error", "error");
    } finally {
      setProgress(null);
    }
  };

  const del = async (packId: string) => {
    await removePack(packId);
    if (active?.meta.packId === packId) setActive(null);
    await refresh();
    toast("Pack removed", "Storage reclaimed.", "ok");
  };

  const searchResults = useMemo(() => {
    if (!active || query.trim().length < 2) return [];
    const q = query.trim().toLowerCase();
    return active.search.filter((s) => s.name.toLowerCase().includes(q)).slice(0, 6);
  }, [active, query]);

  // Proximity warnings: active danger zones + responder-verified hazards near the user.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      if (!myLocation.current) return;
      try {
        const zones = (await api.dangerZones()) as Array<{
          name: string;
          points: Array<{ lat: number; lng: number }>;
        }>;
        const hazards = (await api.hazards2("active")) as Array<{
          id: string;
          kind: string;
          verification: string;
          geometry: {
            shape: string;
            lat?: number;
            lng?: number;
            radiusM?: number;
            points?: Array<{ lat: number; lng: number }>;
          };
        }>;
        const me = myLocation.current;
        const near = (p: { lat: number; lng: number }) =>
          Math.hypot(
            (p.lat - me.lat) * 111_320,
            (p.lng - me.lng) * 111_320 * Math.cos((me.lat * Math.PI) / 180),
          ) < 800;
        for (const z of zones) {
          if (z.points.some(near)) {
            if (!cancelled)
              setNearbyWarn(`Official zone: ${z.name} — you are inside a designated danger area.`);
            return;
          }
        }
        for (const h of hazards) {
          if (h.verification !== "responder_verified") continue;
          if (
            h.geometry.shape === "point" &&
            h.geometry.lat !== undefined &&
            h.geometry.lng !== undefined &&
            near({ lat: h.geometry.lat, lng: h.geometry.lng })
          ) {
            if (!cancelled) setNearbyWarn(`Verified hazard nearby: ${h.kind.replace(/_/g, " ")}`);
            return;
          }
          if (h.geometry.shape === "polygon" && h.geometry.points?.some(near)) {
            if (!cancelled)
              setNearbyWarn(`Verified hazard area nearby: ${h.kind.replace(/_/g, " ")}`);
            return;
          }
        }
        if (!cancelled) setNearbyWarn(null);
      } catch {
        /* offline — no warning data available */
      }
    };
    void check();
    const t = setInterval(check, 60_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  const requestRoute = async () => {
    if (!active || !myLocation.current) {
      toast("No location", "Enable GPS or wait for a fix to route from your position.", "error");
      return;
    }
    const evac = active.search.find((s) => s.kind === "evacuation_point");
    if (!evac) {
      toast("No evacuation point", "This pack has no evacuation point to route to.", "error");
      return;
    }
    setRouting(true);
    try {
      const result = await routeToWorkerMessage(active.graph, [], {
        from: myLocation.current,
        to: { lat: evac.lat, lng: evac.lng },
        profile: "walking",
        accessiblePreferred: false,
      });
      setRouteInfo({
        distanceM: result.distanceM,
        durationS: result.durationS,
        limitations: result.limitations,
        ok: result.ok,
        hazardsOnRoute: result.hazardsOnRoute as Array<{ kind: string; verification: string }>,
      });
      if (!result.ok) {
        toast("No safe route", "No safe route found — verify conditions locally.", "error");
      }
      const last = result.nodeIndexes.at(-1);
      const node = last !== undefined ? active.graph.nodes[last] : undefined;
      if (node) setFlyTo({ lat: node.lat, lng: node.lng, zoom: 14 });
    } finally {
      setRouting(false);
    }
  };

  const styleSpec = useMemo<StyleSpecification>(() => {
    if (!active)
      return {
        version: 8,
        sources: {},
        layers: [{ id: "bg", type: "background", paint: { "background-color": "#20242c" } }],
      };
    const style = active.style as StyleSpecification & { layers: unknown[] };
    // bind pack sources to the archived GeoJSON layers
    const styleWithSources: StyleSpecification = {
      ...style,
      sources: {
        ...(style.sources ?? {}),
        roads: { type: "geojson", data: active.layers.roads as GeoJSON.FeatureCollection },
        water: { type: "geojson", data: active.layers.water as GeoJSON.FeatureCollection },
        amenities: { type: "geojson", data: active.layers.amenities as GeoJSON.FeatureCollection },
      } as StyleSpecification["sources"],
    } as StyleSpecification;
    return styleWithSources;
  }, [active]);

  const liveLayers = useMemo(() => {
    const state = useNet.getState();
    return [
      {
        id: "live-sos",
        data: {
          type: "FeatureCollection" as const,
          features: state.sos
            .filter((s) => !s.cancelled)
            .map((s) => ({
              type: "Feature" as const,
              properties: { kind: s.kind, severity: s.severity },
              geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] },
            })),
        },
        kind: "circle" as const,
        color: "#ef4444",
      },
      {
        id: "live-hazards",
        data: {
          type: "FeatureCollection" as const,
          features: state.hazards.map((h) => ({
            type: "Feature" as const,
            properties: { kind: h.kind },
            geometry: { type: "Point" as const, coordinates: [h.lng, h.lat] },
          })),
        },
        kind: "circle" as const,
        color: "#f59e0b",
      },
      {
        id: "live-shelters",
        data: {
          type: "FeatureCollection" as const,
          features: shelters.map((s) => ({
            type: "Feature" as const,
            properties: { name: s.name },
            geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] },
          })),
        },
        kind: "circle" as const,
        color: "#34d399",
      },
    ];
  }, [shelters]);

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-line bg-surface px-4 py-3">
        <div className="flex items-center gap-2">
          <h1 className="text-[15px] font-semibold text-ink">Offline map</h1>
          {active && (
            <span className="rounded-full border border-line bg-surface2 px-2 py-0.5 text-[10.5px] text-ink2">
              {active.meta.name} · v{active.meta.version} · {active.meta.provenance}
            </span>
          )}
          <button
            className="ml-auto text-[12px] font-medium text-blue"
            onClick={() => void refresh()}
          >
            <RefreshCw size={13} className="inline" /> Refresh
          </button>
        </div>
        {active && (
          <div className="mt-2 flex gap-1.5">
            <div className="relative flex-1">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink3" />
              <input
                className="input py-1.5 pl-8 text-[13px]"
                placeholder="Search hospitals, shelters…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <button
              className="btn btn-primary btn-sm flex items-center gap-1.5"
              onClick={() => void requestRoute()}
              disabled={routing}
            >
              {routing ? <Loader2 size={14} className="animate-spin" /> : <Navigation size={14} />}
              Route
            </button>
          </div>
        )}
        {searchResults.length > 0 && (
          <div className="mt-1.5 overflow-hidden rounded-lg border border-line">
            {searchResults.map((s) => (
              <button
                key={`${s.name}-${s.lat}`}
                className="block w-full px-3 py-1.5 text-left text-[12.5px] text-ink hover:bg-surface2"
                onClick={() => {
                  setFlyTo({ lat: s.lat, lng: s.lng, zoom: 15 });
                  setQuery("");
                }}
              >
                {s.name} <span className="text-ink3">({s.kind})</span>
              </button>
            ))}
          </div>
        )}
        {nearbyWarn && (
          <div
            role="alert"
            className="mt-2 rounded-lg border border-redline bg-redbg px-3 py-2 text-[12px] text-red"
          >
            ⚠ {nearbyWarn}
          </div>
        )}
        {routeInfo && (
          <div className="mt-2 rounded-lg border border-line bg-surface2 px-3 py-2 text-[12px] leading-relaxed text-ink2">
            {routeInfo.ok ? (
              <>
                <span className="font-semibold text-ink">
                  {Math.round(routeInfo.distanceM)} m · ~
                  {Math.max(1, Math.round(routeInfo.durationS / 60))} min walk
                </span>
                {routeInfo.hazardsOnRoute.length > 0 && (
                  <span className="text-amber">
                    {" "}
                    · {routeInfo.hazardsOnRoute.length} hazard(s) near route
                  </span>
                )}
              </>
            ) : (
              <span className="font-semibold text-red">
                No safe route found on the available roads.
              </span>
            )}
            <div className="mt-1 text-[10.5px] text-ink3">{routeInfo.limitations}</div>
          </div>
        )}
      </div>

      <div className="relative min-h-0 flex-1">
        {active ? (
          <MapLibreCanvas
            styleSpec={styleSpec}
            layers={liveLayers}
            className="h-full w-full"
            flyTo={flyTo}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-[13.5px] font-medium text-ink">No map pack installed</p>
            <p className="max-w-[320px] text-[12.5px] leading-relaxed text-ink2">
              Download a regional pack below. Once installed, maps, search and evacuation routing
              work with zero connectivity. Routes are never guaranteed safe.
            </p>
          </div>
        )}
        {progress && (
          <div className="absolute inset-x-4 bottom-4 rounded-xl border border-line bg-surface/95 p-3 shadow-lg">
            <div className="flex items-center gap-2 text-[12px] text-ink2">
              <Loader2 size={13} className="animate-spin" />
              {progress.phase === "verifying"
                ? "Verifying integrity…"
                : progress.phase === "saving"
                  ? "Saving…"
                  : "Downloading"}
              <span className="ml-auto num">
                {Math.round(progress.received / 1024)} / {Math.round(progress.total / 1024)} KB
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-line">
              <div
                className="h-full rounded-full bg-blue"
                style={{ width: `${Math.min(100, (progress.received / progress.total) * 100)}%` }}
              />
            </div>
          </div>
        )}
      </div>

      <div className="max-h-[220px] overflow-y-auto border-t border-line bg-surface px-4 py-3">
        <div className="mb-2 text-[12px] font-semibold text-ink2">Map packs</div>
        {installed.length === 0 && portalPacks.length === 0 && (
          <p className="text-[12px] text-ink3">
            No packs available — connect to the portal to browse.
          </p>
        )}
        <div className="space-y-2">
          {installed.map((p) => (
            <div
              key={p.meta.packId}
              className="flex items-center gap-2 rounded-lg border border-line bg-surface2 px-3 py-2"
            >
              <button
                className="min-w-0 flex-1 text-left"
                onClick={() => void openPack(p.meta.packId)}
              >
                <div className="truncate text-[12.5px] font-medium text-ink">{p.meta.name}</div>
                <div className="text-[10.5px] text-ink3">
                  v{p.meta.version} · {p.meta.provenance} · {p.meta.roadNodes} nodes
                </div>
              </button>
              {active?.meta.packId === p.meta.packId && (
                <span className="text-[10.5px] font-semibold text-green">active</span>
              )}
              <button
                aria-label="Delete pack"
                className="text-ink3 hover:text-red"
                onClick={() => void del(p.meta.packId)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {portalPacks
            .filter(
              (p) =>
                !installed.some((i) => i.meta.packId === p.packId && i.meta.version >= p.version),
            )
            .map((p) => (
              <div
                key={p.packId}
                className="flex items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-ink">{p.name}</div>
                  <div className="text-[10.5px] text-ink3">
                    v{p.version} · {Math.round(p.sizeBytes / 1024)} KB · {p.provenance} ·{" "}
                    {p.license.slice(0, 40)}
                  </div>
                </div>
                <button
                  className="btn btn-secondary btn-sm flex items-center gap-1"
                  onClick={() => void download(p)}
                >
                  <CloudDownload size={13} /> Download
                </button>
              </div>
            ))}
        </div>
        <p className="mt-2 text-[10px] leading-snug text-ink3">
          Demo pack data is synthetic. Real regional packs are generated from OpenStreetMap — see
          docs/OFFLINE_MAPS.md for generation and ODbL attribution.
        </p>
      </div>
    </div>
  );
}
