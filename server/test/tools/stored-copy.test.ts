import { describe, expect, it } from "vitest";
import type { StoredCopy, StoredCopyOutcome, StoredCopySource } from "../../src/sources/exa";
import { STORED_COPY_USED, storedCopyDates, storedCopyWindows } from "../../src/tools/stored-copy";

const NOW = Date.UTC(2026, 11, 29, 12); // 2026-12-29
const URL_ = "https://example.com/pricing";
const RANGE = { from: "2024-12", to: "2026-12" };
const copy = (headline: string): StoredCopy => ({ title: "Pricing | Example", headline, subheadings: ["Free", "Pro"] });

function fakeSource(at: Record<string, StoredCopyOutcome>): StoredCopySource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async read(_url, asOf) {
      asked.push(asOf);
      return at[asOf] ?? { ok: true, copy: null };
    },
  };
}
const freshCache = () => caches.open(`stored-copy-${crypto.randomUUID()}`);

describe("storedCopyDates", () => {
  it("is the first of the months 7, 5 and 3 back, then today", () => {
    expect(storedCopyDates(NOW, "2024-12", "2026-12")).toEqual(["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"]);
  });

  it("wraps across the year, and the oldest date is always inside 8 months", () => {
    expect(storedCopyDates(Date.UTC(2027, 1, 28), "2020-01", "2027-02")).toEqual(["2026-07-01", "2026-09-01", "2026-11-01", "2027-02-28"]);
    expect(storedCopyDates(Date.UTC(2026, 11, 31), "2020-01", "2026-12")[0]).toBe("2026-05-01");
  });

  it("keeps only dates in the months asked for", () => {
    expect(storedCopyDates(NOW, "2026-07", "2026-10")).toEqual(["2026-07-01", "2026-09-01"]);
    expect(storedCopyDates(NOW, "2020-01", "2025-12")).toEqual([]);
  });
});

