//! Rasterized level: a uniform grid of 2 m cells built from the level's polygons.

use crate::config::Config;
use crate::field::{self, Mode};
use crate::level::{self, BarrierKind, BuildingKind, LevelPack, WaterArea};

pub const WALK: u8 = 0;
pub const BUILDING: u8 = 1;
pub const WALL: u8 = 2;
pub const FENCE: u8 = 3;
/// A river, canal or lake: impassable to everyone, no fence on it.
pub const WATER: u8 = 4;
/// A checkpoint gate in a fence (DECISIONS.md, "Checkpoint gates"):
/// civilians walk through it; zombies treat it as a fence cell (path cost,
/// damage, a gap once broken).
pub const GATE: u8 = 5;

pub const NO_BUILDING: u32 = u32::MAX;

/// `Grid::slow_ground` types (DECISIONS.md, "Slow ground").
pub const SLOW_NONE: u8 = 0;
pub const SLOW_FENCE: u8 = 1;
pub const SLOW_HEDGE: u8 = 2;
pub const SLOW_TREE_ROW: u8 = 3;

/// The slow-ground type of a barrier kind (`SLOW_NONE` for a wall).
pub fn slow_type(kind: BarrierKind) -> u8 {
    match kind {
        BarrierKind::Wall => SLOW_NONE,
        BarrierKind::Fence => SLOW_FENCE,
        BarrierKind::Hedge => SLOW_HEDGE,
        BarrierKind::TreeRow => SLOW_TREE_ROW,
    }
}

#[derive(Clone, Debug)]
pub struct BuildingInfo {
    pub id: u64,
    pub kind: BuildingKind,
    pub floors: f32,
    pub area_m2: f32,
    /// Centroid in sim coordinates (meters from the grid origin).
    pub centroid: [f32; 2],
    /// Polygon in sim coordinates.
    pub polygon: Vec<[f32; 2]>,
    pub cell_count: u32,
}

/// A garrison's or broadcast station's reach mask (DECISIONS.md, "Garrison
/// reach", "Broadcast reach"): the cells of a box around its building (`w`
/// × `h` cells from column `cx`, row `cy`), each holding the distance from
/// its centre to the building's polygon (0 inside), row by row. Empty: the
/// tower reaches in a circle around its (x, y).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reach {
    pub cx: usize,
    pub cy: usize,
    pub w: usize,
    pub h: usize,
    pub dist: Vec<f32>,
}

impl Reach {
    /// The distance to the building from grid cell (`x`, `y`), None outside
    /// the mask's box.
    pub fn at(&self, x: usize, y: usize) -> Option<f32> {
        (x >= self.cx && y >= self.cy && x < self.cx + self.w && y < self.cy + self.h).then(|| self.dist[(y - self.cy) * self.w + x - self.cx])
    }
}

#[derive(Clone, Debug)]
pub struct Grid {
    pub w: usize,
    pub h: usize,
    pub cell: f32,
    /// Level-local coordinates of the grid's (0, 0) corner.
    pub origin: [f32; 2],
    pub kind: Vec<u8>,
    pub building: Vec<u32>,
    pub fence_hp: Vec<f32>,
    /// Quarantine zone junk on the cell: everyone moves at
    /// `quarantine_speed_factor` there, and zombie fields charge
    /// `fence_path_cost` to enter it (`field`). Set in prep only.
    pub junk: Vec<bool>,
    /// Slow ground on the cell (`SLOW_*`): an OSM fence, hedge or tree row
    /// laid on open ground. Units on foot move at its `slow_speed` there,
    /// fields charge its `slow_cost` to enter it, vehicles never enter it.
    /// Kept under a fence built on it, so it slows again once the fence
    /// breaks; quarantine junk never touches it. Laid in prep only.
    pub slow_ground: Vec<u8>,
    /// Per `SLOW_*` type: speed factor and extra field cost
    /// (`Config::slow_factors`, `Config::slow_costs`).
    pub slow_speed: [f32; 4],
    pub slow_cost: [i32; 4],
    pub buildings: Vec<BuildingInfo>,
    /// Walkable cells removed because they were cut off from the main area.
    pub enclosed_cells_removed: u32,
    /// Per-cell bit masks of allowed steps (bit d: the step in `field::DIRS[d]`
    /// passes `field::step_allowed`), for zombies (`Mode::Chase`), civilians
    /// (`Mode::Flee`) and swimmers (`Mode::Swim`). Border cells are 0. Kept
    /// in sync by `set_kind`; call `rebuild_step_masks` after writing `kind`
    /// directly.
    pub step_chase: Vec<u8>,
    pub step_flee: Vec<u8>,
    pub step_swim: Vec<u8>,
    /// Bumped whenever `kind` changes through `set_kind` or the masks are
    /// rebuilt, so caches derived from `kind` know when to refresh.
    pub version: u32,
}

