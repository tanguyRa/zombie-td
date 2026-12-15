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
// Water areas are long (a river crosses many blocks), so each block keeps
// its own part instead: every water ring touching the block's query box is
// clipped to that box, in lat/lon. Bridges are short single ways, so a block
// keeps every bridge line touching its box, whole. A way touching the box is
// in that block's query whatever the batch, so neither depends on the
// batching. A block lying wholly inside a water area touches none of its
// ways, so the query also asks for the water areas containing each block's
// centre (Overpass `is_in`); clipped, such an area is the whole block. An area found that way for one block and not touching
// another clips to nothing there, so the batching still does not matter.
//
// Barriers (walls, fences, hedges, tree rows) are kept like bridges: every
// barrier line touching the block's box, whole, tagged with its kind. Gate
// nodes belong to the block containing them (`blockAt`), so to exactly one.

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

/// A block's water, clipped to its query box, and the bridges touching it,
/// whole: each water area is a list of rings (flat `[lat0, lon0, lat1, lon1,
/// ...]`, not closed; a point is water inside an odd number of them), each
/// bridge a flat polyline.
export interface BlockWater {
  water: number[][][];
  bridges: number[][];
}

/// The linear obstacles of OpenStreetMap (DECISIONS.md, "OSM walls").
export type BarrierKind = "wall" | "fence" | "hedge" | "tree_row";

/// A block's barrier lines touching its box, whole (each a flat
/// `[lat0, lon0, lat1, lon1, ...]` polyline with its kind), and the gate
/// nodes inside it (`[lat, lon]` each), both in OSM id order.
export interface BlockBarriers {
  barriers: { kind: BarrierKind; line: number[] }[];
  gates: number[][];
}

