import { describe, expect, it } from "vitest";
import { REFUSED_STATUS, type Fetcher } from "../../src/shared/http";
import { copyFromText, exaStoredCopy, storedCopyChanged } from "../../src/sources/exa";
import { callDeps } from "../../src/tools";

const BODY = `Intro line that is long enough to count as a page of copy, repeated. `.repeat(4);
const PAGE = `# Plans for teams\n\n${BODY}\n\n## Simple pricing\n\n### Free\n\n### Free\n\n### Pro\n\n### Enterprise\n`;

type Sent = { url: string; redirect?: string; headers: Record<string, string>; body: { urls: string[]; snapshotAsOf: string; text: unknown } };

function fakeExa(answer: (sent: Sent) => Response | Promise<Response>): { fetcher: Fetcher; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      redirect: init?.redirect,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
    };
    sent.push(call);
    return answer(call);
  }) as Fetcher;
  return { fetcher, sent };
}

const success = (title: string, text: string) =>
  Response.json({ results: [{ url: "https://example.com/", title, text }], statuses: [{ id: "https://example.com/", status: "success" }] });
const yes = async () => true;

describe("copyFromText", () => {
  it("reads the title, the first main heading and the next three distinct headings", () => {
    expect(copyFromText("Pricing | Example", PAGE)).toEqual({
      title: "Pricing | Example",
      headline: "Plans for teams",
      subheadings: ["Simple pricing", "Free", "Pro"],
    });
  });

  it("the main heading is the first of the highest level, wherever it sits", () => {
    const banner = (sale: string, h1: string) => copyFromText("Pricing", `## ${sale}\n\n# ${h1}\n\n${BODY}`)!;
    expect(banner("Fall sale", "Plans for teams")).toMatchObject({ headline: "Plans for teams", subheadings: ["Fall sale"] });
    expect(storedCopyChanged(banner("Fall sale", "Plans for teams"), banner("Winter sale", "Plans for teams"))).toBe(false);
    expect(storedCopyChanged(banner("Fall sale", "Plans for teams"), banner("Fall sale", "Plans for agents"))).toBe(true);
    expect(copyFromText("T", `${BODY}\n#### Small print\n### Later`)?.headline).toBe("Later");
  });

  it("is null for text with no title and no heading: nothing to compare", () => {
    expect(copyFromText(null, BODY)).toBeNull();
    expect(copyFromText("", BODY)).toBeNull();
    expect(copyFromText("Only a title", BODY)).toEqual({ title: "Only a title", headline: "", subheadings: [] });
  });

  it("ignores headings inside code fences", () => {
    expect(copyFromText("T", `${BODY}\n\`\`\`yaml\n# a comment\n\`\`\`\n## Real`)).toMatchObject({ headline: "Real", subheadings: [] });
  });

  it("is null for too little text, such as a page Exa couldn't read", () => {
    expect(copyFromText("Common Room", "Pipeline has a new equation.")).toBeNull();
    expect(copyFromText("T", undefined)).toBeNull();
  });

  it("clips long fields and a missing title is empty", () => {
    const c = copyFromText(null, `# ${"x".repeat(500)}\n${BODY}`)!;
    expect(c.title).toBe("");
    expect(c.headline).toHaveLength(200);
  });

  it("a change is a different title or main heading; case, punctuation and subheadings don't count", () => {
    const a = copyFromText("ZeroClick - The Ad Platform for AI", PAGE)!;
    expect(storedCopyChanged(a, copyFromText("ZeroClick — The ad platform for AI", PAGE.replace("# Plans for teams", "#   Plans  for teams"))!)).toBe(false);
    expect(storedCopyChanged(a, { ...a, subheadings: ["Something", "else"] })).toBe(false);
    expect(storedCopyChanged(a, { ...a, headline: "Plans for agents" })).toBe(true);
    expect(storedCopyChanged(a, { ...a, title: "ZeroClick - Sell to AI Agents" })).toBe(true);
  });

  it("only a field both copies have is compared, and with none in common nothing is said", () => {
    const a = copyFromText("Pricing", PAGE)!;
    expect(storedCopyChanged(a, { ...a, headline: "" })).toBe(false);
    expect(storedCopyChanged(a, { ...a, title: "" })).toBe(false);
    expect(storedCopyChanged({ ...a, headline: "" }, { ...a, title: "Plans", headline: "" })).toBe(true);
    expect(storedCopyChanged({ ...a, title: "" }, { ...a, headline: "" })).toBeNull();
  });
});