describe("storedCopyWindows", () => {
  it("compares neighbouring dates and says which changed", async () => {
    const source = fakeSource({
      "2026-05-01": { ok: true, copy: copy("Plans for teams") },
      "2026-07-01": { ok: true, copy: copy("Plans for teams") },
      "2026-09-01": { ok: true, copy: copy("Plans for agents") },
      "2026-12-29": { ok: true, copy: copy("Plans for agents") },
    });
    const r = (await storedCopyWindows(source, await freshCache(), URL_, RANGE, NOW))!;
    expect(r.windows.map((w) => [w.from, w.to, w.changed])).toEqual([
      ["2026-05-01", "2026-07-01", false],
      ["2026-07-01", "2026-09-01", true],
      ["2026-09-01", "2026-12-29", false],
    ]);
    expect(r.windows[1]).toMatchObject({ source: "exa", before: { headline: "Plans for teams" }, after: { headline: "Plans for agents" } });
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0].startsWith(STORED_COPY_USED)).toBe(true);
    expect(r.notes[0]).toContain("not capture dates");
  });

  it("spans a date with no stored copy", async () => {
    const source = fakeSource({
      "2026-05-01": { ok: true, copy: copy("A") },
      "2026-12-29": { ok: true, copy: copy("B") },
    });
    const r = (await storedCopyWindows(source, await freshCache(), URL_, RANGE, NOW))!;
    expect(r.windows.map((w) => [w.from, w.to, w.changed])).toEqual([["2026-05-01", "2026-12-29", true]]);
  });

  it("one readable copy is too few to compare, and says so", async () => {
    const source = fakeSource({ "2026-12-29": { ok: true, copy: copy("A") } });
    const r = (await storedCopyWindows(source, await freshCache(), URL_, RANGE, NOW))!;
    expect(r.windows).toEqual([]);
    expect(r.notes).toEqual(["Exa had a readable stored copy of this page at 1 of the 4 dates asked about, too few to compare"]);
  });

  it("a failure is noted with its detail, isn't retried and isn't cached", async () => {
    const cache = await freshCache();
    const failing = fakeSource({
      "2026-05-01": { ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" },
      "2026-07-01": { ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" },
      "2026-09-01": { ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" },
      "2026-12-29": { ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" },
    });
    const r = (await storedCopyWindows(failing, cache, URL_, RANGE, NOW))!;
    expect(r.windows).toEqual([]);
    expect(r.notes).toEqual(["the stored-copy lookup (Exa) failed for 4 of 4 dates (status 403 SNAPSHOT_NOT_ON_PLAN) and wasn't retried"]);
    expect(failing.asked).toHaveLength(4);
    const working = fakeSource({ "2026-05-01": { ok: true, copy: copy("A") }, "2026-12-29": { ok: true, copy: copy("A") } });
    await storedCopyWindows(working, cache, URL_, RANGE, NOW);
    expect(working.asked).toHaveLength(4);
  });

  it("answers are cached, including no stored copy, so a repeat asks nothing", async () => {
    const cache = await freshCache();
    const at = { "2026-05-01": { ok: true, copy: copy("A") }, "2026-12-29": { ok: true, copy: copy("B") } } as const;
    await storedCopyWindows(fakeSource(at), cache, URL_, RANGE, NOW);
    const again = fakeSource(at);
    const r = (await storedCopyWindows(again, cache, URL_, RANGE, NOW))!;
    expect(again.asked).toEqual([]);
    expect(r.windows).toHaveLength(1);
  });

  it("an outage isn't cached as missing history: the next call asks again and compares", async () => {
    const cache = await freshCache();
    const down = Object.fromEntries(["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"].map((d) => [d, { ok: false, detail: "an unreadable answer" } as const]));
    expect((await storedCopyWindows(fakeSource(down), cache, URL_, RANGE, NOW))!.windows).toEqual([]);
    const up = fakeSource({ "2026-05-01": { ok: true, copy: copy("A") }, "2026-12-29": { ok: true, copy: copy("B") } });
    const r = (await storedCopyWindows(up, cache, URL_, RANGE, NOW))!;
    expect(up.asked).toHaveLength(4);
    expect(r.windows).toHaveLength(1);
  });

  it("leaves out a pair with no field in common, and says so when none is left", async () => {
    const titled: StoredCopy = { title: "Pricing", headline: "", subheadings: [] };
    const headed: StoredCopy = { title: "", headline: "Plans", subheadings: [] };
    const source = fakeSource({ "2026-05-01": { ok: true, copy: titled }, "2026-12-29": { ok: true, copy: headed } });
    const r = (await storedCopyWindows(source, await freshCache(), URL_, RANGE, NOW))!;
    expect(r.windows).toEqual([]);
    expect(r.notes).toEqual(["Exa's stored copies of this page share no title or heading to compare"]);
  });

  it("a copy sharing no field with its neighbours doesn't hide a change between them", async () => {
    const t = (title: string): StoredCopy => ({ title, headline: "", subheadings: [] });
    const odd: StoredCopy = { title: "", headline: "Plans", subheadings: [] };
    const at = {
      "2026-05-01": { ok: true, copy: t("Old") },
      "2026-07-01": { ok: true, copy: odd },
      "2026-09-01": { ok: true, copy: t("New") },
      "2026-12-29": { ok: true, copy: t("New") },
    } as const;
    const four = (await storedCopyWindows(fakeSource(at), await freshCache(), URL_, RANGE, NOW))!;
    expect(four.windows.map((w) => [w.from, w.to, w.changed])).toEqual([
      ["2026-05-01", "2026-09-01", true],
      ["2026-09-01", "2026-12-29", false],
    ]);
    // The note names the dates compared, not the one that was read and set aside.
    expect(four.notes[0]).toContain("as of 2026-05-01, 2026-09-01, 2026-12-29;");
    expect(four.notes[0]).not.toContain("2026-07-01");

    const { "2026-12-29": _dropped, ...three } = at;
    const r = (await storedCopyWindows(fakeSource(three), await freshCache(), URL_, RANGE, NOW))!;
    expect(r.windows.map((w) => [w.from, w.to, w.changed])).toEqual([["2026-05-01", "2026-09-01", true]]);
  });

  it("hands the call's deadline to every read", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const signal = new AbortController().signal;
    await storedCopyWindows({ read: async (_u, _d, s) => (seen.push(s), { ok: true, copy: null }) }, await freshCache(), URL_, RANGE, NOW, signal);
    expect(seen).toEqual([signal, signal, signal, signal]);
  });

  it("asks nothing when fewer than two dates fall in the range", async () => {
    const source = fakeSource({});
    expect(await storedCopyWindows(source, await freshCache(), URL_, { from: "2026-12", to: "2026-12" }, NOW)).toBeNull();
    expect(source.asked).toEqual([]);
  });
});
