// The icon sprite (src/ui/icons.ts) is injected into index.html, so a symbol
// id equal to an element id there would make getElementById return the symbol.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SPRITE } from "../../src/ui/icons";

const ids = (html: string) => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

describe("icon sprite", () => {
  it("uses no id of an element in index.html", () => {
    const page = new Set(ids(readFileSync(new URL("../../index.html", import.meta.url), "utf8")));
    const symbols = ids(SPRITE).filter((id) => id !== "icon-sprite");
    expect(symbols.length).toBeGreaterThan(0);
    expect(symbols.filter((id) => page.has(id))).toEqual([]);
  });
});
