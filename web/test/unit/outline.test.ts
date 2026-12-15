// The offset outline drawn for a garrison's reach (src/ui/outline.ts): the
// building grown by the range, with rounded corners.
import { describe, expect, it } from "vitest";
import { offsetOutline } from "../../src/ui/outline";

/** Distance from a point to a closed polygon's edges. */
function distToPolygon([x, y]: number[], p: number[][]): number {
  let best = Infinity;
  for (let i = 0; i < p.length; i++) {
    const [ax, ay] = p[i];
    const [bx, by] = p[(i + 1) % p.length];
    const [dx, dy] = [bx - ax, by - ay];
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(ax + t * dx - x, ay + t * dy - y));
  }
  return best;
}

describe("offset outline", () => {
  const rect = [[0, 0], [80, 0], [80, 40], [0, 40]];

  it("keeps every point the range away from the building, around it", () => {
    const o = offsetOutline(rect, 50);
    for (const pt of o) expect(distToPolygon(pt, rect)).toBeCloseTo(50, 6);
    // It spans the building plus the range on each side.
    const xs = o.map((p) => p[0]);
    const ys = o.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map((v) => Math.round(v))).toEqual([-50, 130, -50, 90]);
  });

  it("rounds the corners: a quarter circle around each", () => {
    const o = offsetOutline(rect, 10);
    const corner = o.filter(([x, y]) => x > 80 && y > 40);
    expect(corner.length).toBeGreaterThan(4);
    for (const [x, y] of corner) expect(Math.hypot(x - 80, y - 40)).toBeCloseTo(10, 6);
  });

  it("goes around a concave building's hull, whatever its winding", () => {
    const l = [[0, 0], [0, 40], [20, 40], [20, 20], [40, 20], [40, 0]]; // clockwise L
    const hull = [[0, 0], [40, 0], [40, 20], [20, 40], [0, 40]];
    for (const pt of offsetOutline(l, 30)) expect(distToPolygon(pt, hull)).toBeCloseTo(30, 6);
  });
});
