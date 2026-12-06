// The shared tooltip's placement (src/ui/tooltip.ts): above its target,
// flipped below near the top edge, clamped inside the viewport at the sides.
import { describe, expect, it } from "vitest";
import { placeTip } from "../../src/ui/tooltip";

const TIP = { width: 200, height: 80 };
const at = (left: number, top: number, width = 40, height = 20) => ({ left, top, bottom: top + height, width });

describe("tooltip placement", () => {
  it("sits centred above its target, 10 px away", () => {
    expect(placeTip(at(500, 400), TIP, 1280)).toEqual({ left: 420, top: 310 });
  });

  it("flips below a target near the top edge", () => {
    expect(placeTip(at(500, 50), TIP, 1280)).toEqual({ left: 420, top: 80 });
  });

  it("stays 8 px inside both sides of the viewport", () => {
    expect(placeTip(at(0, 400), TIP, 1280).left).toBe(8);
    expect(placeTip(at(1260, 400), TIP, 1280).left).toBe(1280 - 200 - 8);
  });
});
