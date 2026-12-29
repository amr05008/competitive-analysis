import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { USAGE_RETENTION_DAYS } from "../../src/config";
import { errorResult } from "../../src/contract/envelope";
import type { ToolName, ToolResult } from "../../src/contract/tools";
import { makeDeps } from "../../src/mcp";
import { limitsStub } from "../../src/shared/limits";
import { outcomeOf, UsageStore, type Outcome } from "../../src/shared/usage-store";

const DAY_MS = 86_400_000;
const ALL_DAYS = ["0000-01-01", "9999-12-31"] as const;

/** A Limits object of its own, so no test sees another's counts. */
const freshStub = () => env.LIMITS.get(env.LIMITS.newUniqueId());

/** Runs `fn` against a UsageStore with a cap of 3 on a fake clock, inside a fresh Limits object. */
function withStore<R>(start: number, fn: (store: UsageStore, clock: { t: number }, sql: SqlStorage) => R): Promise<R> {
  const clock = { t: start };
  return runInDurableObject(freshStub(), (_, state) =>
    fn(new UsageStore(state.storage.sql, () => clock.t, 3), clock, state.storage.sql),
  );
}

const columns = (sql: SqlStorage, table: string) =>
  sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((r) => r.name);

const days = (sql: SqlStorage, table: string) =>
  sql.exec<{ day: string }>(`SELECT DISTINCT day FROM ${table} ORDER BY day`).toArray().map((r) => r.day);

describe("UsageStore", () => {
  it("admits up to the cap, then refuses", async () => {
    const answers = await withStore(Date.UTC(2026, 9, 24, 12), (store) => [1, 2, 3, 4, 5].map(() => store.admit()));
    expect(answers).toEqual([true, true, true, false, false]);
  });

  it("the cap resets at UTC midnight", async () => {
    const answers = await withStore(Date.UTC(2026, 9, 24, 23, 59, 59, 999), (store, clock) => {
      const before = [1, 2, 3, 4].map(() => store.admit());
      clock.t += 1; // 2026-10-25T00:00:00.000Z
      return { before, after: store.admit() };
    });
    expect(answers).toEqual({ before: [true, true, true, false], after: true });
  });

  it("counts each tool and outcome per day", async () => {
    const rows = await withStore(Date.UTC(2026, 9, 24, 12), (store, clock) => {
      store.record("page_history", "ok");
      store.record("page_history", "ok");
      store.record("page_history", "source_rate_limited");
      store.record("sec_filings", "partial");
      clock.t += DAY_MS;
      store.record("page_history", "ok");
      return store.usage(...ALL_DAYS);
    });
    expect(rows).toEqual([
      { day: "2026-10-24", tool: "page_history", outcome: "ok", n: 2 },
      { day: "2026-10-24", tool: "page_history", outcome: "source_rate_limited", n: 1 },
      { day: "2026-10-24", tool: "sec_filings", outcome: "partial", n: 1 },
      { day: "2026-10-25", tool: "page_history", outcome: "ok", n: 1 },
    ]);
  });

  it("usage returns the days from fromDay to toDay, both included", async () => {
    const got = await withStore(Date.UTC(2026, 9, 20, 12), (store, clock) => {
      for (let i = 0; i < 5; i++) {
        store.record("job_openings", "ok");
        clock.t += DAY_MS;
      }
      return store.usage("2026-10-21", "2026-10-23").map((r) => r.day);
    });
    expect(got).toEqual(["2026-10-21", "2026-10-22", "2026-10-23"]);
  });

  it("usage keeps only day, tool, outcome and a count", async () => {
    const got = await withStore(Date.now(), (_store, _clock, sql) => ({
      usage: columns(sql, "usage"),
      calls: columns(sql, "calls"),
    }));
    expect(got).toEqual({ usage: ["day", "tool", "outcome", "n"], calls: ["day", "n"] });
  });

  it("records nothing for an unknown tool or outcome", async () => {
    const rows = await withStore(Date.now(), (store) => {
      store.record("example.com" as ToolName, "ok");
      store.record("page_history", "https://example.com/" as Outcome);
      return store.usage(...ALL_DAYS);
    });
    expect(rows).toEqual([]);
  });

  it(`rows older than USAGE_RETENTION_DAYS (${USAGE_RETENTION_DAYS}) are pruned on the first record of a new day`, async () => {
    expect(USAGE_RETENTION_DAYS).toBe(90);
    const today = Date.UTC(2026, 9, 24, 12);
    const got = await withStore(today - 91 * DAY_MS, (store, clock, sql) => {
      store.admit();
      store.record("page_history", "ok"); // 2026-07-25: 91 days before today
      clock.t = today - 90 * DAY_MS;
      store.admit();
      store.record("page_history", "ok"); // 2026-07-26: 90 days before today
      clock.t = today;
      store.record("page_history", "ok"); // the first record today prunes
      const afterFirst = { usage: days(sql, "usage"), calls: days(sql, "calls") };

      // Later records the same day don't prune again; the next day's first does.
      sql.exec("INSERT INTO usage (day, tool, outcome, n) VALUES ('2026-01-01', 'page_history', 'ok', 1)");
      store.record("page_history", "ok");
      const laterSameDay = days(sql, "usage");
      clock.t = today + DAY_MS;
      store.record("page_history", "ok");
      return { afterFirst, laterSameDay, nextDay: days(sql, "usage") };
    });
    expect(got.afterFirst).toEqual({ usage: ["2026-07-26", "2026-10-24"], calls: ["2026-07-26"] });
    expect(got.laterSameDay).toEqual(["2026-01-01", "2026-07-26", "2026-10-24"]);
    expect(got.nextDay).toEqual(["2026-10-24", "2026-10-25"]);
  });
});

