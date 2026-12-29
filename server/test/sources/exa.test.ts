import { describe, expect, it } from "vitest";
import { REFUSED_STATUS, type Fetcher } from "../../src/shared/http";
import { copyFromText, exaStoredCopy, storedCopyChanged } from "../../src/sources/exa";
import { callDeps } from "../../src/tools";

const BODY = `Intro line that is long enough to count as a page of copy, repeated. `.repeat(4);
const PAGE = `# Plans for teams\n\n${BODY}\n\n## Simple pricing\n\n### Free\n\n### Free\n\n### Pro\n\n### Enterprise\n`;

type Sent = { url: string; headers: Record<string, string>; body: { urls: string[]; snapshotAsOf: string; text: unknown } };

function fakeExa(answer: (sent: Sent) => Response | Promise<Response>): { fetcher: Fetcher; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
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

  it("takes the first heading of any level when there's no main one", () => {
    expect(copyFromText("T", `${BODY}\n#### Small print\n### Later`)?.headline).toBe("Small print");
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

  it("a copy with no heading is compared by title alone", () => {
    const a = copyFromText("Pricing", PAGE)!;
    expect(storedCopyChanged(a, { ...a, headline: "" })).toBe(false);
    expect(storedCopyChanged({ ...a, headline: "" }, { ...a, title: "Plans", headline: "" })).toBe(true);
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
    expect(r).toEqual({ ok: false, detail: "HTTP 403 SNAPSHOT_NOT_ON_PLAN" });
  });

  it("a tag that isn't one of Exa's constants is dropped", async () => {
    const { fetcher } = fakeExa(() => Response.json({ tag: "see https://example.com/x" }, { status: 500 }));
    expect(await exaStoredCopy(fetcher, "KEY", yes).read("https://example.com/x", "2026-09-01")).toEqual({ ok: false, detail: "HTTP 500" });
  });

  it("makes no request once the day's cap is spent, or when the cap can't be read", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const capped = await exaStoredCopy(fetcher, "KEY", async () => false).read("https://example.com/", "2026-09-01");
    expect(capped.ok).toBe(false);
    const broken = await exaStoredCopy(fetcher, "KEY", async () => {
      throw new Error("limits unreachable");
    }).read("https://example.com/", "2026-09-01");
    expect(broken.ok).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("a thrown fetch, an unreadable body and this server's own limit are failures, never throws", async () => {
    const thrown = fakeExa(() => {
      throw new Error("boom https://example.com/");
    });
    expect(await exaStoredCopy(thrown.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).toEqual({ ok: false, detail: "connection failed" });
    const garbled = fakeExa(() => new Response("<html>", { status: 502 }));
    expect(await exaStoredCopy(garbled.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01")).toEqual({ ok: false, detail: "HTTP 502" });
    const limited = fakeExa(() => new Response(null, { status: REFUSED_STATUS }));
    const r = await exaStoredCopy(limited.fetcher, "KEY", yes).read("https://example.com/", "2026-09-01");
    expect(r).toEqual({ ok: false, detail: "this server's per-request limit was reached" });
  });
});

describe("callDeps", () => {
  it("counts each Exa request against the call's subrequests, and stops at the limit", async () => {
    const { fetcher, sent } = fakeExa(() => success("Pricing", PAGE));
    const deps = callDeps(
      {
        fetch: fetcher,
        archive: async (url) => ({ ok: false, reason: "not_found", url, detail: "unused" }),
        cache: await caches.open(`exa-${crypto.randomUUID()}`),
        now: () => 0,
        storedCopy: (counted) => exaStoredCopy(counted, "KEY", yes),
      },
      1,
      "test",
    );
    expect((await deps.storedCopy!.read("https://example.com/", "2026-09-01")).ok).toBe(true);
    expect(deps.subrequests.used).toBe(1);
    expect(await deps.storedCopy!.read("https://example.com/", "2026-07-01")).toEqual({ ok: false, detail: "this server's per-request limit was reached" });
    expect(sent).toHaveLength(1);
  });
});