impl Grid {
    pub fn from_level(level: &LevelPack, cfg: &Config) -> Grid {
        let cell = cfg.cell_size_m;
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        let mut extend = |x: f32, y: f32| {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        };
        for b in &level.buildings {
            for &[x, y] in &b.polygon {
                extend(x, y);
            }
        }
        if let Some(r) = level.radius_m {
            extend(-r, -r);
            extend(r, r);
        }
        if let Some([bx0, by0, bx1, by1]) = level.bounds {
            extend(bx0, by0);
            extend(bx1, by1);
        }
        if level.buildings.is_empty() && level.radius_m.is_none() && level.bounds.is_none() {
            extend(0.0, 0.0);
            extend(100.0, 100.0);
        }
        let m = cfg.grid_margin_m;
        let ox = ((x0 - m) / cell).floor() * cell;
        let oy = ((y0 - m) / cell).floor() * cell;
        let w = (((x1 + m) - ox) / cell).ceil() as usize + 1;
        let h = (((y1 + m) - oy) / cell).ceil() as usize + 1;
        let n = w * h;
        let mut g = Grid {
            w,
            h,
            cell,
            origin: [ox, oy],
            kind: vec![WALK; n],
            building: vec![NO_BUILDING; n],
            fence_hp: vec![0.0; n],
            junk: vec![false; n],
            slow_ground: vec![SLOW_NONE; n],
            slow_speed: cfg.slow_factors(),
            slow_cost: cfg.slow_costs(),
            buildings: Vec::with_capacity(level.buildings.len()),
            enclosed_cells_removed: 0,
            step_chase: vec![0; n],
            step_flee: vec![0; n],
            step_swim: vec![0; n],
            version: 0,
        };

        // Walls: grid border, outside the circle, outside synthetic bounds.
        for cy in 0..h {
            for cx in 0..w {
                let i = cy * w + cx;
                let (lx, ly) = (ox + (cx as f32 + 0.5) * cell, oy + (cy as f32 + 0.5) * cell);
                let border = cx == 0 || cy == 0 || cx == w - 1 || cy == h - 1;
                let outside_circle = level.radius_m.map_or(false, |r| lx * lx + ly * ly > r * r);
                let outside_bounds = level
                    .bounds
                    .map_or(false, |[bx0, by0, bx1, by1]| lx < bx0 || ly < by0 || lx > bx1 || ly > by1);
                if border || outside_circle || outside_bounds {
                    g.kind[i] = WALL;
                }
            }
        }

        // Water first: buildings overwrite it (as in a match, where a
        // building of any block wins over water).
        let all = [f32::MIN, f32::MIN, f32::MAX, f32::MAX];
        for c in g.water_cells(&level.water, &level.bridges, all, cfg.bridge_half_width_m) {
            if g.kind[c] == WALK {
                g.kind[c] = WATER;
            }
        }

        // Buildings: a cell belongs to a building if its centre is inside the polygon.
        for (bi, b) in level.buildings.iter().enumerate() {
            let (info, cells) = g.rasterize_building(b, &g.kind);
            for &c in &cells {
                g.kind[c] = BUILDING;
                g.building[c] = bi as u32;
            }
            g.buildings.push(info);
        }

        g.remove_enclosed_areas();

        // OSM walls (fence cells, gate cells under a gate), then slow
        // ground, both on open ground, then the level's fences (below).
        let local = |line: &[[f32; 2]]| -> Vec<[f32; 2]> { line.iter().map(|&[x, y]| [x - ox, y - oy]).collect() };
        let gates: Vec<usize> = level.gates.iter().flat_map(|p| g.rasterize_polyline(&local(&[*p]))).collect();
        for b in level.barriers.iter().filter(|b| b.kind == BarrierKind::Wall) {
            for c in g.rasterize_polyline(&local(&b.line)) {
                if g.kind[c] == WALK {
                    g.kind[c] = if gates.contains(&c) { GATE } else { FENCE };
                    g.fence_hp[c] = cfg.osm_wall_cell_hp;
                }
            }
        }
        for b in level.barriers.iter().filter(|b| b.kind != BarrierKind::Wall) {
            for c in g.rasterize_polyline(&local(&b.line)) {
                if g.kind[c] == WALK {
                    g.lay_slow(c, slow_type(b.kind));
                }
            }
        }

        for f in &level.fences {
            let pts: Vec<[f32; 2]> = f.iter().map(|&[x, y]| [x - ox, y - oy]).collect();
            let cells = g.rasterize_polyline(&pts);
            for c in cells {
                if g.kind[c] == WALK {
                    g.kind[c] = FENCE;
                    g.fence_hp[c] = cfg.fence_cell_hp;
                }
            }
        }
        g.rebuild_step_masks();
        g
    }