describe("outcomeOf", () => {
  it.each<[string, ToolResult, Outcome]>([
    ["ok", { status: "ok", notes: [], retrieved_at: "2026-10-24" }, "ok"],
    ["partial", { status: "partial", notes: ["x"], retrieved_at: "2026-10-24" }, "partial"],
    ["error", errorResult("not_found", "x", []), "not_found"],
  ])("maps %s", (_s, result, outcome) => {
    expect(outcomeOf(result)).toBe(outcome);
  });
});

describe("the stored-copy cap", () => {
  it("admits up to its cap, apart from the call cap, and resets at UTC midnight", async () => {
    const answers = await withStore(Date.UTC(2026, 9, 24, 23, 59, 59, 999), (store, clock) => {
      const before = [1, 2, 3].map(() => store.admitStoredCopy(2));
      const calls = store.admit();
      clock.t += 1;
      return { before, calls, after: store.admitStoredCopy(2) };
    });
    expect(answers).toEqual({ before: [true, true, false], calls: true, after: true });
  });

  it("a cap of zero admits nothing, and old days are pruned with the rest", async () => {
    const result = await withStore(Date.UTC(2026, 9, 24, 12), (store, clock, sql) => {
      const zero = store.admitStoredCopy(0);
      store.admitStoredCopy(5);
      clock.t += (USAGE_RETENTION_DAYS + 1) * DAY_MS;
      store.record("page_history", "ok");
      return { zero, days: days(sql, "stored_copy"), columns: columns(sql, "stored_copy") };
    });
    expect(result).toEqual({ zero: false, days: [], columns: ["day", "n"] });
  });

  it("the Limits object counts against the configured cap", async () => {
    const stub = freshStub();
    expect(await stub.admitStoredCopy()).toBe(true);
  });
});