describe("exaStoredCopy", () => {
  it("asks /contents for one page as of the date, with the key in a header", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const r = await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01");
    expect(r).toEqual({ ok: true, copy: { title: "Pricing", headline: "Plans for teams", subheadings: ["Simple pricing", "Free", "Pro"] } });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.exa.ai/contents");
    expect(sent[0].headers["x-api-key"]).toBe("KEY");
    expect(sent[0].body).toEqual({ urls: ["https://example.com/"], text: { maxCharacters: 20000 }, snapshotAsOf: "2026-09-01" });
    expect(sent[0].url).not.toContain("KEY");
  });

  it("no stored copy by that date is an answer, not a failure", async () => {
    const { fetcher } = fakeExa(() =>
      Response.json({ results: [], statuses: [{ id: "x", status: "error", error: { httpStatusCode: 404, tag: "CONTENT_NOT_CACHED" } }] }),
    );
    expect(await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).toEqual({ ok: true, copy: null });
  });

  it("a refusal reports the status and Exa's tag, never its message", async () => {
    const { fetcher } = fakeExa(() =>
      Response.json({ error: "no snapshot for https://example.com/secret-path", tag: "SNAPSHOT_NOT_ON_PLAN" }, { status: 403 }),
    );
    const r = await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/secret-path", "2026-09-01");
    expect(r).toEqual({ ok: false, detail: "status 403 SNAPSHOT_NOT_ON_PLAN" });
  });

  it.each([401, 402, 403])("reports a %i as the key being turned away, with the detail and no address", async (status) => {
    const heard: string[] = [];
    const { fetcher } = fakeExa(() => Response.json({ error: "for https://example.com/secret-path", tag: "SNAPSHOT_NOT_ON_PLAN" }, { status }));
    await exaStoredCopy(fetcher, "KEY", yes, undefined, (d) => heard.push(d)).read("https://example.com/secret-path", "2026-09-01");
    expect(heard).toEqual([`status ${status} SNAPSHOT_NOT_ON_PLAN`]);
  });

  it("reports a refusal whose body the call's deadline cut short, and still says the call ran out of time", async () => {
    const heard: string[] = [];
    const controller = new AbortController();
    const stalled = (status: number) =>
      (async () => {
        controller.abort();
        return new Response(new ReadableStream({ start: (c) => c.error(new Error("aborted")) }), { status });
      }) as unknown as Fetcher;
    const r = await exaStoredCopy(stalled(403), "KEY", yes, undefined, (d) => heard.push(d)).read("https://example.com/", "2026-09-01", controller.signal);
    expect(r).toEqual({ ok: false, detail: "this call ran out of time" });
    expect(heard).toEqual(["status 403"]);
    await exaStoredCopy(stalled(502), "KEY", yes, undefined, (d) => heard.push(d)).read("https://example.com/", "2026-09-01", controller.signal);
    expect(heard).toEqual(["status 403"]);
  });

  it("doesn't report an outage, a rate limit, a missing page or a good answer as the key's fault", async () => {
    const heard: string[] = [];
    const answers = [
      () => new Response("down", { status: 502 }),
      () => Response.json({ tag: "RATE_LIMITED" }, { status: 429 }),
      () => Response.json({ results: [], statuses: [{ status: "error", error: { tag: "CONTENT_NOT_CACHED" } }] }),
      () => success("Pricing", PAGE),
    ];
    for (const answer of answers) {
      await exaStoredCopy(fakeExa(answer).fetcher, "KEY", yes, undefined, (d) => heard.push(d)).read("https://example.com/", "2026-09-01");
    }
    expect(heard).toEqual([]);
  });

  it("a tag that isn't one of Exa's constants is dropped", async () => {
    const { fetcher } = fakeExa(() => Response.json({ tag: "see https://example.com/x" }, { status: 500 }));
    expect(await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/x", "2026-09-01")).toEqual({ ok: false, detail: "status 500" });
  });

  it("makes no request once the day's cap is spent, and says so apart from limits it can't reach", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const capped = await exaStoredCopy(fetcher, "KEY", async () => false).read("https://example.com/", "2026-09-01");
    expect(capped).toEqual({ ok: false, detail: "its daily limit is reached; try again after 00:00 UTC" });
    const broken = await exaStoredCopy(fetcher, "KEY", async () => {
      throw new Error("limits unreachable");
    }).read("https://example.com/", "2026-09-01");
    expect(broken).toEqual({ ok: false, detail: "this server's limits are unavailable" });
    expect(sent).toHaveLength(0);
  });

  it("with no room for the request, the day's allowance isn't spent", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    let admitted = 0;
    const source = exaStoredCopy(fetcher, "KEY", async () => (admitted++, true), () => false);
    expect((await source.read("https://example.com/", "2026-09-01")).ok).toBe(false);
    expect([admitted, sent.length]).toEqual([0, 0]);
  });

  it.each([
    ["truncated JSON", () => new Response('{"results": [{"url"', { status: 200 })],
    ["an empty object", () => Response.json({})],
    ["a success with no result", () => Response.json({ results: [], statuses: [{ status: "success" }] })],
    ["a result with no text", () => Response.json({ results: [{ title: "T" }], statuses: [{ status: "success" }] })],
    ["a status it doesn't know", () => Response.json({ results: [], statuses: [{ status: "pending" }] })],
  ])("a 200 with %s is a failure, never a page with no stored copy", async (_name, answer) => {
    const { fetcher } = fakeExa(answer);
    const r = await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01");
    expect(r.ok).toBe(false);
  });

  it("a body that fails after the headers is a failure", async () => {
    const { fetcher } = fakeExa(
      () => new Response(new ReadableStream({ start: (c) => c.error(new Error("reset")) }), { status: 200 }),
    );
    expect((await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).ok).toBe(false);
  });

  it("doesn't follow a redirect, which would carry the key along", async () => {
    const { fetcher, sent } = fakeExa(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }));
    const r = await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01");
    expect(r).toEqual({ ok: false, detail: "status 307" });
    expect(sent[0].redirect).toBe("manual");
  });

  it("sends nothing once the call's deadline has passed, even when it passes during admission", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const done = AbortSignal.abort();
    let admitted = 0;
    const early = await exaStoredCopy(fetcher, "KEY", async () => (admitted++, true)).read("https://example.com/", "2026-09-01", done);
    expect(early).toEqual({ ok: false, detail: "this call ran out of time" });
    expect(admitted).toBe(0);

    const controller = new AbortController();
    const slowAdmit = async () => {
      controller.abort();
      return true;
    };
    const during = await exaStoredCopy(fetcher, "KEY", slowAdmit).read("https://example.com/", "2026-09-01", controller.signal);
    expect(during).toEqual({ ok: false, detail: "this call ran out of time" });
    expect(sent).toHaveLength(0);
  });

  it("cuts a request in flight at the call's deadline", async () => {
    const controller = new AbortController();
    const fetcher = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        controller.abort();
      })) as Fetcher;
    const r = await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/", "2026-09-01", controller.signal);
    expect(r).toEqual({ ok: false, detail: "this call ran out of time" });
  });

  it("a thrown fetch, an unreadable body and this server's own limit are failures, never throws", async () => {
    const thrown = fakeExa(() => {
      throw new Error("boom https://example.com/");
    });
    expect(await exaStoredCopy(thrown.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).toEqual({ ok: false, detail: "connection failed" });
    const garbled = fakeExa(() => new Response("<html>", { status: 502 }));
    expect(await exaStoredCopy(garbled.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).toEqual({ ok: false, detail: "status 502" });
    const limited = fakeExa(() => new Response(null, { status: REFUSED_STATUS }));
    const r = await exaStoredCopy(limited.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01");
    expect(r).toEqual({ ok: false, detail: "this server's per-request limit was reached" });
  });
});

describe("callDeps", () => {
  const depsWith = async (fetcher: Fetcher, limit: number, admit: () => Promise<boolean>) =>
    callDeps(
      {
        fetch: fetcher,
        archive: async (url) => ({ ok: false, reason: "not_found", url, detail: "unused" }),
        cache: await caches.open(`exa-${crypto.randomUUID()}`),
        now: () => 0,
        storedCopy: (bare, reserve) => exaStoredCopy(bare, "KEY", admit, reserve),
      },
      limit,
      "test",
    );

  it("counts each Exa request once against the call's subrequests", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const deps = await depsWith(fetcher, 10, yes);
    expect((await deps.storedCopy!.read("https://example.com/", "2026-09-01")).ok).toBe(true);
    expect([deps.subrequests.used, sent.length]).toEqual([1, 1]);
  });

  it("reads started together can't claim the same room: every admission is a request sent", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    let admitted = 0;
    const slow = async () => {
      admitted++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return true;
    };
    // Room for two requests, each with its cache write: the third and fourth find none.
    const deps = await depsWith(fetcher, 3, slow);
    const dates = ["2026-05-01", "2026-07-01", "2026-09-01", "2026-12-29"];
    const answers = await Promise.all(dates.map((d) => deps.storedCopy!.read("https://example.com/", d)));
    expect(answers.map((a) => a.ok)).toEqual([true, true, false, false]);
    expect([admitted, sent.length]).toEqual([2, 2]);
    expect(answers[3]).toEqual({ ok: false, detail: "this server's per-request limit was reached" });
  });
});
