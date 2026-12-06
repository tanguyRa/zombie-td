// Fetching the buildings, water areas and bridges of map blocks from Overpass.
//
// Geometry is kept in lat/lon (as Overpass returns it), so a cached block is
// reusable for any match centre. Each building belongs to exactly one block:
// the block containing its anchor vertex, the lexicographically smallest
// (lat, then lon) vertex of its ring. The anchor is a vertex, so it lies in
// its block's (padded) query box and Overpass `way(bbox)` always returns the
// way for that block's own query, whatever the batching; it does not depend
// on the ring's starting vertex or direction. A query returns every way
// touching any of its boxes; ways anchored in another block are dropped
// (that block's own query returns them). A vertex mean or centroid would
// not do: it can lie in a block that no vertex or segment of the way enters.
//
// Water areas and bridges are long (a river crosses many blocks), so each
// block keeps its own part instead: every water ring and bridge line touching
// the block's query box is clipped to that box, in lat/lon. A way touching
// the box is in that block's query whatever the batch, so the clipped parts
// don't depend on the batching either. A block lying wholly inside a water
// area touches none of its ways, so the query also asks for the water areas
// containing each block's centre (Overpass `is_in`); clipped, such an area is
// the whole block. An area found that way for one block and not touching
// another clips to nothing there, so the batching still does not matter.

import { blockAt, blockLatLonBounds, type BlockId } from "./blocks";
import { clipConvex, floorsOf, kindOf, overpassQuery, type BuildingKind, type FetchFn, type LatLonPt, type OsmWay, type Pt } from "./osm";

/// One building as cached: OSM way id, derived kind and floors, and the outer
/// ring as flat `[lat0, lon0, lat1, lon1, ...]`, not closed.
export interface RawBuilding {
  id: number;
  kind: BuildingKind;
  floors: number;
  ring: number[];
}

/// A block's water and bridges, clipped to its query box: each water area
/// is a list of rings (flat `[lat0, lon0, lat1, lon1, ...]`, not closed; a
/// point is water inside an odd number of them), each bridge a flat polyline.
export interface BlockWater {
  water: number[][][];
  bridges: number[][];
}

/// Everything fetched for one block.
export interface RawBlock extends BlockWater {
  buildings: RawBuilding[];
}

/// Padding (degrees, ~0.1 m) added to each block box in the query, so a way
/// lying exactly on an edge is never missed by float formatting.
const BBOX_PAD_DEG = 1e-6;

/// The block's query box: its lat/lon bounds grown by `BBOX_PAD_DEG`.
function queryBox(id: BlockId) {
  const b = blockLatLonBounds(id);
  return { south: b.south - BBOX_PAD_DEG, west: b.west - BBOX_PAD_DEG, north: b.north + BBOX_PAD_DEG, east: b.east + BBOX_PAD_DEG };
}

export interface OverpassOptions {
  fetch?: FetchFn;
  signal?: AbortSignal;
  /// Once aborted, no further endpoint is tried (see `overpassQuery`).
  stop?: AbortSignal;
  urls?: string[];
  /// Per-endpoint limit (default `OVERPASS_REQUEST_TIMEOUT_MS`).
  timeoutMs?: number;
}

const WATER_FILTERS = ['["natural"="water"]', '["waterway"="riverbank"]'];

/// The Overpass QL query for the buildings, water areas and road bridges of
/// these blocks (a union of boxes), plus the water areas containing each
/// block's centre: a block lying wholly inside a lake or wide river touches
/// none of its ways, so the box alone would load it dry.
export function blocksQuery(ids: BlockId[]): string {
  const centres = ids.map((id, i) => {
    const b = blockLatLonBounds(id);
    return `is_in(${(b.south + b.north) / 2},${(b.west + b.east) / 2})->.a${i};`;
  });
  const parts = ids.map((id, i) => {
    const b = queryBox(id);
    const box = `(${b.south},${b.west},${b.north},${b.east});`;
    const inBox = ['way["building"]', ...WATER_FILTERS.flatMap((f) => [`way${f}`, `rel${f}`]), 'way["highway"]["bridge"]'].map((f) => f + box);
    const around = WATER_FILTERS.flatMap((f) => [`way(pivot.a${i})${f};`, `rel(pivot.a${i})${f};`]);
    return [...inBox, ...around].join("");
  });
  return `[out:json][timeout:80];${centres.join("")}(${parts.join("")});out tags geom;`;
}

export function isWater(tags: Record<string, string> = {}): boolean {
  return tags.natural === "water" || tags.waterway === "riverbank";
}

export function isBridge(tags: Record<string, string> = {}): boolean {
  return tags.highway !== undefined && tags.bridge !== undefined && tags.bridge !== "no";
}

const samePt = (a: LatLonPt, b: LatLonPt) => a.lat === b.lat && a.lon === b.lon;

/// Closed rings (not closed: the repeated first vertex dropped) joined from
/// way geometries end to end, as the outer and inner members of a
/// multipolygon are. Pieces that don't close a ring are dropped.
export function stitchRings(parts: LatLonPt[][]): LatLonPt[][] {
  const left = parts.filter((p) => p.length >= 2).map((p) => p.slice());
  const rings: LatLonPt[][] = [];
  while (left.length) {
    const ring = left.shift()!;
    while (!samePt(ring[0], ring[ring.length - 1])) {
      const end = ring[ring.length - 1];
      const k = left.findIndex((p) => samePt(p[0], end) || samePt(p[p.length - 1], end));
      if (k < 0) break;
      const p = left.splice(k, 1)[0];
      ring.push(...(samePt(p[0], end) ? p : p.reverse()).slice(1));
    }
    if (ring.length >= 4 && samePt(ring[0], ring[ring.length - 1])) rings.push(ring.slice(0, -1));
  }
  return rings;
}

