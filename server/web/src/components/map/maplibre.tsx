/*
 * MapLibre GL glue for the map pages. Only modules loaded on map pages import this file, so the map library
 * (about 1 MB) stays out of the main bundle.
 *
 * Pattern: a page creates the map with useMapLibre(), declares all its GeoJSON layers once with useLayers() (the
 * declaration order is the drawing order), then feeds data with useSourceData() and toggles with useVisibility().
 */
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import {
  type AddLayerObject,
  type GeoJSONSource,
  type MapLayerMouseEvent,
  MapLibreMap,
  Marker,
  NavigationControl,
  Popup,
  ScaleControl,
  setWorkerUrl,
} from "maplibre-gl";
import { useComputedColorScheme } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { type Bounds, baseStyle } from "../../lib/geo";

// The worker is a separate file in MapLibre 6; Vite gives it a URL of its own.
setWorkerUrl(workerUrl);

const EMPTY = { type: "FeatureCollection" as const, features: [] };

export type { MapLibreMap };

/**
 * Creates the map in `el` (pass the element from a callback ref, so a container mounted later works too); null
 * until its style has loaded. Follows the light/dark theme.
 */
export function useMapLibre(el: HTMLDivElement | null, opts: { center?: [number, number]; zoom?: number } = {}): MapLibreMap | null {
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const dark = useComputedColorScheme("light") === "dark";
  const darkRef = useRef(dark);
  darkRef.current = dark;

  useEffect(() => {
    if (!el) return;
    const m = new MapLibreMap({
      container: el,
      style: baseStyle(darkRef.current),
      center: opts.center ?? [0, 20],
      zoom: opts.zoom ?? 1.5,
      attributionControl: { compact: true },
      maxZoom: 19,
    });
    m.addControl(new NavigationControl({ showCompass: false }), "top-right");
    m.addControl(new ScaleControl({ unit: "metric" }), "bottom-right");
    let alive = true;
    // Ready as soon as the style is (overlays can be added); "load" would also wait for the first tiles.
    const ready = () => {
      if (alive) setMap(m);
    };
    if (m.isStyleLoaded()) ready();
    else m.once("style.load", ready);
    return () => {
      alive = false;
      setMap(null);
      m.remove();
    };
    // Created once per container; the camera options are only the start.
  }, [el]);

  useEffect(() => {
    if (!map) return;
    map.setPaintProperty("osm", "raster-brightness-max", dark ? 0.62 : 1);
    map.setPaintProperty("osm", "raster-saturation", dark ? -0.35 : 0);
  }, [map, dark]);

  return map;
}

export interface LayerGroup {
  source: string;
  layers: AddLayerObject[];
}

/** Adds the GeoJSON sources and layers once, in the given order (bottom first). */
export function useLayers(map: MapLibreMap | null, groups: LayerGroup[]): void {
  const once = useRef(groups);
  useEffect(() => {
    if (!map) return;
    for (const g of once.current) {
      if (!map.getSource(g.source)) map.addSource(g.source, { type: "geojson", data: EMPTY });
      for (const l of g.layers) if (!map.getLayer(l.id)) map.addLayer(l);
    }
  }, [map]);
}

export function useSourceData(map: MapLibreMap | null, source: string, data: unknown): void {
  useEffect(() => {
    if (!map) return;
    const src = map.getSource(source) as GeoJSONSource | undefined;
    void src?.setData((data ?? EMPTY) as Parameters<GeoJSONSource["setData"]>[0]);
  }, [map, source, data]);
}

export function useVisibility(map: MapLibreMap | null, layerIds: string[], visible: boolean): void {
  const key = layerIds.join(",");
  useEffect(() => {
    if (!map) return;
    for (const id of key.split(",")) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", visible ? "visible" : "none");
  }, [map, key, visible]);
}

/**
 * A popup that follows the pointer over the given layers; `html` builds its body from the feature's properties.
 * No layers: no popup (a layer whose popup another one stands in for).
 */
export function useHoverPopup(map: MapLibreMap | null, layerIds: string[], html: (props: Record<string, unknown>) => string): void {
  const htmlRef = useRef(html);
  htmlRef.current = html;
  const key = layerIds.join(",");
  useEffect(() => {
    if (!map || key === "") return;
    const popup = new Popup({ closeButton: false, closeOnClick: false, maxWidth: "300px", offset: 12 });
    const ids = key.split(",");
    const move = (e: MapLayerMouseEvent) => {
      const f = e.features?.[0];
      if (!f) return;
      map.getCanvas().style.cursor = "pointer";
      popup.setLngLat(e.lngLat).setHTML(htmlRef.current((f.properties ?? {}) as Record<string, unknown>)).addTo(map);
    };
    const leave = () => {
      map.getCanvas().style.cursor = "";
      popup.remove();
    };
    for (const id of ids) {
      map.on("mousemove", id, move);
      map.on("mouseleave", id, leave);
    }
    return () => {
      for (const id of ids) {
        map.off("mousemove", id, move);
        map.off("mouseleave", id, leave);
      }
      popup.remove();
    };
  }, [map, key]);
}

export interface MarkerItem {
  id: string;
  lon: number;
  lat: number;
  /** Pixel offset (to separate markers at the same place). */
  offset?: [number, number];
  /** Builds the marker's element; called again when `key` changes. */
  element: () => HTMLElement;
  key: string;
  onClick?: () => void;
  draggable?: boolean;
  onDragEnd?: (lon: number, lat: number) => void;
}

