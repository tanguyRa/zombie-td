// The checks on an uploaded map block (POST /api/blocks): the server can't
// tell a real block from a made-up one without Overpass, so it checks that
// the block has the shape the browser makes from Overpass (overpass.ts) and
// rebuilds it field by field, so nothing it stores can break a client's
// `projectBlock` (DECISIONS.md, "The shared map cache").
import { blockAt, blockLatLonBounds, blockRowCol } from "../src/map/blocks";
import { makeCachedBlock, SCHEMA_VERSION, type CachedBlock } from "../src/map/cache";
import { BLOCK_MARGIN_M } from "../src/map/chunks";
import { METERS_PER_DEG_LAT, metersPerDegLon, type BuildingKind, type Pt } from "../src/map/osm";
import { segmentMeetsBox, type BarrierKind, type RawBuilding } from "../src/map/overpass";

/// The bounds of a block's content (LIMITS in api.ts).
export interface BlockLimits {
  /// Buildings one block may hold.
  blockBuildings: number;
  /// Vertices of one building ring, bridge or barrier line (one OSM way:
  /// OpenStreetMap caps a way at 2000 nodes).
  wayVertices: number;
  /// Largest floor count of a building.
  maxFloors: number;
}

/// Why an uploaded block is refused.
export class BadBlock extends Error {}

const KINDS: readonly BuildingKind[] = ["residential", "commercial", "other"];
const BARRIER_KINDS: readonly BarrierKind[] = ["wall", "fence", "hedge", "tree_row"];

function fail(why: string): never {
  throw new BadBlock(why);
}

const isList = (v: unknown, what: string): unknown[] => (Array.isArray(v) ? v : fail(`${what} is not a list`));

/// A flat `[lat0, lon0, lat1, lon1, ...]` of at least `min` and at most `max`
/// valid lat/lon points, copied.
function latLons(v: unknown, what: string, min: number, max = Infinity): number[] {
  const a = isList(v, what);
  if (a.length % 2 || a.length < 2 * min || a.length > 2 * max) fail(`${what} must hold ${min} to ${max} lat/lon pairs`);
  for (let i = 0; i < a.length; i += 2) {
    const [lat, lon] = [a[i], a[i + 1]];
    if (typeof lat !== "number" || typeof lon !== "number" || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) fail(`${what} has a point that is not a lat/lon`);
  }
  return a as number[];
}

const points = (flat: number[]): Pt[] => flat.flatMap((v, i) => (i % 2 ? [] : [[v, flat[i + 1]] as Pt]));

/// The block as the server stores it, or BadBlock with the reason: its id
/// on the grid, each building owned by this block (its smallest (lat, lon)
/// vertex in it) with a known kind, floors in [1, maxFloors] and a ring of 3
/// to `wayVertices` vertices; water rings inside the block plus its margin
/// (BLOCK_MARGIN_M), bridge and barrier lines touching it, gates in the
/// block; and its hash the content hash of all that. The caller checks
/// its schema is SCHEMA_VERSION.
export function checkBlock(b: Partial<Record<keyof CachedBlock, unknown>>, limits: BlockLimits): CachedBlock {
  const id = b.id as number;
  try {
    blockRowCol(id);
  } catch {
    fail("its id is not a block of the grid");
  }
  const at = new Date(typeof b.fetchedAt === "string" ? b.fetchedAt : NaN);
  if (Number.isNaN(at.getTime())) fail("fetchedAt is not a date");

  const list = isList(b.buildings, "buildings");
  if (list.length > limits.blockBuildings) fail(`it holds more than ${limits.blockBuildings} buildings`);
  const seen = new Set<number>();
  const buildings = list.map((x, i): RawBuilding => {
    const { id: bid, kind, floors, ring } = (x ?? {}) as Record<string, unknown>;
    const what = `building ${i}`;
    if (!Number.isSafeInteger(bid) || (bid as number) <= 0 || seen.has(bid as number)) fail(`${what} has no id of its own`);
    seen.add(bid as number);
    if (!KINDS.includes(kind as BuildingKind)) fail(`${what} has an unknown kind`);
    if (typeof floors !== "number" || !(floors >= 1 && floors <= limits.maxFloors)) fail(`${what} has floors outside 1 to ${limits.maxFloors}`);
    const r = latLons(ring, `${what}'s ring`, 3, limits.wayVertices);
    const anchor = points(r).reduce((a, p) => (p[0] < a[0] || (p[0] === a[0] && p[1] < a[1]) ? p : a));
    if (blockAt(anchor[0], anchor[1]) !== id) fail(`${what} belongs to another block`);
    return { id: bid as number, kind: kind as BuildingKind, floors, ring: r };
  });

  const g = blockLatLonBounds(id);
  const dLat = BLOCK_MARGIN_M / METERS_PER_DEG_LAT;
  const dLon = BLOCK_MARGIN_M / metersPerDegLon((g.south + g.north) / 2);
  const box = [g.south - dLat, g.west - dLon, g.north + dLat, g.east + dLon];
  const inBox = ([lat, lon]: Pt) => lat >= box[0] && lat <= box[2] && lon >= box[1] && lon <= box[3];
  const touching = (flat: number[], what: string) => {
    const p = points(flat);
    if (!p.some((q, i) => i > 0 && segmentMeetsBox(p[i - 1], q, box))) fail(`${what} does not touch the block`);
    return flat;
  };

  const water = isList(b.water ?? [], "water").map((area, i) =>
    isList(area, `water ${i}`).map((ring, k) => {
      const r = latLons(ring, `water ${i} ring ${k}`, 3);
      if (!points(r).every(inBox)) fail(`water ${i} ring ${k} lies outside the block`);
      return r;
    }),
  );
  if (water.some((area) => !area.length)) fail("a water area has no ring");
  const bridges = isList(b.bridges ?? [], "bridges").map((l, i) => touching(latLons(l, `bridge ${i}`, 2, limits.wayVertices), `bridge ${i}`));
  const barriers = isList(b.barriers ?? [], "barriers").map((x, i) => {
    const { kind, line } = (x ?? {}) as Record<string, unknown>;
    if (!BARRIER_KINDS.includes(kind as BarrierKind)) fail(`barrier ${i} has an unknown kind`);
    return { kind: kind as BarrierKind, line: touching(latLons(line, `barrier ${i}`, 2, limits.wayVertices), `barrier ${i}`) };
  });
  const gates = isList(b.gates ?? [], "gates").map((x, i) => {
    const p = latLons(x, `gate ${i}`, 1, 1);
    if (blockAt(p[0], p[1]) !== id) fail(`gate ${i} lies outside the block`);
    return p;
  });

  const block = makeCachedBlock(id, buildings, at, SCHEMA_VERSION, { water, bridges, barriers, gates });
  if (block.hash !== b.hash) fail(`it does not hash to ${JSON.stringify(b.hash)}`);
  return block;
}
