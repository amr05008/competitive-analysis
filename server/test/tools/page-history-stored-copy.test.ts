import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pageHistoryOutput, type PageHistoryInput, type PageHistoryResult } from "../../src/contract/tools";
import { SELF_CHECKS } from "../../src/selfcheck";
import { REFUSED_STATUS, type ArchiveFetch } from "../../src/shared/http";
import { Subrequests } from "../../src/shared/subrequests";
import type { StoredCopy, StoredCopyOutcome, StoredCopySource } from "../../src/sources/exa";
import { pageHistory } from "../../src/tools/page-history";
import { ARCHIVE_OFF, STORED_COPY_USED } from "../../src/tools/stored-copy";
import { fakeArchive } from "../helpers/fake-archive";

const NOW = Date.UTC(2026, 11, 29, 12); // 2026-12-29
const PAGE = "https://example.com/pricing";
const RECENT: PageHistoryInput = { url: PAGE, from: "2026-01" };
const EARLIEST = { timestamp: "20200301000000", digest: "EARLIEST" };
const CAPTURES = ["20260610120000", "20260815120000", "20261020120000"];

const html = (copy: string) =>
  `<!doctype html><html><head><title>${copy} | Example</title></head><body><h1>Plans for ${copy}</h1><h2>${copy} features</h2></body></html>`;
const archiveWith = (opts: { failAt?: number; failures?: Record<string, { status: number }> } = {}) =>
  fakeArchive({
    rows: [EARLIEST, ...CAPTURES.map((timestamp, i) => ({ timestamp, digest: `D${i}` }))],
    pages: { [EARLIEST.timestamp]: html("Alpha"), ...Object.fromEntries(CAPTURES.map((t, i) => [t, html(i < 2 ? "Alpha" : "Bravo")])) },
    ...opts,
  });

const copy = (headline: string): StoredCopy => ({ title: "Pricing | Example", headline, subheadings: [] });
const TWO: Record<string, StoredCopyOutcome> = {
  "2026-07-01": { ok: true, copy: copy("Plans for teams") },
  "2026-12-29": { ok: true, copy: copy("Plans for agents") },
};
function fakeSource(at: Record<string, StoredCopyOutcome> = TWO): StoredCopySource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async read(_url, asOf) {
      asked.push(asOf);
      return at[asOf] ?? { ok: true, copy: null };
    },
  };
}

const schema = z.object(pageHistoryOutput);
async function call(
  input: PageHistoryInput,
  archive: ArchiveFetch,
  storedCopy?: StoredCopySource,
  opts: { hardDeadlineMs?: number } = {},
): Promise<PageHistoryResult> {
  const result = await pageHistory(
    input,
    {
    fetch: async () => {
      throw new Error("page_history must not use fetch");
    },
    archive,
    cache: await caches.open(`page-history-stored-${crypto.randomUUID()}`),
    now: () => NOW,
      subrequests: new Subrequests(45),
      storedCopy,
    },
    opts,
  );
  expect(schema.safeParse(result).error).toBeUndefined();
  return result;
}
const selfCheck = SELF_CHECKS.find((c) => c.tool === "page_history")!;