describe("stored-copy key refusals", () => {
  it("stay pending until acknowledged, and then only what is new is pending", async () => {
    const result = await withStore(Date.UTC(2026, 9, 24, 12), (store, clock) => {
      store.recordStoredCopyRefusal("status 403 SNAPSHOT_NOT_ON_PLAN");
      store.recordStoredCopyRefusal("status 403 SNAPSHOT_NOT_ON_PLAN");
      store.recordStoredCopyRefusal("status 401");
      const first = store.pendingStoredCopyRefusals();
      const unread = store.pendingStoredCopyRefusals();
      // One more arrives while the report is being sent: it isn't part of what gets acknowledged.
      store.recordStoredCopyRefusal("status 401");
      store.ackStoredCopyRefusals(first);
      const afterAck = store.pendingStoredCopyRefusals();
      store.ackStoredCopyRefusals(afterAck);
      clock.t += DAY_MS;
      store.recordStoredCopyRefusal("status 401");
      return { first, unread, afterAck, later: store.pendingStoredCopyRefusals() };
    });
    const both = [
      { day: "2026-10-24", detail: "status 401", n: 1, total: 1 },
      { day: "2026-10-24", detail: "status 403 SNAPSHOT_NOT_ON_PLAN", n: 2, total: 2 },
    ];
    expect(result.first).toEqual(both);
    expect(result.unread).toEqual(both);
    expect(result.afterAck).toEqual([{ day: "2026-10-24", detail: "status 401", n: 1, total: 2 }]);
    expect(result.later).toEqual([{ day: "2026-10-25", detail: "status 401", n: 1, total: 1 }]);
  });

  it("two reports of the same reading acknowledge it once: a refusal between them stays pending", async () => {
    const pending = await withStore(Date.UTC(2026, 9, 24, 12), (store) => {
      store.recordStoredCopyRefusal("status 402");
      const one = store.pendingStoredCopyRefusals();
      const two = store.pendingStoredCopyRefusals();
      store.recordStoredCopyRefusal("status 402");
      store.ackStoredCopyRefusals(one);
      store.ackStoredCopyRefusals(two);
      return store.pendingStoredCopyRefusals();
    });
    expect(pending).toEqual([{ day: "2026-10-24", detail: "status 402", n: 1, total: 2 }]);
  });

  it("an acknowledgement can't go past what was counted, and ignores totals that aren't", async () => {
    const pending = await withStore(Date.UTC(2026, 9, 24, 12), (store) => {
      store.recordStoredCopyRefusal("status 401");
      store.ackStoredCopyRefusals([
        { day: "2026-10-24", detail: "status 401", n: 1, total: 50 },
        { day: "2026-10-24", detail: "status 401", n: 1, total: -3 },
      ]);
      store.recordStoredCopyRefusal("status 401");
      return store.pendingStoredCopyRefusals();
    });
    expect(pending).toEqual([{ day: "2026-10-24", detail: "status 401", n: 1, total: 2 }]);
  });

  it("stores nothing that isn't a status and one of Exa's tags, and prunes old days", async () => {
    const result = await withStore(Date.UTC(2026, 9, 24, 12), (store, clock, sql) => {
      for (const d of ["status 403 for https://example.com/x", "https://example.com/pricing", "", "status 403 lowercase", "HTTP 403"]) {
        store.recordStoredCopyRefusal(d);
      }
      const junk = store.pendingStoredCopyRefusals();
      store.recordStoredCopyRefusal("status 402");
      clock.t += (USAGE_RETENTION_DAYS + 1) * DAY_MS;
      store.record("page_history", "ok");
      return { junk, days: days(sql, "stored_copy_refusals"), columns: columns(sql, "stored_copy_refusals") };
    });
    expect(result).toEqual({ junk: [], days: [], columns: ["day", "detail", "n", "acked"] });
  });

  it("one report holds at most twenty rows; the rest wait for the next", async () => {
    const result = await withStore(Date.UTC(2026, 9, 24, 12), (store) => {
      for (let i = 0; i < 26; i++) store.recordStoredCopyRefusal(`status 403 TAG_${String.fromCharCode(65 + i)}`);
      const first = store.pendingStoredCopyRefusals();
      store.ackStoredCopyRefusals(first);
      return { first: first.length, rest: store.pendingStoredCopyRefusals().length };
    });
    expect(result).toEqual({ first: 20, rest: 6 });
  });
});