/// Everything fetched for one block.
export interface RawBlock extends BlockWater, BlockBarriers {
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

/// OSM `barrier` values of each barrier kind (walls also `man_made=wall`,
/// tree rows `natural=tree_row`), and of gates.
const BARRIER_TAGS: [BarrierKind, string[]][] = [
  ["wall", ["wall", "retaining_wall", "city_wall"]],
  ["fence", ["fence", "railing", "wire_fence", "chain", "handrail"]],
  ["hedge", ["hedge"]],
];
const GATE_TAGS = ["gate", "lift_gate", "swing_gate", "sliding_gate", "kissing_gate"];
const oneOf = (values: string[]) => `~"^(${values.join("|")})$"`;
const BARRIER_FILTERS = [
  `way["barrier"${oneOf(BARRIER_TAGS.flatMap(([, v]) => v))}]`,
  'way["man_made"="wall"]',
  'way["natural"="tree_row"]',
  `node["barrier"${oneOf(GATE_TAGS)}]`,
];

/// The barrier kind of a way's tags, or null.
export function barrierKindOf(tags: Record<string, string> = {}): BarrierKind | null {
  if (tags.man_made === "wall") return "wall";
  for (const [kind, values] of BARRIER_TAGS) if (values.includes(tags.barrier)) return kind;
  return tags.natural === "tree_row" ? "tree_row" : null;
}

export function isGate(tags: Record<string, string> = {}): boolean {
  return GATE_TAGS.includes(tags.barrier);
}

/// The Overpass QL query for the buildings, water areas, road bridges,
/// barrier lines and gates of these blocks (a union of boxes), plus the water areas containing each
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
    const inBox = ['way["building"]', ...WATER_FILTERS.flatMap((f) => [`way${f}`, `rel${f}`]), 'way["highway"]["bridge"]', ...BARRIER_FILTERS].map((f) => f + box);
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

/// Whether segment p–q meets the closed box [s, w, n, e] (Liang–Barsky:
/// the segment's parameter range inside each edge's half-plane stays non-empty).
export function segmentMeetsBox(p: Pt, q: Pt, [s, w, n, e]: number[]): boolean {
  let t0 = 0;
  let t1 = 1;
  const d = [q[0] - p[0], q[1] - p[1]];
  for (const [pp, qq] of [[-d[0], p[0] - s], [d[0], n - p[0]], [-d[1], p[1] - w], [d[1], e - p[1]]]) {
    if (pp === 0) {
      if (qq < 0) return false;
    } else if (pp < 0) t0 = Math.max(t0, qq / pp);
    else t1 = Math.min(t1, qq / pp);
    if (t0 > t1) return false;
  }
  return true;
}

/// The water areas of these blocks, each clipped to the block's query box,
/// and the bridges touching it, whole. Elements are taken ways first, then
/// relations, each by id (duplicates dropped), so the result does not depend
/// on the order Overpass answers in.
export function waterOfBlocks(elements: OsmWay[], ids: BlockId[]): Map<BlockId, BlockWater> {
  const seen = new Set<string>();
  const els = elements
    .filter((el) => (el.type === "way" || el.type === "relation") && !seen.has(`${el.type}${el.id}`) && seen.add(`${el.type}${el.id}`))
    .sort((a, b) => Number(a.type === "relation") - Number(b.type === "relation") || a.id - b.id);
  const areas: LatLonPt[][][] = [];
  const lines: Pt[][] = [];
  for (const el of els) {
    if (isWater(el.tags)) {
      const parts = el.type === "way" ? [el.geometry ?? []] : (el.members ?? []).filter((m) => m.type === "way").map((m) => m.geometry ?? []);
      const rings = stitchRings(parts);
      if (rings.length) areas.push(rings);
    } else if (el.type === "way" && isBridge(el.tags) && (el.geometry?.length ?? 0) >= 2) {
      lines.push(el.geometry!.map((p): Pt => [p.lat, p.lon]));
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
    const bridges = lines.filter((l) => l.some((p, i) => i > 0 && segmentMeetsBox(l[i - 1], p, box))).map((l) => l.flat());
    out.set(id, { water, bridges });
  }
  return out;
}

/// The barrier lines touching each block's query box, whole, and the gates
/// inside each block (`blockAt`), both in OSM id order (duplicates dropped),
/// so the result does not depend on the batching or the answer's order.
export function barriersOfBlocks(elements: OsmWay[], ids: BlockId[]): Map<BlockId, BlockBarriers> {
  const lines = new Map<number, { kind: BarrierKind; pts: Pt[] }>();
  const gates = new Map<number, Pt>();
  for (const el of elements) {
    const kind = barrierKindOf(el.tags);
    if (el.type === "way" && kind && (el.geometry?.length ?? 0) >= 2) lines.set(el.id, { kind, pts: el.geometry!.map((p): Pt => [p.lat, p.lon]) });
    else if (el.type === "node" && isGate(el.tags) && el.lat !== undefined && el.lon !== undefined) gates.set(el.id, [el.lat, el.lon]);
  }
  const sortedLines = [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
  const sortedGates = [...gates.entries()].sort((a, b) => a[0] - b[0]).map(([, g]) => g);
  const out = new Map<BlockId, BlockBarriers>();
  for (const id of ids) {
    const b = queryBox(id);
    const box = [b.south, b.west, b.north, b.east];
    out.set(id, {
      barriers: sortedLines.filter(({ pts }) => pts.some((p, i) => i > 0 && segmentMeetsBox(pts[i - 1], p, box))).map(({ kind, pts }) => ({ kind, line: pts.flat() })),
      gates: sortedGates.filter(([lat, lon]) => blockAt(lat, lon) === id),
    });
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

/// Fetch the buildings, water, bridges, barriers and gates of a batch of blocks in one Overpass query.
export async function fetchBlocks(ids: BlockId[], opts: OverpassOptions = {}): Promise<Map<BlockId, RawBlock>> {
  const elements = await overpassQuery(blocksQuery(ids), opts);
  const buildings = assignToBlocks(elements, ids);
  const water = waterOfBlocks(elements, ids);
  const barriers = barriersOfBlocks(elements, ids);
  return new Map(ids.map((id) => [id, { buildings: buildings.get(id)!, ...water.get(id)!, ...barriers.get(id)! }]));
}
