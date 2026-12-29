import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { limitsStub } from "../src/shared/limits";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_REASONS, errorResult } from "../src/contract/envelope";
import { TOOL_NAMES, type ToolName, type ToolResult } from "../src/contract/tools";
import type { runTool } from "../src/mcp";
import { SCHEDULE, SELF_CHECKS, runScheduled, runSelfCheck, weeklySummary } from "../src/selfcheck";
import { USER_AGENT } from "../src/config";
import { DISCORD_MAX_CHARS, postDiscord } from "../src/discord";
import type { UsageRow } from "../src/shared/usage-store";
import wranglerToml from "../wrangler.toml?raw";

const NOW = Date.parse("2026-10-24T06:00:00Z"); // a Saturday
const MONDAY = Date.parse("2026-10-26T06:00:00Z");

const base = { notes: [], retrieved_at: "2026-10-24" };
const PASSING: Record<ToolName, ToolResult> = {
  page_history: {
    ...base,
    status: "ok",
    captures_in_range: 5,
    first_capture: { timestamp: "20200101000000", date: "2020-01-01", link: "https://web.archive.org/x" },
  },
  job_openings: { ...base, status: "ok", board: { ats: "greenhouse", slug: "hightouch", url: "https://x.test" } },
  hacker_news_mentions: {
    ...base,
    status: "ok",
    years: [{ year: 2026, stories: 3, comments: 1, sample_titles: [], search_link: "https://x.test" }],
  },
  sec_filings: {
    ...base,
    status: "ok",
    entities: [
      {
        name: "Stripe, Inc.",
        cik: "1",
        state: null,
        former_names: [],
        exact_match: true,
        edgar_link: "https://x.test",
        filings: [],
        form_d: [
          {
            date_filed: "2026-01-01",
            link: "https://x.test",
            amendment: false,
            total_offering_amount: null,
            total_amount_sold: null,
            date_of_first_sale: null,
            industry_group: null,
            year_of_incorporation: null,
          },
        ],
      },
    ],
  },
} as Record<ToolName, ToolResult>;

type Call = { name: ToolName; input: unknown; selfCheck: boolean };

function fakeRunner(overrides: Partial<Record<ToolName, ToolResult>> = {}) {
  const calls: Call[] = [];
  const run = (async (name: ToolName, input: unknown, _env: Env, _ctx: ExecutionContext, opts: { selfCheck: boolean }) => {
    calls.push({ name, input, selfCheck: opts.selfCheck });
    return overrides[name] ?? PASSING[name];
  }) as typeof runTool;
  return { run, calls };
}

function fakeFetcher(status = 204) {
  const posts: { url: string; body: { content: string } }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetcher, posts };
}

const HOOK = "https://discord.test/api/webhooks/fake";
const withEnv = (extra: Record<string, unknown>) => ({ ...env, ...extra }) as unknown as Env;

afterEach(() => vi.restoreAllMocks());

describe("SELF_CHECKS", () => {
  it("are exactly the four checks", () => {
    expect(SELF_CHECKS.map((c) => c.tool)).toEqual(["page_history", "job_openings", "hacker_news_mentions", "sec_filings"]);
    expect(SELF_CHECKS[0]!.input(NOW)).toEqual({ url: "https://hightouch.com/", from: "2026-07", max_changes: 2 });
    expect(SELF_CHECKS[1]!.input(NOW)).toEqual({ domain: "hightouch.com", company_name: "Hightouch" });
    expect(SELF_CHECKS[2]!.input(NOW)).toEqual({ query: "Hightouch", years: 2 });
    expect(SELF_CHECKS[3]!.input(NOW)).toEqual({ company_name: "Stripe" });
  });

  it("page_history's from wraps across the year", () => {
    expect(SELF_CHECKS[0]!.input(Date.parse("2026-02-10T00:00:00Z"))).toMatchObject({ from: "2025-11" });
  });

  it("each check fails on an empty answer", () => {
    const empty = { ...base, status: "ok" } as ToolResult;
    for (const c of SELF_CHECKS) expect(c.pass(empty)).not.toBeNull();
    for (const c of SELF_CHECKS) expect(c.pass(PASSING[c.tool])).toBeNull();
  });

  it("page_history fails with zero captures or status error", () => {
    const check = SELF_CHECKS[0]!;
    expect(check.pass({ ...PASSING.page_history, captures_in_range: 0 } as ToolResult)).not.toBeNull();
    expect(check.pass({ ...PASSING.page_history, status: "error" } as ToolResult)).not.toBeNull();
  });

  it("page_history fails when the index answers and the archive refuses the captures", () => {
    const check = SELF_CHECKS[0]!;
    const refused = "archive refused a request (source_rate_limited: HTTP 429); stopped there without retrying, so wait a few minutes before calling again";
    const partial = (notes: string[]) => ({ ...PASSING.page_history, status: "partial", notes }) as ToolResult;
    expect(check.pass(partial([refused, "no capture in range was checked"]))).toBe(refused);
    expect(check.pass(partial(["no capture in range was checked"]))).toBe("no capture in range was checked");
    expect(check.pass(partial(["archive refused the first capture's copy (source_rate_limited: HTTP 429), so its title is missing; wait a few minutes before calling again"]))).not.toBeNull();
    // Stopping for time or budget with captures read is the tool working.
    expect(check.pass(partial(["time limit of 22 s reached; call again with the same input to continue, since captures already read cost nothing"]))).toBeNull();
  });
});