describe("a key refusal during a tool call", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["JSON with a tag", () => Response.json({ tag: "SNAPSHOT_NOT_ON_PLAN" }, { status: 403 }), "status 403 SNAPSHOT_NOT_ON_PLAN"],
    ["an empty body", () => new Response(null, { status: 401 }), "status 401"],
    ["plain text", () => new Response("Payment required", { status: 402 }), "status 402"],
    ["an HTML page", () => new Response("<html>Forbidden</html>", { status: 403 }), "status 403"],
  ])("with %s is counted, by work the request is kept alive for", async (_name, answer, detail) => {
    vi.stubGlobal("fetch", async () => answer());
    const stub = freshStub();
    const kept: Promise<unknown>[] = [];
    const deps = makeDeps({ ...env, EXA_API_KEY: "KEY", LIMITS: { idFromName: () => stub.id, get: () => stub } } as unknown as Env, (work) => kept.push(work));
    const r = await deps.storedCopy!.read("https://example.com/secret-path", "2026-09-01");
    expect(r).toEqual({ ok: false, detail });
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect((await stub.pendingStoredCopyRefusals()).map((x) => [x.detail, x.n])).toEqual([[detail, 1]]);
  });

  it("an outage with a body that isn't JSON is not the key's fault", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>Bad gateway</html>", { status: 502 }));
    const stub = freshStub();
    const kept: Promise<unknown>[] = [];
    const deps = makeDeps({ ...env, EXA_API_KEY: "KEY", LIMITS: { idFromName: () => stub.id, get: () => stub } } as unknown as Env, (work) => kept.push(work));
    expect(await deps.storedCopy!.read("https://example.com/", "2026-09-01")).toEqual({ ok: false, detail: "status 502" });
    expect(kept).toEqual([]);
    expect(await stub.pendingStoredCopyRefusals()).toEqual([]);
  });
});

describe("makeDeps", () => {
  it("has no stored-copy source without the server's Exa key, and one with it", () => {
    expect(makeDeps({ ...env, EXA_API_KEY: undefined } as Env).storedCopy).toBeUndefined();
    expect(makeDeps({ ...env, EXA_API_KEY: "KEY" } as Env).storedCopy).toBeDefined();
  });
});

describe("Limits", () => {
  it("self-check calls count toward the cap but not usage", async () => {
    const stub = freshStub();
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await stub.admit("page_history", true)).allowed);
    expect(answers).toEqual([true, true, true, false]);
    await stub.record("page_history", "ok", true);
    expect(await stub.usage(...ALL_DAYS)).toEqual([]);
    // An ordinary call's outcome is counted.
    await stub.record("page_history", "ok", false);
    expect((await stub.usage(...ALL_DAYS)).map((r) => [r.tool, r.outcome, r.n])).toEqual([["page_history", "ok", 1]]);
  });

  it("an ordinary call refused by the cap counts as server_busy", async () => {
    const stub = freshStub();
    for (let i = 0; i < 3; i++) expect((await stub.admit("job_openings", false)).allowed).toBe(true);
    expect((await stub.admit("job_openings", false)).allowed).toBe(false);
    expect((await stub.usage(...ALL_DAYS)).map((r) => [r.tool, r.outcome, r.n])).toEqual([
      ["job_openings", "server_busy", 1],
    ]);
  });

  it("limitsStub is one global object", () => {
    expect(limitsStub(env).id.equals(env.LIMITS.idFromName("global"))).toBe(true);
  });

  describe("archive requests", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("archiveFetch passes its options on and returns the outcome", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("captured"));
      const url = "https://web.archive.org/web/2026/https://example.com/";
      expect(await freshStub().archiveFetch(url, { maxBytes: 4 })).toMatchObject({ ok: true, url, text: "capt", truncated: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toBe(url);
    });

    it.each<[string, () => DurableObjectStub]>([
      ["rejects", () => ({ archiveFetch: () => Promise.reject(new Error("Durable Object reset because its code was updated")) }) as unknown as DurableObjectStub],
      ["can't be reached", () => { throw new Error("Durable Object is overloaded"); }],
    ])("makeDeps's archive returns server_busy, never a rejection, when the gate %s", async (_kind, get) => {
      const LIMITS = { idFromName: () => ({}), get } as unknown as Env["LIMITS"];
      const url = "https://web.archive.org/a";
      expect(await makeDeps({ ...env, LIMITS }).archive(url)).toEqual({
        ok: false,
        reason: "server_busy",
        url,
        detail: "the archive gate is unavailable",
      });
    });

    it("makeDeps's archive goes through the global object's gate", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 429 }));
      const { archive } = makeDeps(env);
      expect(await archive("https://web.archive.org/a")).toMatchObject({ ok: false, reason: "source_rate_limited" });
      // The refusal started the cooldown in the global object: neither path fetches again.
      expect(await archive("https://web.archive.org/b")).toMatchObject({ ok: false, reason: "source_rate_limited" });
      expect(await limitsStub(env).archiveFetch("https://web.archive.org/c")).toMatchObject({
        ok: false,
        reason: "source_rate_limited",
      });
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});