    /// A building's info (polygon moved to sim coordinates) and the cells
    /// whose centre is inside its polygon, skipping cells that are `WALL` in
    /// `kind`. Does not modify the grid.
    pub fn rasterize_building(&self, b: &level::Building, kind: &[u8]) -> (BuildingInfo, Vec<usize>) {
        let (ox, oy, cell, w, h) = (self.origin[0], self.origin[1], self.cell, self.w, self.h);
        let poly: Vec<[f32; 2]> = b.polygon.iter().map(|&[x, y]| [x - ox, y - oy]).collect();
        let (mut px0, mut py0, mut px1, mut py1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for &[x, y] in &poly {
            px0 = px0.min(x);
            py0 = py0.min(y);
            px1 = px1.max(x);
            py1 = py1.max(y);
        }
        let mut cells = Vec::new();
        if px1 >= 0.0 && py1 >= 0.0 && !poly.is_empty() {
            let cx0 = ((px0 / cell).floor().max(0.0)) as usize;
            let cy0 = ((py0 / cell).floor().max(0.0)) as usize;
            let cx1 = ((px1 / cell).ceil() as usize).min(w - 1);
            let cy1 = ((py1 / cell).ceil() as usize).min(h - 1);
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    let i = cy * w + cx;
                    if kind[i] == WALL {
                        continue;
                    }
                    let (x, y) = ((cx as f32 + 0.5) * cell, (cy as f32 + 0.5) * cell);
                    if level::point_in_polygon(x, y, &poly) {
                        cells.push(i);
                    }
                }
            }
        }
        let info = BuildingInfo {
            id: b.id,
            kind: b.kind,
            floors: b.floors,
            area_m2: level::polygon_area(&b.polygon),
            centroid: level::polygon_centroid(&poly),
            polygon: poly,
            cell_count: cells.len() as u32,
        };
        (info, cells)
    }

    /// The cells whose centre is inside `bounds` (level-local, half-open:
    /// `min <= centre < max`), clamped to the grid, as inclusive column and
    /// row ranges; `None` when no grid cell is inside. Blocks that tile the
    /// plane cover each cell once, even when an edge runs through cell
    /// centres.
    pub fn cells_in_bounds(&self, bounds: [f32; 4]) -> Option<(usize, usize, usize, usize)> {
        let [bx0, by0, bx1, by1] = bounds;
        let (o, cell) = (self.origin, self.cell);
        let cx0 = (((bx0 - o[0]) / cell - 0.5).ceil().max(0.0) as usize).min(self.w);
        let cy0 = (((by0 - o[1]) / cell - 0.5).ceil().max(0.0) as usize).min(self.h);
        let cx1 = (((bx1 - o[0]) / cell - 0.5).ceil() - 1.0).min(self.w as f32 - 1.0);
        let cy1 = (((by1 - o[1]) / cell - 0.5).ceil() - 1.0).min(self.h as f32 - 1.0);
        if cx1 < 0.0 || cy1 < 0.0 || cx0 > cx1 as usize || cy0 > cy1 as usize {
            return None;
        }
        Some((cx0, cy0, cx1 as usize, cy1 as usize))
    }

    /// The cells (centre inside `bounds`, see `cells_in_bounds`) whose centre
    /// is inside one of the water areas (an odd number of its rings) and not
    /// within `half_w` of a bridge line. Level-local coordinates in; does
    /// not modify the grid. A cell in two areas is listed twice.
    pub fn water_cells(&self, water: &[WaterArea], bridges: &[Vec<[f32; 2]>], bounds: [f32; 4], half_w: f32) -> Vec<usize> {
        let mut out = Vec::new();
        let Some((bx0, by0, bx1, by1)) = self.cells_in_bounds(bounds) else { return out };
        let [ox, oy] = self.origin;
        let cell = self.cell;
        let lines: Vec<Vec<[f32; 2]>> = bridges.iter().map(|l| l.iter().map(|&[x, y]| [x - ox, y - oy]).collect()).collect();
        let on_bridge = |x: f32, y: f32| {
            lines.iter().any(|l| {
                (0..l.len()).any(|i| {
                    let [ax, ay] = l[i];
                    let [bx, by] = l[(i + 1).min(l.len() - 1)];
                    let (dx, dy) = (bx - ax, by - ay);
                    let l2 = dx * dx + dy * dy;
                    let t = if l2 > 0.0 { (((x - ax) * dx + (y - ay) * dy) / l2).clamp(0.0, 1.0) } else { 0.0 };
                    let (px, py) = (ax + t * dx - x, ay + t * dy - y);
                    px * px + py * py <= half_w * half_w
                })
            })
        };
        for area in water {
            let rings: Vec<Vec<[f32; 2]>> = area.iter().filter(|r| r.len() >= 3).map(|r| r.iter().map(|&[x, y]| [x - ox, y - oy]).collect()).collect();
            let (mut px0, mut py0, mut px1, mut py1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
            for &[x, y] in rings.iter().flatten() {
                px0 = px0.min(x);
                py0 = py0.min(y);
                px1 = px1.max(x);
                py1 = py1.max(y);
            }
            if rings.is_empty() || px1 < 0.0 || py1 < 0.0 {
                continue;
            }
            let cx0 = ((px0 / cell).floor().max(0.0) as usize).max(bx0);
            let cy0 = ((py0 / cell).floor().max(0.0) as usize).max(by0);
            let cx1 = ((px1 / cell).ceil() as usize).min(bx1);
            let cy1 = ((py1 / cell).ceil() as usize).min(by1);
            if cx0 > cx1 || cy0 > cy1 {
                continue;
            }
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    let (x, y) = ((cx as f32 + 0.5) * cell, (cy as f32 + 0.5) * cell);
                    let inside = rings.iter().filter(|r| level::point_in_polygon(x, y, r)).count() % 2 == 1;
                    if inside && !on_bridge(x, y) {
                        out.push(cy * self.w + cx);
                    }
                }
            }
        }
        out
    }

    /// Keep every 4-connected region of cells passing `open` that contains a
    /// cell of `anchor`; cells passing `wall` in the other regions become
    /// walls. Without any open anchor cell, `keep_largest_region`. Returns
    /// how many cells were walled. A match passes the cells open before a
    /// reveal, so the territory already played is never walled off, however
    /// large an unconnected region of the new ring is (T2 review).
    pub fn keep_regions_touching(&mut self, open: impl Fn(u8) -> bool, wall: impl Fn(u8) -> bool, anchor: &[bool]) -> u32 {
        let n = self.w * self.h;
        debug_assert_eq!(anchor.len(), n);
        if !(0..n).any(|c| anchor[c] && open(self.kind[c])) {
            return self.keep_largest_region(open, wall);
        }
        // Flood from every open anchor cell; whatever is not reached is cut off.
        let mut kept = vec![false; n];
        let mut stack: Vec<usize> = (0..n).filter(|&c| anchor[c] && open(self.kind[c])).collect();
        for &c in &stack {
            kept[c] = true;
        }
        while let Some(c) = stack.pop() {
            for nb in [c - 1, c + 1, c - self.w, c + self.w] {
                if !kept[nb] && open(self.kind[nb]) {
                    kept[nb] = true;
                    stack.push(nb);
                }
            }
        }
        let mut walled = 0;
        for i in 0..n {
            if !kept[i] && open(self.kind[i]) && wall(self.kind[i]) {
                self.kind[i] = WALL;
                walled += 1;
            }
        }
        walled
    }

    /// Keep only the largest 4-connected region of cells passing `open`
    /// (ties: the first found in index order); open cells elsewhere become
    /// walls. Returns how many cells were walled.
    pub fn keep_largest_region(&mut self, open: impl Fn(u8) -> bool, wall: impl Fn(u8) -> bool) -> u32 {
        let n = self.w * self.h;
        let mut comp = vec![u32::MAX; n];
        let mut stack = Vec::new();
        let mut best = (0u32, 0usize);
        let mut id = 0u32;
        for start in 0..n {
            if !open(self.kind[start]) || comp[start] != u32::MAX {
                continue;
            }
            let mut size = 0usize;
            comp[start] = id;
            stack.push(start);
            while let Some(c) = stack.pop() {
                size += 1;
                for nb in [c - 1, c + 1, c - self.w, c + self.w] {
                    if open(self.kind[nb]) && comp[nb] == u32::MAX {
                        comp[nb] = id;
                        stack.push(nb);
                    }
                }
            }
            if size > best.1 {
                best = (id, size);
            }
            id += 1;
        }
        let mut walled = 0;
        for i in 0..n {
            if comp[i] != u32::MAX && comp[i] != best.0 && wall(self.kind[i]) {
                self.kind[i] = WALL;
                walled += 1;
            }
        }
        walled
    }

    fn masks_at(&self, c: usize) -> [u8; 3] {
        let off = field::offsets(self.w);
        let mut m = [0u8; 3];
        for d in 0..8 {
            for (k, mode) in [Mode::Chase, Mode::Flee, Mode::Swim(0)].into_iter().enumerate() {
                if field::step_allowed(&self.kind, c, d, &off, mode) {
                    m[k] |= 1 << d;
                }
            }
        }
        m
    }

    /// Recompute every cell's step masks from `kind`.
    pub fn rebuild_step_masks(&mut self) {
        self.version = self.version.wrapping_add(1);
        for cy in 1..self.h - 1 {
            for cx in 1..self.w - 1 {
                let c = cy * self.w + cx;
                [self.step_chase[c], self.step_flee[c], self.step_swim[c]] = self.masks_at(c);
            }
        }
    }

    /// Change a cell's kind and refresh the masks of the cells around it (a
    /// cell's mask depends only on its 8 neighbours).
    pub fn set_kind(&mut self, c: usize, k: u8) {
        if self.kind[c] == k {
            return;
        }
        self.kind[c] = k;
        self.version = self.version.wrapping_add(1);
        let (cx, cy) = (c % self.w, c / self.w);
        for y in cy.saturating_sub(1).max(1)..=(cy + 1).min(self.h - 2) {
            for x in cx.saturating_sub(1).max(1)..=(cx + 1).min(self.w - 2) {
                let i = y * self.w + x;
                [self.step_chase[i], self.step_flee[i], self.step_swim[i]] = self.masks_at(i);
            }
        }
    }

    /// Keep only the largest 4-connected walkable region; small pockets fully
    /// enclosed by buildings become walls so nobody spawns where zombies can't go.
    fn remove_enclosed_areas(&mut self) {
        let n = self.w * self.h;
        let mut comp = vec![u32::MAX; n];
        let mut stack = Vec::new();
        let mut best = (0u32, 0usize);
        let mut sizes = Vec::new();
        for start in 0..n {
            if self.kind[start] != WALK || comp[start] != u32::MAX {
                continue;
            }
            let id = sizes.len() as u32;
            let mut size = 0usize;
            comp[start] = id;
            stack.push(start);
            while let Some(c) = stack.pop() {
                size += 1;
                for nb in [c - 1, c + 1, c - self.w, c + self.w] {
                    if self.kind[nb] == WALK && comp[nb] == u32::MAX {
                        comp[nb] = id;
                        stack.push(nb);
                    }
                }
            }
            sizes.push(size);
            if size > best.1 {
                best = (id, size);
            }
        }
        for i in 0..n {
            if self.kind[i] == WALK && comp[i] != best.0 {
                self.kind[i] = WALL;
                self.enclosed_cells_removed += 1;
            }
        }
    }

    /// The reach mask of a garrison or broadcast station in `building` with
    /// range `range_m`: the building's bounding box grown by the range,
    /// clipped to the grid.
    pub fn reach(&self, building: u32, range_m: f32) -> Reach {
        let poly = &self.buildings[building as usize].polygon;
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for &[x, y] in poly {
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
        }
        let cx = ((x0 - range_m) / self.cell).max(0.0) as usize;
        let cy = ((y0 - range_m) / self.cell).max(0.0) as usize;
        let w = (((x1 + range_m) / self.cell) as usize).min(self.w - 1) + 1 - cx;
        let h = (((y1 + range_m) / self.cell) as usize).min(self.h - 1) + 1 - cy;
        let mut dist = Vec::with_capacity(w * h);
        for y in cy..cy + h {
            for x in cx..cx + w {
                let [px, py] = self.cell_center(y * self.w + x);
                dist.push(if level::point_in_polygon(px, py, poly) { 0.0 } else { level::dist2_to_polygon_edge(px, py, poly).sqrt() });
            }
        }
        Reach { cx, cy, w, h, dist }
    }

    #[inline]
    pub fn cell_of(&self, x: f32, y: f32) -> usize {
        let cx = (x / self.cell) as usize;
        let cy = (y / self.cell) as usize;
        cy.min(self.h - 1) * self.w + cx.min(self.w - 1)
    }

    #[inline]
    pub fn walkable(&self, i: usize) -> bool {
        self.kind[i] == WALK
    }

    #[inline]
    pub fn walkable_at(&self, x: f32, y: f32) -> bool {
        x >= 0.0 && y >= 0.0 && self.kind[self.cell_of(x, y)] == WALK
    }

    pub fn cell_center(&self, i: usize) -> [f32; 2] {
        [((i % self.w) as f32 + 0.5) * self.cell, ((i / self.w) as f32 + 0.5) * self.cell]
    }

    /// Bresenham rasterization of a polyline (sim coordinates). Diagonal steps
    /// get an extra orthogonal cell so the result is 4-connected (no gaps).
    pub fn rasterize_polyline(&self, pts: &[[f32; 2]]) -> Vec<usize> {
        let mut out: Vec<usize> = Vec::new();
        let to_cell = |p: [f32; 2]| -> (i64, i64) { ((p[0] / self.cell).floor() as i64, (p[1] / self.cell).floor() as i64) };
        // Duplicates are removed at the end (first occurrence kept).
        let push = |x: i64, y: i64, out: &mut Vec<usize>| {
            if x >= 0 && y >= 0 && (x as usize) < self.w && (y as usize) < self.h {
                out.push(y as usize * self.w + x as usize);
            }
        };
        if pts.len() == 1 {
            let (x, y) = to_cell(pts[0]);
            push(x, y, &mut out);
        }
        for s in pts.windows(2) {
            let (mut x, mut y) = to_cell(s[0]);
            let (x1, y1) = to_cell(s[1]);
            let dx = (x1 - x).abs();
            let dy = -(y1 - y).abs();
            let sx = if x < x1 { 1 } else { -1 };
            let sy = if y < y1 { 1 } else { -1 };
            let mut err = dx + dy;
            push(x, y, &mut out);
            while x != x1 || y != y1 {
                let e2 = 2 * err;
                let step_x = e2 >= dy;
                let step_y = e2 <= dx;
                if step_x && step_y {
                    // Diagonal step: fill the corner so the fence has no gap.
                    push(x + sx, y, &mut out);
                }
                if step_x {
                    err += dy;
                    x += sx;
                }
                if step_y {
                    err += dx;
                    y += sy;
                }
                push(x, y, &mut out);
            }
        }
        dedup_keep_first(out)
    }

    /// Every cell of the 4-connected Bresenham line from (x0, y0)'s cell to
    /// (x1, y1)'s cell is `WALK`: open ground all the way (integer steps,
    /// no allocation). Both points must be on the map (non-negative).
    pub fn clear_line(&self, x0: f32, y0: f32, x1: f32, y1: f32) -> bool {
        let (c0, c1) = (self.cell_of(x0, y0), self.cell_of(x1, y1));
        let (mut x, mut y) = ((c0 % self.w) as i64, (c0 / self.w) as i64);
        let (tx, ty) = ((c1 % self.w) as i64, (c1 / self.w) as i64);
        let open = |x: i64, y: i64| self.kind[y as usize * self.w + x as usize] == WALK;
        let (dx, dy) = ((tx - x).abs(), -(ty - y).abs());
        let (sx, sy) = (if x < tx { 1 } else { -1 }, if y < ty { 1 } else { -1 });
        let mut err = dx + dy;
        if !open(x, y) {
            return false;
        }
        while x != tx || y != ty {
            let e2 = 2 * err;
            let (step_x, step_y) = (e2 >= dy, e2 <= dx);
            // A diagonal step also checks the corner cell, so the line
            // never slips between two diagonal walls.
            if step_x && step_y && !open(x + sx, y) {
                return false;
            }
            if step_x {
                err += dy;
                x += sx;
            }
            if step_y {
                err += dx;
                y += sy;
            }
            if !open(x, y) {
                return false;
            }
        }
        true
    }

    /// The nearest `WALK` cell to `c` in the square rings `1..max_r` around
    /// it (Chebyshev distance r): the first ring holding one, and in it the
    /// smallest squared distance, then the lowest index. Walks only each
    /// ring's perimeter, clipped to the grid, and stops once a ring lies
    /// wholly outside, so a full-grid search is O(cells), also on a grid
    /// with no walkable cell (None). The scan of the whole (2r+1)^2 square
    /// per ring made it cubic (T2 review); same result, tie order included.
    pub fn nearest_walk_within(&self, c: usize, max_r: i64) -> Option<usize> {
        let (w, h) = (self.w as i64, self.h as i64);
        let (cx, cy) = (c as i64 % w, c as i64 / w);
        let mut best: Option<(i64, usize)> = None;
        let visit = |x: i64, y: i64, best: &mut Option<(i64, usize)>| {
            let i = (y * w + x) as usize;
            if self.kind[i] == WALK {
                let (dx, dy) = (x - cx, y - cy);
                let d = dx * dx + dy * dy;
                if best.map_or(true, |(bd, bi)| d < bd || (d == bd && i < bi)) {
                    *best = Some((d, i));
                }
            }
        };
        for r in 1..max_r {
            let (x0, x1) = ((cx - r).max(0), (cx + r).min(w - 1));
            // Top and bottom rows (full width), when inside the grid.
            for y in [cy - r, cy + r] {
                if (0..h).contains(&y) {
                    for x in x0..=x1 {
                        visit(x, y, &mut best);
                    }
                }
            }
            // Left and right columns, without the corners.
            let (y0, y1) = ((cy - r + 1).max(0), (cy + r - 1).min(h - 1));
            for x in [cx - r, cx + r] {
                if (0..w).contains(&x) {
                    for y in y0..=y1 {
                        visit(x, y, &mut best);
                    }
                }
            }
            if let Some((_, i)) = best {
                return Some(i);
            }
            if cx - r <= 0 && cy - r <= 0 && cx + r >= w - 1 && cy + r >= h - 1 {
                return None; // later rings lie wholly outside the grid
            }
        }
        None
    }

    /// Cells whose centre is within `r` of the polyline `pts` (sim
    /// coordinates, on the grid), in index order.
    pub fn cells_near_polyline(&self, pts: &[[f32; 2]], r: f32) -> Vec<usize> {
        let cell = self.cell;
        let span = |lo: f32, hi: f32, n: usize| (((lo - r) / cell).floor().max(0.0) as usize, (((hi + r) / cell) as usize).min(n - 1));
        let mut out = Vec::new();
        for s in pts.windows(2) {
            let ([ax, ay], [bx, by]) = (s[0], s[1]);
            let (dx, dy) = (bx - ax, by - ay);
            let len2 = dx * dx + dy * dy;
            let (x0, x1) = span(ax.min(bx), ax.max(bx), self.w);
            let (y0, y1) = span(ay.min(by), ay.max(by), self.h);
            for cy in y0..=y1 {
                for cx in x0..=x1 {
                    let (px, py) = ((cx as f32 + 0.5) * cell, (cy as f32 + 0.5) * cell);
                    // Nearest point of the segment: projection clamped to it.
                    let t = if len2 > 0.0 { (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0) } else { 0.0 };
                    let (ex, ey) = (ax + t * dx - px, ay + t * dy - py);
                    if ex * ex + ey * ey <= r * r {
                        out.push(cy * self.w + cx);
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    /// Lay slow ground of type `t` on cell `c`: the slowest type wins.
    pub fn lay_slow(&mut self, c: usize, t: u8) {
        if self.slow_speed[t as usize] < self.slow_speed[self.slow_ground[c] as usize] {
            self.slow_ground[c] = t;
        }
    }

    /// Speed factor of units on foot on cell `c` (slow ground; 1 elsewhere).
    #[inline]
    pub fn slow_factor(&self, c: usize) -> f32 {
        self.slow_speed[self.slow_ground[c] as usize]
    }

    /// The steps a vehicle may take from `c` (bit d: `field::DIRS[d]`):
    /// people's steps (`step_flee`) that neither enter slow ground nor cut
    /// a diagonal corner past it.
    pub fn step_drive(&self, c: usize) -> u8 {
        let off = field::offsets(self.w);
        let slow = |d: usize| self.slow_ground[(c as isize + off[d]) as usize] != SLOW_NONE;
        let mut m = self.step_flee[c];
        for d in 0..8 {
            let (dx, dy) = field::DIRS[d];
            let corner = d >= 4 && (slow(if dx > 0 { 0 } else { 1 }) || slow(if dy > 0 { 2 } else { 3 }));
            if slow(d) || corner {
                m &= !(1 << d);
            }
        }
        m
    }

    /// Put quarantine junk on `cells` or clear it (`junk`).
    pub fn set_junk(&mut self, cells: &[u32], on: bool) {
        for &c in cells {
            self.junk[c as usize] = on;
        }
        self.version = self.version.wrapping_add(1);
    }

    pub fn walkable_count(&self) -> usize {
        self.kind.iter().filter(|&&k| k == WALK).count()
    }
}

/// Remove repeated values, keeping each first occurrence in place
/// (O(n log n), no allocation proportional to the grid).
fn dedup_keep_first(v: Vec<usize>) -> Vec<usize> {
    let mut order: Vec<u32> = (0..v.len() as u32).collect();
    order.sort_unstable_by_key(|&k| (v[k as usize], k));
    let mut keep = vec![false; v.len()];
    for (n, &k) in order.iter().enumerate() {
        keep[k as usize] = n == 0 || v[order[n - 1] as usize] != v[k as usize];
    }
    v.iter().zip(&keep).filter(|(_, &k)| k).map(|(&c, _)| c).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Pcg32;

    /// The search before the T2 review: the whole (2r+1)^2 square per ring.
    fn nearest_walk_reference(g: &Grid, c: usize, max_r: i64) -> Option<usize> {
        let (cx, cy) = ((c % g.w) as i64, (c / g.w) as i64);
        for r in 1..max_r {
            let mut best: Option<(i64, usize)> = None;
            for dy in -r..=r {
                for dx in -r..=r {
                    if dx.abs() != r && dy.abs() != r {
                        continue;
                    }
                    let (x, y) = (cx + dx, cy + dy);
                    if x < 0 || y < 0 || x >= g.w as i64 || y >= g.h as i64 {
                        continue;
                    }
                    let i = y as usize * g.w + x as usize;
                    if g.kind[i] == WALK {
                        let d = dx * dx + dy * dy;
                        if best.map_or(true, |(bd, bi)| d < bd || (d == bd && i < bi)) {
                            best = Some((d, i));
                        }
                    }
                }
            }
            if let Some((_, i)) = best {
                return Some(i);
            }
        }
        None
    }

    fn grid(w: usize, h: usize, kind: Vec<u8>) -> Grid {
        let n = w * h;
        Grid {
            w,
            h,
            cell: 2.0,
            origin: [0.0, 0.0],
            kind,
            building: vec![NO_BUILDING; n],
            fence_hp: vec![0.0; n],
            junk: vec![false; n],
            slow_ground: vec![SLOW_NONE; n],
            slow_speed: [1.0; 4],
            slow_cost: [0; 4],
            buildings: Vec::new(),
            enclosed_cells_removed: 0,
            step_chase: vec![0; n],
            step_flee: vec![0; n],
            step_swim: vec![0; n],
            version: 0,
        }
    }

    #[test]
    fn nearest_walk_matches_the_full_square_search() {
        let mut rng = Pcg32::new(7, 1);
        for t in 0..400 {
            let w = 1 + (rng.next_u32() % 40) as usize;
            let h = 1 + (rng.next_u32() % 40) as usize;
            // From dense to nearly empty grids, some with no walkable cell.
            let p = [0, 1, 5, 30, 200, 1000][t % 6];
            let kind = (0..w * h).map(|_| if rng.next_u32() % 1000 < p { WALK } else { [BUILDING, WALL, FENCE][(rng.next_u32() % 3) as usize] }).collect();
            let g = grid(w, h, kind);
            for _ in 0..20 {
                let c = (rng.next_u32() as usize) % (w * h);
                for max_r in [0, 1, 2, 5, 32, w.max(h) as i64 + 1, 100] {
                    assert_eq!(g.nearest_walk_within(c, max_r), nearest_walk_reference(&g, c, max_r), "{w}x{h} p={p} c={c} max_r={max_r}");
                }
            }
        }
        // Equal distances: the lowest index wins, as before.
        let mut kind = vec![WALL; 25];
        for i in [7, 11, 13, 17] {
            kind[i] = WALK;
        }
        assert_eq!(grid(5, 5, kind).nearest_walk_within(12, 32), Some(7));
        // No walkable cell at all: None, from anywhere, even with a huge range.
        let g = grid(300, 200, vec![WALL; 60_000]);
        for c in [0, 150, 59_999, 30_123] {
            assert_eq!(g.nearest_walk_within(c, 1_000_000), None);
        }
    }
}
