// The Nominatim client (src/nominatim.ts) within the usage policy: a search
// waits for a pause, requests are at least a second apart, a newer request
// supersedes the one in flight, and every request sends the referrer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_SPACING_MS, SEARCH_PAUSE_MS, nominatimClient } from "../../src/nominatim";

interface Call {
  url: string;
  at: number;
  init: RequestInit;
  answer: (body: unknown) => void;
}

/** A fake fetch whose responses the test sends with `answer`. */
function fakeFetch() {
  const calls: Call[] = [];
  const fetch = (url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      calls.push({ url, at: Date.now(), init, answer: (body) => resolve(new Response(JSON.stringify(body))) });
    });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("nominatimClient", () => {
  it("sends fast typing as one request, once the typing pauses", async () => {
    const f = fakeFetch();
    const geo = nominatimClient(f.fetch);
    const results = ["P", "Pa", "Par", "Pari", "Paris"].map((q) => {
      const r = geo.search(q);
      vi.advanceTimersByTime(SEARCH_PAUSE_MS / 4);
      return r;
    });
    await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS);
    expect(f.calls.map((c) => c.url)).toEqual(["https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6&q=Paris"]);
    f.calls[0].answer([{ display_name: "Paris" }]);
    expect(await Promise.all(results)).toEqual([null, null, null, null, [{ display_name: "Paris" }]]);
  });

  it("spaces back-to-back searches and reverse lookups at least a second apart", async () => {
    const f = fakeFetch();
    const geo = nominatimClient(f.fetch);
    void geo.search("Paris");
    await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS);
    void geo.reverse(48.85, 2.35);
    void geo.reverse(48.86, 2.36);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(1);
    for (const c of f.calls) c.answer([]);
    await vi.advanceTimersByTimeAsync(MIN_SPACING_MS);
    for (const c of f.calls.slice(1)) c.answer({});
    void geo.search("Lyon");
    await vi.advanceTimersByTimeAsync(4 * MIN_SPACING_MS);
    expect(f.calls.map((c) => c.url.split("?")[0].split("/").pop())).toEqual(["search", "reverse", "search"]);
    expect(f.calls[1].url).toContain("lat=48.860000&lon=2.360000");
    for (let i = 1; i < f.calls.length; i++) expect(f.calls[i].at - f.calls[i - 1].at).toBeGreaterThanOrEqual(MIN_SPACING_MS);
  });

  it("ignores a stale response that arrives after a newer search", async () => {
    const f = fakeFetch();
    const geo = nominatimClient(f.fetch);
    const old = geo.search("Paris");
    await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS);
    const fresh = geo.search("Lyon");
    expect(f.calls[0].init.signal?.aborted).toBe(true); // the old one is cancelled
    await vi.advanceTimersByTimeAsync(MIN_SPACING_MS);
    f.calls[1].answer([{ display_name: "Lyon" }]);
    f.calls[0].answer([{ display_name: "Paris" }]); // the stale answer lands last
    expect(await old).toBeNull();
    expect(await fresh).toEqual([{ display_name: "Lyon" }]);
  });

  it("sends the page's referrer and nothing but the query", async () => {
    const f = fakeFetch();
    const geo = nominatimClient(f.fetch);
    void geo.search("12 rue des Rosiers");
    await vi.advanceTimersByTimeAsync(SEARCH_PAUSE_MS);
    expect(f.calls[0].init.referrerPolicy).toBe("strict-origin-when-cross-origin");
    expect(f.calls[0].url).toBe("https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6&q=12%20rue%20des%20Rosiers");
  });
});