describe("page_history's stored-copy fallback", () => {
  it("isn't asked when the archive gave readable captures", async () => {
    const source = fakeSource();
    const r = await call(RECENT, archiveWith(), source);
    expect(r.status).toBe("ok");
    expect(r.changes).toHaveLength(1);
    expect(source.asked).toEqual([]);
    expect(r.stored_copy_windows).toBeUndefined();
  });

  it("stands in when the archive refuses the first capture read, and the result stays partial", async () => {
    const source = fakeSource();
    const r = await call(RECENT, archiveWith({ failAt: 3 }), source);
    expect(r.status).toBe("partial");
    expect(r.changes).toEqual([]);
    expect(source.asked.sort()).toEqual(["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"]);
    expect(r.stored_copy_windows).toEqual([
      { from: "2026-07-01", to: "2026-12-29", source: "exa", changed: true, before: copy("Plans for teams"), after: copy("Plans for agents") },
    ]);
    expect(r.notes.some((n) => n.startsWith(STORED_COPY_USED))).toBe(true);
    // The archive is still refusing, and the self-check still says so.
    expect(selfCheck.pass(r)).toContain("HTTP 429");
  });

  it("turns a refused capture listing into a partial result when stored copies can be compared", async () => {
    const source = fakeSource();
    const r = await call(RECENT, archiveWith({ failAt: 2 }), source);
    expect(r.status).toBe("partial");
    expect(r.error).toBeUndefined();
    expect(r.first_capture?.timestamp).toBe(EARLIEST.timestamp);
    expect(r.captures_in_range).toBeUndefined();
    expect(r.changes).toEqual([]);
    expect(r.stored_copy_windows).toHaveLength(1);
    expect(r.notes.some((n) => n.startsWith("archive refused the capture listing") && n.includes("HTTP 429"))).toBe(true);
    expect(selfCheck.pass(r)).toContain("HTTP 429");
  });

  it("a refused listing stays an error when there's nothing to compare, with the reason why", async () => {
    const source = fakeSource({ "2026-12-29": { ok: true, copy: copy("Only one") } });
    const r = await call(RECENT, archiveWith({ failAt: 2 }), source);
    expect(r.status).toBe("error");
    expect(r.error?.reason).toBe("source_rate_limited");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes.some((n) => n.includes("too few to compare"))).toBe(true);
  });

  it("a failed lookup is noted and the result is what it would have been", async () => {
    const all = Object.fromEntries(["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"].map((d) => [d, { ok: false, detail: "status 401" } as const]));
    const r = await call(RECENT, archiveWith({ failAt: 3 }), fakeSource(all));
    expect(r.status).toBe("partial");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes.some((n) => n.includes("stored-copy lookup (Exa) failed for 4 of 4 dates (status 401)"))).toBe(true);
  });

  it("stands in when the archive has no capture in range, or none it can serve", async () => {
    const none = fakeSource();
    const empty = await call(RECENT, fakeArchive({ rows: [EARLIEST], pages: {} }), none);
    expect(empty.status).toBe("ok");
    expect(empty.captures_in_range).toBe(0);
    expect(empty.stored_copy_windows).toHaveLength(1);

    const unserved = fakeSource();
    const failures = Object.fromEntries(CAPTURES.map((t) => [t, { status: 404 }]));
    const r = await call(RECENT, archiveWith({ failures }), unserved);
    expect(unserved.asked).toHaveLength(4);
    expect(r.stored_copy_windows).toHaveLength(1);
  });

  it("isn't asked when this server, not the archive, cut the search short", async () => {
    const source = fakeSource();
    const inner = archiveWith();
    const busy: ArchiveFetch = async (url, opts) =>
      url.includes("id_/") ? { ok: false, reason: "server_busy", status: REFUSED_STATUS, url, detail: "out of time" } : inner(url, opts);
    const r = await call(RECENT, busy, source);
    expect(r.status).toBe("partial");
    expect(source.asked).toEqual([]);
    expect(r.stored_copy_windows).toBeUndefined();
  });

  it("a 502 on the listing or on a capture isn't a refusal: the result and its advice are unchanged", async () => {
    const inner = archiveWith();
    const failing = (match: (url: string) => boolean): ArchiveFetch => async (url, opts) =>
      match(url) && !url.includes("limit=1") ? { ok: false, reason: "source_unavailable", status: 502, url, detail: "HTTP 502" } : inner(url, opts);

    const listing = fakeSource();
    const listed = await call(RECENT, failing((u) => u.includes("/cdx/")), listing);
    expect(listed.status).toBe("error");
    expect(listed.error?.reason).toBe("source_unavailable");
    expect(listing.asked).toEqual([]);

    const capture = fakeSource();
    const read = await call(RECENT, failing((u) => u.includes("id_/")), capture);
    expect(read.status).toBe("partial");
    expect(read.notes.some((n) => n.includes("call again with a narrower range"))).toBe(true);
    expect(capture.asked).toEqual([]);
    expect(read.stored_copy_windows).toBeUndefined();
  });

  it("a lookup still running at the hard deadline is cut, and the result says so", async () => {
    const signals: AbortSignal[] = [];
    const hanging: StoredCopySource = {
      read: (_url, _asOf, signal) =>
        new Promise((resolve) => {
          signals.push(signal!);
          signal!.addEventListener("abort", () => resolve({ ok: false, detail: "this call ran out of time" }));
        }),
    };
    const r = await call(RECENT, fakeArchive({ rows: [EARLIEST], pages: {} }), hanging, { hardDeadlineMs: 60 });
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes.some((n) => n.includes("stored-copy lookup (Exa)"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("isn't asked for a range that ends before the stored copies begin", async () => {
    const source = fakeSource();
    const r = await call({ url: PAGE, from: "2025-01", to: "2025-06" }, archiveWith({ failAt: 2 }), source);
    expect(r.status).toBe("error");
    expect(source.asked).toEqual([]);
  });

  it("without a source, a refusal is what it was before", async () => {
    const r = await call(RECENT, archiveWith({ failAt: 3 }));
    expect(r.status).toBe("partial");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes.join(" ")).not.toContain("Exa");
  });

  it("a failed lookup's note never reads as the archive's own HTTP 403", async () => {
    const all = Object.fromEntries(["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"].map((d) => [d, { ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" } as const]));
    const r = await call(RECENT, fakeArchive({ rows: [EARLIEST], pages: {} }), fakeSource(all));
    expect(r.notes.join(" ")).not.toContain("HTTP 403");
  });
});

describe("page_history with the archive switched off", () => {
  const noArchive: ArchiveFetch = async () => {
    throw new Error("page_history must not ask the archive when it is off");
  };
  async function off(input: PageHistoryInput, storedCopy?: StoredCopySource, opts: { hardDeadlineMs?: number } = {}): Promise<PageHistoryResult> {
    const result = await pageHistory(input, {
      fetch: async () => {
        throw new Error("page_history must not use fetch");
      },
      archive: noArchive,
      archiveOff: true,
      cache: await caches.open(`page-history-off-${crypto.randomUUID()}`),
      now: () => NOW,
      subrequests: new Subrequests(45),
      storedCopy,
    }, opts);
    expect(schema.safeParse(result).error).toBeUndefined();
    return result;
  }
  const failing = (dates: string[]) => Object.fromEntries(dates.map((d) => [d, { ok: false, detail: "status 401" } as const]));
  const ALL = ["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"];

  it("answers from stored copies alone, ok, with no archive request", async () => {
    const source = fakeSource();
    const r = await off(RECENT, source);
    expect(r.status).toBe("ok");
    expect(source.asked.sort()).toEqual(ALL);
    expect(r.stored_copy_windows).toHaveLength(1);
    expect(r.changes).toEqual([]);
    expect(r.first_capture).toBeNull();
    expect(r.fetches_used).toBe(0);
    expect(r.notes[0].startsWith(ARCHIVE_OFF)).toBe(true);
    expect(r.notes.some((n) => n.startsWith(STORED_COPY_USED) || n.startsWith("archive refused"))).toBe(false);
    expect(selfCheck.pass(r)).toBeNull();
  });

  it("is an error without a stored-copy source, never an empty answer", async () => {
    const r = await off(RECENT);
    expect(r.status).toBe("error");
    expect(r.error?.reason).toBe("source_unavailable");
    expect(selfCheck.pass(r)).toContain("source_unavailable");
  });

  it("is an error when every date failed, and the self-check says why", async () => {
    const r = await off(RECENT, fakeSource(failing(ALL)));
    expect(r.status).toBe("error");
    expect(r.error?.detail).toContain("status 401");
    expect(selfCheck.pass(r)).toContain("status 401");
  });

  it("is partial when a date failed but the rest compare", async () => {
    const r = await off(RECENT, fakeSource({ ...TWO, ...failing(["2026-05-01"]) }));
    expect(r.status).toBe("partial");
    expect(r.stored_copy_windows).toHaveLength(1);
    expect(r.notes.some((n) => n.includes("failed for 1 of 4 dates"))).toBe(true);
  });

  it("too few copies to compare is an answer that sends the caller to the archive, and fails the self-check", async () => {
    const r = await off(RECENT, fakeSource({ "2026-12-29": { ok: true, copy: copy("Only one") } }));
    expect(r.status).toBe("ok");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes[0].startsWith(ARCHIVE_OFF)).toBe(true);
    expect(r.notes.some((n) => n.includes("too few to compare"))).toBe(true);
    expect(r.notes.at(-1)).toContain("fetch Wayback Machine captures yourself");
    expect(selfCheck.pass(r)).toBe("no stored-copy windows");
  });

  it("asks nothing when the range holds fewer than two of its dates", async () => {
    const source = fakeSource();
    const r = await off({ url: PAGE, from: "2024-01", to: "2024-06" }, source);
    expect(source.asked).toEqual([]);
    expect(r.status).toBe("ok");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes[0]).toContain("nothing was looked up");
    expect(selfCheck.pass(r)).toBe("no stored-copy windows");
  });

  it("still refuses a bad address before asking anything", async () => {
    const source = fakeSource();
    const r = await off({ url: "not a url" }, source);
    expect(r.error?.reason).toBe("bad_input");
    expect(source.asked).toEqual([]);
  });

  it("one stalled date doesn't lose the dates that answered", async () => {
    const three: Record<string, StoredCopyOutcome> = {
      "2026-05-01": { ok: true, copy: copy("Plans for teams") },
      "2026-07-01": { ok: true, copy: copy("Plans for teams") },
      "2026-09-01": { ok: true, copy: copy("Plans for agents") },
    };
    const source: StoredCopySource = {
      read: (_url, asOf) => (asOf in three ? Promise.resolve(three[asOf]) : new Promise(() => {})),
    };
    const r = await off(RECENT, source, { hardDeadlineMs: 200 });
    expect(r.status).toBe("partial");
    expect(r.stored_copy_windows).toHaveLength(2);
    expect(r.notes.some((n) => n.includes("failed for 1 of 4 dates (cut at the call's time limit)"))).toBe(true);
  });

  it("is an error when every date stalls past the deadline", async () => {
    const r = await off(RECENT, { read: () => new Promise(() => {}) }, { hardDeadlineMs: 200 });
    expect(r.status).toBe("error");
    expect(r.error?.reason).toBe("source_unavailable");
    expect(r.error?.detail).toContain("cut at the call's time limit");
  });

  it("a failed date with too few copies left stays partial, with both notes", async () => {
    const r = await off(RECENT, fakeSource({ "2026-12-29": { ok: true, copy: copy("Only one") }, ...failing(["2026-05-01"]) }));
    expect(r.status).toBe("partial");
    expect(r.stored_copy_windows).toBeUndefined();
    expect(r.notes.some((n) => n.includes("failed for 1 of 4 dates"))).toBe(true);
    expect(r.notes.some((n) => n.includes("too few to compare"))).toBe(true);
    expect(selfCheck.pass(r)).toBe("no stored-copy windows");
  });

  it("tells a caller on older instructions that nothing was refused and to fetch captures itself", async () => {
    const r = await off(RECENT, fakeSource());
    const last = r.notes.at(-1)!;
    expect(last).toContain("wasn't asked and didn't refuse");
    expect(last).toContain("treat this tool as not available");
    expect(r.notes.join(" ")).not.toMatch(/archive refused|wait a few minutes|call again with the same input|HTTP 4/);
  });

  it("a copy the source already returned survives a cache write that stalls past the deadline", async () => {
    const real = await caches.open(`page-history-off-stall-${crypto.randomUUID()}`);
    const stalled = { match: (k: Request | string) => real.match(k), put: () => new Promise<void>(() => {}), delete: (k: Request | string) => real.delete(k) } as unknown as Cache;
    const result = await pageHistory(
      { url: PAGE, from: "2026-09" },
      {
        fetch: async () => {
          throw new Error("page_history must not use fetch");
        },
        archive: noArchive,
        archiveOff: true,
        cache: stalled,
        now: () => NOW,
        subrequests: new Subrequests(45),
        storedCopy: fakeSource({ "2026-09-01": { ok: true, copy: copy("Plans for teams") }, "2026-12-29": { ok: true, copy: copy("Plans for agents") } }),
      },
      { hardDeadlineMs: 200 },
    );
    expect(result.status).toBe("ok");
    expect(result.stored_copy_windows).toHaveLength(1);
    expect(selfCheck.pass(result)).toBeNull();
  });
});