/// The part of segment p–q inside the box as [t0, t1] (Liang–Barsky), or null.
function clipSegment(p: Pt, q: Pt, [s, w, n, e]: number[]): [number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const d = [q[0] - p[0], q[1] - p[1]];
  for (const [pp, qq] of [[-d[0], p[0] - s], [d[0], n - p[0]], [-d[1], p[1] - w], [d[1], e - p[1]]]) {
    if (pp === 0) {
      if (qq < 0) return null;
    } else if (pp < 0) t0 = Math.max(t0, qq / pp);
    else t1 = Math.min(t1, qq / pp);
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/// A polyline clipped to the box: the pieces inside, each flat lat/lon.
export function clipPolyline(line: Pt[], box: number[]): number[][] {
  const pieces: number[][] = [];
  let cur: number[] | null = null;
  const at = (p: Pt, q: Pt, t: number): Pt => (t === 0 ? p : t === 1 ? q : [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
  for (let i = 0; i + 1 < line.length; i++) {
    const t = clipSegment(line[i], line[i + 1], box);
    if (!t) {
      cur = null;
      continue;
    }
    const a = at(line[i], line[i + 1], t[0]);
    const b = at(line[i], line[i + 1], t[1]);
    if (!cur || t[0] > 0) {
      cur = [a[0], a[1]];
      pieces.push(cur);
    }
    cur.push(b[0], b[1]);
    if (t[1] < 1) cur = null;
  }
  return pieces;
}

/// The water areas and bridges of these blocks, each clipped to the
/// block's query box. Elements are taken ways first, then relations, each
/// by id (duplicates dropped), so the result does not depend on the order
/// Overpass answers in.
export function waterOfBlocks(elements: OsmWay[], ids: BlockId[]): Map<BlockId, BlockWater> {
  const seen = new Set<string>();
  const els = elements
    .filter((el) => (el.type === "way" || el.type === "relation") && !seen.has(`${el.type}${el.id}`) && seen.add(`${el.type}${el.id}`))
    .sort((a, b) => Number(a.type === "relation") - Number(b.type === "relation") || a.id - b.id);
  const areas: LatLonPt[][][] = [];
  const lines: LatLonPt[][] = [];
  for (const el of els) {
    if (isWater(el.tags)) {
      const parts = el.type === "way" ? [el.geometry ?? []] : (el.members ?? []).filter((m) => m.type === "way").map((m) => m.geometry ?? []);
      const rings = stitchRings(parts);
      if (rings.length) areas.push(rings);
    } else if (el.type === "way" && isBridge(el.tags) && (el.geometry?.length ?? 0) >= 2) {
      lines.push(el.geometry!);
    }
  }
  const out = new Map<BlockId, BlockWater>();
  for (const id of ids) {
    const b = queryBox(id);
    const box = [b.south, b.west, b.north, b.east];
    const rect: Pt[] = [[b.south, b.west], [b.north, b.west], [b.north, b.east], [b.south, b.east]];
    const water: number[][][] = [];
    for (const rings of areas) {
      const kept = rings.map((r) => clipConvex(r.map((p): Pt => [p.lat, p.lon]), rect)).filter((r) => r.length >= 3);
      if (kept.length) water.push(kept.map((r) => r.flat()));
    }
    const bridges = lines.flatMap((l) => clipPolyline(l.map((p): Pt => [p.lat, p.lon]), box));
    out.set(id, { water, bridges });
  }
  return out;
}

/// A way as a cached building plus the block that owns it, or null when it
/// has no usable ring (fewer than 3 distinct vertices).
export function rawBuildingOf(w: OsmWay): { block: BlockId; building: RawBuilding } | null {
  const g = w.geometry;
  if (w.type !== "way" || !g || g.length < 4) return null;
  const pts = g.slice();
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (first.lat === last.lat && first.lon === last.lon) pts.pop();
  if (pts.length < 3) return null;
  let anchor = pts[0];
  const ring: number[] = [];
  for (const p of pts) {
    if (p.lat < anchor.lat || (p.lat === anchor.lat && p.lon < anchor.lon)) anchor = p;
    ring.push(p.lat, p.lon);
  }
  const tags = w.tags ?? {};
  return {
    block: blockAt(anchor.lat, anchor.lon),
    building: { id: w.id, kind: kindOf(tags), floors: floorsOf(tags), ring },
  };
}

/// Split Overpass elements into the given blocks (each sorted by building
/// id, duplicates removed). Blocks with no buildings map to `[]`; elements
/// owned by other blocks are dropped.
export function assignToBlocks(elements: OsmWay[], ids: BlockId[]): Map<BlockId, RawBuilding[]> {
  const out = new Map<BlockId, RawBuilding[]>(ids.map((id) => [id, []]));
  const seen = new Set<number>();
  for (const el of elements) {
    if (seen.has(el.id) || el.tags?.building === undefined) continue;
    const r = rawBuildingOf(el);
    if (!r) continue;
    const list = out.get(r.block);
    if (!list) continue;
    seen.add(el.id);
    list.push(r.building);
  }
  for (const list of out.values()) list.sort((a, b) => a.id - b.id);
  return out;
}

/// Fetch the buildings, water and bridges of a batch of blocks in one Overpass query.
export async function fetchBlocks(ids: BlockId[], opts: OverpassOptions = {}): Promise<Map<BlockId, RawBlock>> {
  const elements = await overpassQuery(blocksQuery(ids), opts);
  const buildings = assignToBlocks(elements, ids);
  const water = waterOfBlocks(elements, ids);
  return new Map(ids.map((id) => [id, { buildings: buildings.get(id)!, ...water.get(id)! }]));
}