describe("SCHEDULE", () => {
  it("matches the production cron triggers in wrangler.toml exactly", () => {
    const block = /\[env\.production\.triggers\]\s*crons\s*=\s*\[([^\]]*)\]/.exec(wranglerToml);
    expect(block, "no crons under [env.production.triggers]").not.toBeNull();
    const crons = [...block![1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    expect(crons).toEqual([...SCHEDULE.keys()]);
  });
});

describe("scheduled self-check", () => {
  const CRONS: [string, ToolName][] = [
    ["0 13 * * *", "page_history"],
    ["5 13 * * *", "job_openings"],
    ["10 13 * * *", "hacker_news_mentions"],
    ["15 13 * * *", "sec_filings"],
  ];
  const prod = (extra: Record<string, unknown> = {}) => withEnv({ DISCORD_WEBHOOK_URL: HOOK, ENVIRONMENT: "production", ...extra });

  it("the schedule is the four crons, one tool each", () => {
    expect([...SCHEDULE]).toEqual(CRONS);
  });

  it.each(CRONS)("%s runs only %s, as a self-check call", async (cron, tool) => {
    const { run, calls } = fakeRunner();
    const { fetcher, posts } = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), cron, NOW, { run, fetcher });
    expect(calls).toEqual([{ name: tool, input: SELF_CHECKS.find((c) => c.tool === tool)!.input(NOW), selfCheck: true }]);
    expect(posts).toEqual([]);
  });

  it.each(["0 6 * * *", "", "constructor", "__proto__", "0 13 * * 1"])("an unknown cron %j does nothing, even on a Monday", async (cron) => {
    const { run, calls } = fakeRunner();
    const { fetcher, posts } = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), cron, MONDAY, { run, fetcher });
    expect(calls).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("posts one message naming the failing tool and its detail", async () => {
    const { run } = fakeRunner({
      job_openings: { ...base, status: "ok" } as ToolResult,
      sec_filings: errorResult("source_unavailable", "EDGAR down", [], NOW),
    });
    const jobs = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), "5 13 * * *", NOW, { run, fetcher: jobs.fetcher });
    expect(jobs.posts).toHaveLength(1);
    expect(jobs.posts[0]!.url).toBe(HOOK);
    expect(jobs.posts[0]!.body.content).toBe("competitive-analysis self-check (production) failed:\n- job_openings: no board found");
    const sec = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), "15 13 * * *", NOW, { run, fetcher: sec.fetcher });
    expect(sec.posts.map((p) => p.body.content)).toEqual(["competitive-analysis self-check (production) failed:\n- sec_filings: error source_unavailable: EDGAR down"]);
  });

  describe("Exa key refusals", () => {
    const HEAD = /^competitive-analysis \(production\): Exa turned away the server's key, so page_history's stored-copy fallback is failing\. New since the last report:\n/;
    const page = async (fetcher: typeof fetch) => runScheduled(prod(), createExecutionContext(), "0 13 * * *", NOW, { run: fakeRunner().run, fetcher });

    it("are reported with the page_history run only, and not again once delivered", async () => {
      const stub = limitsStub(env);
      await stub.noteStoredCopyRefusal("status 403 SNAPSHOT_NOT_ON_PLAN");
      await stub.noteStoredCopyRefusal("status 403 SNAPSHOT_NOT_ON_PLAN");
      const jobs = fakeFetcher();
      await runScheduled(prod(), createExecutionContext(), "5 13 * * *", NOW, { run: fakeRunner().run, fetcher: jobs.fetcher });
      expect(jobs.posts).toEqual([]);
      const first = fakeFetcher();
      await page(first.fetcher);
      expect(first.posts).toHaveLength(1);
      expect(first.posts[0]!.body.content).toMatch(HEAD);
      expect(first.posts[0]!.body.content).toMatch(/\n- \d{4}-\d{2}-\d{2}: status 403 SNAPSHOT_NOT_ON_PLAN, 2 lookups$/);
      const next = fakeFetcher();
      await page(next.fetcher);
      expect(next.posts).toEqual([]);
      // One more refusal later the same day is reported as one new lookup, not the day's total.
      await stub.noteStoredCopyRefusal("status 403 SNAPSHOT_NOT_ON_PLAN");
      const later = fakeFetcher();
      await page(later.fetcher);
      expect(later.posts[0]!.body.content).toMatch(/SNAPSHOT_NOT_ON_PLAN, 1 lookup$/);
    });

    it.each([500, 429])("a post Discord answers with %i is sent again by the next run, then not repeated", async (status) => {
      await limitsStub(env).noteStoredCopyRefusal("status 401");
      const failed = fakeFetcher(status);
      await page(failed.fetcher);
      expect(failed.posts).toHaveLength(1);
      const retry = fakeFetcher();
      await page(retry.fetcher);
      expect(retry.posts).toHaveLength(1);
      expect(retry.posts[0]!.body.content).toMatch(/status 401, 1 lookup$/);
      const quiet = fakeFetcher();
      await page(quiet.fetcher);
      expect(quiet.posts).toEqual([]);
    });

    it("a post that throws is sent again by the next run", async () => {
      await limitsStub(env).noteStoredCopyRefusal("status 401");
      await page((async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch);
      const retry = fakeFetcher();
      await page(retry.fetcher);
      expect(retry.posts).toHaveLength(1);
    });

    it("more kinds than one message holds: whole lines only, and the rest go out next", async () => {
      const stub = limitsStub(env);
      for (let i = 0; i < 26; i++) await stub.noteStoredCopyRefusal(`status 403 ${"LONG_TAG_NAME_".repeat(2)}${String.fromCharCode(65 + i)}`);
      const first = fakeFetcher();
      await page(first.fetcher);
      const text = first.posts[0]!.body.content;
      expect(text.length).toBeLessThanOrEqual(DISCORD_MAX_CHARS);
      expect(text.split("\n").slice(1)).toHaveLength(20);
      expect(text.endsWith("1 lookup")).toBe(true);
      const second = fakeFetcher();
      await page(second.fetcher);
      expect(second.posts[0]!.body.content.split("\n").slice(1)).toHaveLength(6);
    });

    it("a Limits object that can't even be reached is said, and Monday's summary is still attempted", async () => {
      const gone = { ...prod(), LIMITS: { idFromName: () => "x", get: () => { throw new Error("no binding"); } } } as unknown as Env;
      const { fetcher, posts } = fakeFetcher();
      await runScheduled(gone, createExecutionContext(), "0 13 * * *", MONDAY, { run: fakeRunner().run, fetcher });
      expect(posts.map((p) => p.body.content)).toEqual([
        "competitive-analysis (production): the count of Exa key refusals is unavailable today",
        "competitive-analysis usage summary unavailable this week (2026-10-19 to 2026-10-25)",
      ]);
    });

    it("a report that goes out but can't be marked says it may repeat, not that the counts are unavailable", async () => {
      const row = { day: "2026-10-24", detail: "status 401", n: 1, total: 1 };
      const half = { ...prod(), LIMITS: { idFromName: () => "x", get: () => ({ pendingStoredCopyRefusals: async () => [row], ackStoredCopyRefusals: async () => { throw new Error("storage down"); } }) } } as unknown as Env;
      const { fetcher, posts } = fakeFetcher();
      await runScheduled(half, createExecutionContext(), "0 13 * * *", NOW, { run: fakeRunner().run, fetcher });
      expect(posts).toHaveLength(2);
      expect(posts[0]!.body.content).toMatch(/status 401, 1 lookup$/);
      expect(posts[1]!.body.content).toBe("competitive-analysis (production): the Exa key report above couldn't be marked as sent, so it may repeat");
    });

    it("says so when the counts can't be read", async () => {
      const broken = { ...prod(), LIMITS: { idFromName: () => "x", get: () => ({ pendingStoredCopyRefusals: async () => { throw new Error("storage down at https://example.com/x"); } }) } } as unknown as Env;
      const { fetcher, posts } = fakeFetcher();
      await runScheduled(broken, createExecutionContext(), "0 13 * * *", NOW, { run: fakeRunner().run, fetcher });
      expect(posts.map((p) => p.body.content)).toEqual(["competitive-analysis (production): the count of Exa key refusals is unavailable today"]);
    });
  });

  it("self-check calls run with selfCheck true", async () => {
    const { run, calls } = fakeRunner();
    await runSelfCheck(run, env, createExecutionContext(), NOW);
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.selfCheck === true)).toBe(true);
  });

  it("a runner that throws is a failure, not a crash", async () => {
    const run = (async () => {
      throw new Error("boom with input");
    }) as unknown as typeof runTool;
    const failures = await runSelfCheck(run, env, createExecutionContext(), NOW);
    expect(failures).toHaveLength(4);
    expect(JSON.stringify(failures)).not.toContain("boom");
  });

  it("posts the weekly summary on Mondays (UTC), with the 13:00 run only", async () => {
    const { run } = fakeRunner();
    const sat = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), "0 13 * * *", NOW, { run, fetcher: sat.fetcher });
    expect(sat.posts).toEqual([]);
    const mon = fakeFetcher();
    await runScheduled(prod(), createExecutionContext(), "0 13 * * *", MONDAY, { run, fetcher: mon.fetcher });
    expect(mon.posts.map((p) => p.body.content)).toEqual(["competitive-analysis usage, 2026-10-19 to 2026-10-25: no calls this week"]);
    for (const [cron] of CRONS.slice(1)) {
      const later = fakeFetcher();
      await runScheduled(prod(), createExecutionContext(), cron, MONDAY, { run, fetcher: later.fetcher });
      expect(later.posts, cron).toEqual([]);
    }
  });

  it("a failed Monday usage read posts a one-line notice", async () => {
    const { run } = fakeRunner();
    const LIMITS = { idFromName: () => ({}), get: () => ({ usage: () => Promise.reject(new Error("storage down")) }) } as unknown as Env["LIMITS"];
    const { fetcher, posts } = fakeFetcher();
    await runScheduled(prod({ LIMITS }), createExecutionContext(), "0 13 * * *", MONDAY, { run, fetcher });
    // The same broken Limits object also holds the Exa key refusals, and that is said too.
    expect(posts.map((p) => p.body.content)).toEqual([
      "competitive-analysis (production): the count of Exa key refusals is unavailable today",
      "competitive-analysis usage summary unavailable this week (2026-10-19 to 2026-10-25)",
    ]);
  });

  it("a missing webhook logs one warning and doesn't throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { run } = fakeRunner({ job_openings: { ...base, status: "ok" } as ToolResult });
    const { fetcher, posts } = fakeFetcher();
    await runScheduled(withEnv({ DISCORD_WEBHOOK_URL: undefined }), createExecutionContext(), "5 13 * * *", NOW, { run, fetcher });
    expect(posts).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]!.join(" "))).not.toMatch(/https?:|hightouch/i);
  });

  it("SELF_CHECK_FORCE_FAIL is honored only when ENVIRONMENT is dev, and only for the cron's tool", async () => {
    const { run, calls } = fakeRunner();
    const dev = await runSelfCheck(run, withEnv({ ENVIRONMENT: "dev", SELF_CHECK_FORCE_FAIL: "1" }), createExecutionContext(), NOW);
    expect(dev).toHaveLength(4);
    expect(dev.every((f) => f.detail === "forced")).toBe(true);
    expect(calls).toEqual([]);
    const prodRun = await runSelfCheck(run, withEnv({ ENVIRONMENT: "production", SELF_CHECK_FORCE_FAIL: "1" }), createExecutionContext(), NOW);
    expect(prodRun).toEqual([]);
    expect(calls).toHaveLength(4);
    const { fetcher, posts } = fakeFetcher();
    await runScheduled(withEnv({ ENVIRONMENT: "dev", SELF_CHECK_FORCE_FAIL: "1", DISCORD_WEBHOOK_URL: HOOK }), createExecutionContext(), "10 13 * * *", NOW, { run, fetcher });
    expect(posts.map((p) => p.body.content)).toEqual(["competitive-analysis self-check (dev) failed:\n- hacker_news_mentions: forced"]);
  });
});

