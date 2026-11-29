import { useEffect, useRef } from "react";
import maplibregl, { type Map as MlMap, type StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

/**
 * MapLibre GL canvas — the offline-capable map surface (Phase 2).
 * The existing Leaflet MapView is untouched; this component backs the
 * offline pack view and the operational layers.
 */

export type MlLayer = {
  id: string;
  /** GeoJSON FeatureCollection for this layer. */
  data: GeoJSON.FeatureCollection;
  kind: "circle" | "line" | "fill";
  color: string;
  radius?: number;
  /** optional filter expression */
  filter?: maplibregl.FilterSpecification;
};

export default function MapLibreCanvas({
  styleSpec,
  layers,
  onReady,
  className = "",
  flyTo,
}: {
  styleSpec: StyleSpecification;
  layers: MlLayer[];
  onReady?: (map: MlMap) => void;
  className?: string;
  flyTo?: { lat: number; lng: number; zoom?: number };
}) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const ready = useRef(false);

  useEffect(() => {
    if (!container.current || mapRef.current) return;
    const map = new maplibregl.Map({
      container: container.current,
      style: styleSpec,
      center: [75.7033, 31.2537],
      zoom: 12,
      attributionControl: false,
    });
    mapRef.current = map;
    map.on("load", () => {
      ready.current = true;
      onReady?.(map);
      applyLayers();
    });
    return () => {
      map.remove();
      mapRef.current = null;
      ready.current = false;
    };
    // styleSpec intentionally only on mount (pack swaps remount via key)
  }, []);

  const applyLayers = () => {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    for (const layer of layers) {
      const sourceId = `src-${layer.id}`;
      if (map.getSource(sourceId)) {
        (map.getSource(sourceId) as maplibregl.GeoJSONSource).setData(layer.data);
        continue;
      }
      map.addSource(sourceId, { type: "geojson", data: layer.data });
      if (layer.kind === "circle") {
        map.addLayer({
          id: layer.id,
          type: "circle",
          source: sourceId,
          paint: {
            "circle-radius": layer.radius ?? 7,
            "circle-color": layer.color,
            "circle-stroke-color": "#0c0d10",
            "circle-stroke-width": 1.5,
          },
          ...(layer.filter ? { filter: layer.filter } : {}),
        });
      } else if (layer.kind === "line") {
        map.addLayer({
          id: layer.id,
          type: "line",
          source: sourceId,
          paint: { "line-color": layer.color, "line-width": 3 },
        });
      } else {
        map.addLayer({
          id: layer.id,
          type: "fill",
          source: sourceId,
          paint: {
            "fill-color": layer.color,
            "fill-opacity": 0.25,
            "fill-outline-color": layer.color,
          },
        });
      }
    }
  };

  useEffect(() => {
    applyLayers();
  }, [layers]);

  useEffect(() => {
    if (!flyTo || !mapRef.current || !ready.current) return;
    mapRef.current.flyTo({ center: [flyTo.lng, flyTo.lat], zoom: flyTo.zoom ?? 14, duration: 800 });
  }, [flyTo]);

  return <div ref={container} className={className} />;
}
