import { describe, expect, it } from "vitest";
import { z } from "zod";
import { pageHistoryOutput, type PageHistoryInput, type PageHistoryResult } from "../../src/contract/tools";
import { SELF_CHECKS } from "../../src/selfcheck";
import { REFUSED_STATUS, type ArchiveFetch } from "../../src/shared/http";
import { Subrequests } from "../../src/shared/subrequests";
import type { StoredCopy, StoredCopyOutcome, StoredCopySource } from "../../src/sources/exa";
import { pageHistory } from "../../src/tools/page-history";
import { STORED_COPY_USED } from "../../src/tools/stored-copy";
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