describe("weeklySummary", () => {
  const rows = [
    { day: "2026-10-19", tool: "page_history", outcome: "ok", n: 6 },
    { day: "2026-10-20", tool: "page_history", outcome: "ok", n: 4 },
    { day: "2026-10-20", tool: "page_history", outcome: "partial", n: 1 },
    { day: "2026-10-21", tool: "page_history", outcome: "server_busy", n: 1 },
    { day: "2026-10-21", tool: "sec_filings", outcome: "not_found", n: 2 },
  ] as const;

  it("lists each tool's total and outcomes, and none for tools without rows", () => {
    expect(weeklySummary([...rows], "2026-10-19", "2026-10-25").split("\n")[0]).toBe(
      "competitive-analysis usage, 2026-10-19 to 2026-10-25: page_history 12 (ok 10, partial 1, server_busy 1); job_openings none; hacker_news_mentions none; sec_filings 2 (not_found 2)",
    );
  });

  it("adds a line per day with its weekday, calls per tool, and no calls for empty days", () => {
    expect(weeklySummary([...rows], "2026-10-19", "2026-10-25").split("\n").slice(1)).toEqual([
      "- Mon 2026-10-19: 6 calls (page_history 6)",
      "- Tue 2026-10-20: 5 calls (page_history 5)",
      "- Wed 2026-10-21: 3 calls (page_history 1, sec_filings 2)",
      "- Thu 2026-10-22: no calls",
      "- Fri 2026-10-23: no calls",
      "- Sat 2026-10-24: no calls",
      "- Sun 2026-10-25: no calls",
    ]);
  });

  it("says 1 call, not 1 calls", () => {
    const one = [{ day: "2026-10-19", tool: "job_openings", outcome: "ok", n: 1 }] as const;
    expect(weeklySummary([...one], "2026-10-19", "2026-10-25").split("\n")[1]).toBe("- Mon 2026-10-19: 1 call (job_openings 1)");
  });

  it("fits a Discord message uncut in a week with every tool and outcome at the daily cap every day", () => {
    const days = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"];
    const outcomes = ["ok", "partial", ...ERROR_REASONS];
    const full = days.flatMap((day) => TOOL_NAMES.flatMap((tool) => outcomes.map((outcome) => ({ day, tool, outcome, n: 1000 }))));
    expect(weeklySummary(full as UsageRow[], "2026-10-19", "2026-10-25").length).toBeLessThanOrEqual(DISCORD_MAX_CHARS);
  });

  it("reads no calls this week when empty", () => {
    expect(weeklySummary([], "2026-10-19", "2026-10-25")).toBe(
      "competitive-analysis usage, 2026-10-19 to 2026-10-25: no calls this week",
    );
  });
});

