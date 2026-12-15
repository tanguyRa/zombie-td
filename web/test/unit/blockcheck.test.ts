// The server's checks on an uploaded map block (web/server/blocks.ts) take
// every block the browser makes from Overpass: buildings, water clipped to
// the block, bridges and barrier lines touching it whole, gates.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../server/api";
import { checkBlock } from "../../server/blocks";
import { blocksForDisc } from "../../src/map/blocks";
import { makeCachedBlock } from "../../src/map/cache";
import type { OsmWay } from "../../src/map/osm";
import { assignToBlocks, barriersOfBlocks, waterOfBlocks } from "../../src/map/overpass";
import { loadLevel, waysFromLevel, wayFromPolygon } from "./fixtures";

describe("checkBlock", () => {
  it("takes the blocks made from Overpass as they are", () => {
    const level = loadLevel("paris-marais");
    const [lat0, lon0] = [level.center_lat, level.center_lon];
    const recorded: OsmWay[] = JSON.parse(readFileSync(new URL("./overpass-marais-barriers.json", import.meta.url), "utf8")).elements;
    // A river 400 m wide across the map, and a bridge over it.
    const river = wayFromPolygon(-1, [[-2000, -200], [2000, -200], [2000, 200], [-2000, 200]], lat0, lon0, { natural: "water" });
    const bridge: OsmWay = { ...wayFromPolygon(-2, [[10, -300], [10, 300], [11, 300]], lat0, lon0, { highway: "primary", bridge: "yes" }) };
    bridge.geometry = bridge.geometry!.slice(0, 2);
    const elements = [...waysFromLevel(level), ...recorded, river, bridge];
    const ids = blocksForDisc(lat0, lon0, 450);
    const buildings = assignToBlocks(elements, ids);
    const water = waterOfBlocks(elements, ids);
    const barriers = barriersOfBlocks(elements, ids);
    const blocks = ids.map((id) => makeCachedBlock(id, buildings.get(id)!, new Date(0), undefined, { ...water.get(id)!, ...barriers.get(id)! }));
    // Every kind of content is there.
    for (const k of ["buildings", "water", "bridges", "barriers", "gates"] as const) expect(blocks.some((b) => b[k].length)).toBe(true);
    for (const b of blocks) expect(checkBlock(JSON.parse(JSON.stringify(b)), LIMITS)).toEqual(b);
  });
});
