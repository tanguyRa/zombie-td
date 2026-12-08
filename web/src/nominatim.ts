// The place search's Nominatim client, within its usage policy
// (https://operations.osmfoundation.org/policies/nominatim/): a search waits
// for a pause, requests (searches and reverse lookups alike) go out at least
// a second apart, a newer request of the same kind cancels the one in flight
// (its answer is never shown), and every request sends the page's referrer.

const BASE = "https://nominatim.openstreetmap.org";
/// A search goes out only after this long without a newer one.
export const SEARCH_PAUSE_MS = 400;
/// At most one request per second.
export const MIN_SPACING_MS = 1000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function nominatimClient(fetchFn: typeof fetch = (url, init) => fetch(url, init)) {
  let nextAt = 0; // earliest time the next request may go out
  const live: Record<"search" | "reverse", AbortController | undefined> = { search: undefined, reverse: undefined };

  // The parsed answer, or null when a newer request of `kind` superseded it.
  async function get(kind: "search" | "reverse", path: string, pauseMs: number): Promise<unknown> {
    live[kind]?.abort();
    const ctl = (live[kind] = new AbortController());
    await wait(pauseMs);
    while (!ctl.signal.aborted && Date.now() < nextAt) await wait(nextAt - Date.now());
    if (ctl.signal.aborted) return null;
    nextAt = Date.now() + MIN_SPACING_MS;
    try {
      const r = await fetchFn(`${BASE}${path}`, { signal: ctl.signal, referrerPolicy: "strict-origin-when-cross-origin" });
      if (!r.ok) throw new Error(`${kind} failed (${r.status})`);
      const j: unknown = await r.json();
      return ctl.signal.aborted ? null : j;
    } catch (e) {
      if (ctl.signal.aborted) return null;
      throw e;
    }
  }

  return {
    /// Search results (addressdetails=1: the admin fields for the profile), or null if superseded.
    search: (q: string) => get("search", `/search?format=jsonv2&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`, SEARCH_PAUSE_MS),
    /// Reverse geocode at zoom 14 (suburb, an admin level: no street), or null if superseded.
    reverse: (lat: number, lon: number) => get("reverse", `/reverse?format=jsonv2&zoom=14&addressdetails=1&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`, 0),
  };
}