/** HTML markers (units, phones: few, and they need labels without a glyph server). */
export function useMarkers(map: MapLibreMap | null, items: MarkerItem[]): void {
  const live = useRef(new Map<string, { marker: Marker; key: string }>());
  useEffect(() => {
    if (!map) return;
    const seen = new Set<string>();
    for (const it of items) {
      seen.add(it.id);
      const cur = live.current.get(it.id);
      if (cur && cur.key === it.key) {
        cur.marker.setLngLat([it.lon, it.lat]);
        continue;
      }
      cur?.marker.remove();
      const el = it.element();
      if (it.onClick) {
        el.style.cursor = "pointer";
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          it.onClick?.();
        });
      }
      const marker = new Marker({ element: el, anchor: "center", draggable: !!it.draggable, offset: it.offset }).setLngLat([it.lon, it.lat]).addTo(map);
      if (it.onDragEnd) {
        const cb = it.onDragEnd;
        marker.on("dragend", () => {
          const p = marker.getLngLat();
          cb(p.lng, p.lat);
        });
      }
      live.current.set(it.id, { marker, key: it.key });
    }
    for (const [id, m] of live.current) {
      if (!seen.has(id)) {
        m.marker.remove();
        live.current.delete(id);
      }
    }
  }, [map, items]);
  useEffect(() => {
    const markers = live.current;
    return () => {
      for (const m of markers.values()) m.marker.remove();
      markers.clear();
    };
  }, [map]);
}

export function fitTo(map: MapLibreMap, b: Bounds, animate = true): void {
  map.fitBounds(b, { padding: 60, maxZoom: 17, duration: animate ? 600 : 0 });
}

/* ---------------------------------------------------------------- marker elements */

function labelEl(text: string): HTMLElement {
  const l = document.createElement("div");
  l.textContent = text;
  l.style.cssText =
    "position:absolute;top:100%;left:50%;transform:translateX(-50%);margin-top:2px;white-space:nowrap;font:600 11px/1.2 system-ui,sans-serif;" +
    "color:#1a1b1e;background:rgba(255,255,255,.85);padding:0 4px;border-radius:3px;pointer-events:none;";
  return l;
}

/*
 * Marker roots set no `position`: MapLibre's class (.maplibregl-marker) makes them absolute, which also anchors
 * their label. An inline `position:relative` would put each marker in the document flow, below the ones before it.
 */

/** A unit: a dot in its role/online colour; a fixed-position unit is a diamond. */
export function unitMarkerEl(name: string, color: string, fixed: boolean, title: string, selected = false): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "width:16px;height:16px;";
  el.title = title;
  const dot = document.createElement("div");
  dot.style.cssText =
    `width:16px;height:16px;background:${color};border:2px solid ${selected ? "#000" : "#fff"};box-shadow:0 1px 3px rgba(0,0,0,.45);` +
    (fixed ? "border-radius:3px;transform:rotate(45deg) scale(.85);" : "border-radius:50%;");
  el.appendChild(dot);
  el.appendChild(labelEl(name));
  return el;
}

/** A phone: a small rounded rectangle. */
export function phoneMarkerEl(name: string, online: boolean, title: string): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "width:12px;height:18px;";
  el.title = title;
  const body = document.createElement("div");
  body.style.cssText = `width:12px;height:18px;border-radius:3px;background:${online ? "#1864ab" : "#868e96"};border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.45);box-sizing:border-box;`;
  el.appendChild(body);
  el.appendChild(labelEl(name));
  return el;
}

/** A SegAP router: a small router box with two antennas; a typed place is marked with a diamond, a live one with a circle. */
export function routerMarkerEl(name: string, online: boolean, title: string, live = false): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "width:22px;height:18px;";
  el.title = title;
  el.dataset["kind"] = "router";
  const color = online ? "#862e9c" : "#868e96";
  el.innerHTML =
    `<svg width="22" height="18" viewBox="0 0 22 18" aria-hidden="true" style="display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))">` +
    `<path d="M6 8V2M16 8V2" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/>` +
    `<path d="M6 8V2M16 8V2" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>` +
    `<rect x="1.5" y="8" width="19" height="8.5" rx="2.5" fill="${color}" stroke="#fff" stroke-width="1.6"/>` +
    (live ? `<circle cx="11" cy="12.3" r="2.6" fill="#fff"/></svg>` : `<path d="M11 9.3l3 3-3 3-3-3z" fill="#fff"/></svg>`);
  el.appendChild(labelEl(name));
  return el;
}

/** A pin for a position being chosen (fixed position). */
export function pinMarkerEl(title: string): HTMLElement {
  const el = document.createElement("div");
  el.title = title;
  el.style.cssText =
    "width:20px;height:20px;border-radius:50% 50% 50% 0;background:#e8590c;border:2px solid #fff;transform:rotate(-45deg);box-shadow:0 1px 4px rgba(0,0,0,.5);";
  return el;
}

/** The selected track point. */
export function cursorMarkerEl(): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "width:14px;height:14px;border-radius:50%;background:#fff;border:3px solid #1a1b1e;box-shadow:0 0 0 2px #fff;pointer-events:none;";
  return el;
}

/**
 * Pixel offsets that stack markers sharing a place (about a metre) downwards, so their labels stay readable:
 * the first keeps its spot, the next ones move 40 px each.
 */
export function spreadOffsets(items: { id: string; lat: number; lon: number }[]): Map<string, [number, number]> {
  const seen = new Map<string, number>();
  const out = new Map<string, [number, number]>();
  for (const it of items) {
    const key = `${it.lat.toFixed(5)},${it.lon.toFixed(5)}`;
    const k = seen.get(key) ?? 0;
    seen.set(key, k + 1);
    if (k > 0) out.set(it.id, [0, k * 40]);
  }
  return out;
}