describe("postDiscord", () => {
  it("posts { content } as JSON", async () => {
    const seen: RequestInit[] = [];
    const fetcher = (async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await postDiscord(fetcher, HOOK, "hello");
    expect(seen[0]!.method).toBe("POST");
    expect(new Headers(seen[0]!.headers).get("content-type")).toBe("application/json");
    expect(new Headers(seen[0]!.headers).get("user-agent")).toBe(USER_AGENT);
    expect(JSON.parse(String(seen[0]!.body))).toEqual({ content: "hello" });
  });

  it("says whether Discord took the message, and never throws", async () => {
    const bad = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    const boom = (async () => {
      throw new Error("net");
    }) as unknown as typeof fetch;
    await expect(postDiscord(bad, HOOK, "x")).resolves.toBe(false);
    await expect(postDiscord(boom, HOOK, "x")).resolves.toBe(false);
    await expect(postDiscord(fakeFetcher().fetcher, HOOK, "x")).resolves.toBe(true);
    await expect(postDiscord(fakeFetcher().fetcher, undefined, "x")).resolves.toBe(false);
  });

  it("Discord messages are capped at 1,900 characters", async () => {
    const { fetcher, posts } = fakeFetcher();
    await postDiscord(fetcher, HOOK, "x".repeat(5000));
    expect(posts[0]!.body.content.length).toBeLessThanOrEqual(1900);
  });
});

describe("scheduled handler", () => {
  it("is exported, runs the cron's check, and does not throw without a webhook", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const worker = (await import("../src/index")).default;
    expect(typeof worker.scheduled).toBe("function");
    // The forced failure keeps the real check off the network, and it is honored only in dev.
    expect(env.ENVIRONMENT).toBe("dev");
    const ctx = createExecutionContext();
    await worker.scheduled!({ scheduledTime: NOW, cron: "0 13 * * *", noRetry() {} } as ScheduledController, withEnv({ SELF_CHECK_FORCE_FAIL: "1", DISCORD_WEBHOOK_URL: undefined }), ctx);
    await waitOnExecutionContext(ctx);
    // The forced page_history failure tried to post, and with no webhook it warned instead.
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
