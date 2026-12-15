// A garrison's reach on the map (DECISIONS.md, "Garrison reach"): its
// building grown by the range, with rounded corners. Drawn around the
// building's convex hull, which matches the core's reach from the walls
// except in a notch of the building wider than twice the range.

/** Corner arcs in steps of at most this angle. */
const STEP = Math.PI / 16;

/** Convex hull, counter-clockwise (monotone chain). */
function hull(points: number[][]): number[][] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (pts: number[][]) => {
    const h: number[][] = [];
    for (const q of pts) {
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half([...p].reverse())];
}

/** The outline of every point within `r` of `polygon` (its convex hull),
 *  as a closed ring of points: each hull edge pushed out by `r`, joined by
 *  arcs of radius `r` around the hull's corners. */
export function offsetOutline(polygon: number[][], r: number): number[][] {
  const h = hull(polygon);
  const n = h.length;
  // Outward normal angle of the edge from corner i to corner i + 1.
  const normal = (i: number) => {
    const [a, b] = [h[i], h[(i + 1) % n]];
    return Math.atan2(-(b[0] - a[0]), b[1] - a[1]);
  };
  const out: number[][] = [];
  for (let i = 0; i < n; i++) {
    const a0 = normal((i + n - 1) % n);
    let a1 = normal(i);
    if (a1 < a0) a1 += 2 * Math.PI;
    const steps = Math.max(1, Math.ceil((a1 - a0) / STEP));
    for (let k = 0; k <= steps; k++) {
      const t = a0 + ((a1 - a0) * k) / steps;
      out.push([h[i][0] + r * Math.cos(t), h[i][1] + r * Math.sin(t)]);
    }
  }
  return out;
}
