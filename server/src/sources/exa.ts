import { STORED_COPY_MAX_CHARS, STORED_COPY_MIN_CHARS, STORED_COPY_TIMEOUT_MS, USER_AGENT } from "../config";
import { REFUSED_STATUS, type Fetcher } from "../shared/http";

/**
 * A page's title and headings as Exa had them stored on or before a date. Exa returns extracted text,
 * not HTML, and no date for the copy itself, so this is never a capture: it has no timestamp and no link.
 * Prices aren't read from it, because Exa's extraction keeps them in one version of a page and drops
 * them in the next.
 */
export type StoredCopy = { title: string; headline: string; subheadings: string[] };

/** `copy` is null when Exa has no copy of the page by that date, or one with too little text to compare. */
export type StoredCopyOutcome = { ok: true; copy: StoredCopy | null } | { ok: false; detail: string };

/** Reads one page as of one UTC date (YYYY-MM-DD). Never throws. */
export type StoredCopySource = { read: (url: string, asOf: string) => Promise<StoredCopyOutcome> };

const ENDPOINT = "https://api.exa.ai/contents";
const MAX_FIELD_CHARS = 200;
const MAX_SUBHEADINGS = 3;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
/** Exa's error tags are constants of its own, such as SNAPSHOT_NOT_ON_PLAN. Anything else isn't repeated. */
const TAG = /^[A-Z][A-Z_]{1,40}$/;

const squash = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, MAX_FIELD_CHARS);

/** The title and headings in Exa's Markdown text, or null when there's too little text to be a page's copy. */
export function copyFromText(title: unknown, text: unknown): StoredCopy | null {
  if (typeof text !== "string" || text.trim().length < STORED_COPY_MIN_CHARS) return null;
  const headings: { level: number; text: string }[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    const m = HEADING.exec(line);
    if (m && squash(m[2])) headings.push({ level: m[1].length, text: squash(m[2]) });
  }
  const top = headings.find((h) => h.level <= 2) ?? headings[0];
  const subheadings = [...new Set(headings.filter((h) => h !== top).map((h) => h.text))].slice(0, MAX_SUBHEADINGS);
  return { title: typeof title === "string" ? squash(title) : "", headline: top?.text ?? "", subheadings };
}

const words = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Whether two stored copies differ in title or main heading. Case, spacing and punctuation don't
 * count, and a copy with no heading is compared by title alone. Subheadings are shown but never
 * decide it: on live pages they reshuffle between copies of the same page (carousels, logo rows).
 */
export function storedCopyChanged(a: StoredCopy, b: StoredCopy): boolean {
  if (words(a.title) !== words(b.title)) return true;
  return a.headline !== "" && b.headline !== "" && words(a.headline) !== words(b.headline);
}

type ExaBody = {
  tag?: unknown;
  results?: { url?: unknown; title?: unknown; text?: unknown }[];
  statuses?: { status?: unknown; error?: { tag?: unknown } }[];
};

/**
 * Exa's /contents with `snapshotAsOf`, on the server's own key. `admit` is asked before each request and
 * answers false once the day's cap is spent. A failure's detail holds the HTTP status and Exa's own tag
 * and nothing else: Exa's messages can repeat the address that was asked about.
 */
export function exaStoredCopy(fetcher: Fetcher, apiKey: string, admit: () => Promise<boolean>): StoredCopySource {
  return {
    async read(url, asOf) {
      let allowed: boolean;
      try {
        allowed = await admit();
      } catch {
        allowed = false;
      }
      if (!allowed) return { ok: false, detail: "its daily limit is reached; try again after 00:00 UTC" };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), STORED_COPY_TIMEOUT_MS);
      try {
        const res = await fetcher(ENDPOINT, {
          method: "POST",
          headers: { "x-api-key": apiKey, "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ urls: [url], text: { maxCharacters: STORED_COPY_MAX_CHARS }, snapshotAsOf: asOf }),
          signal: controller.signal,
        });
        let body: ExaBody = {};
        try {
          body = (await res.json()) as ExaBody;
        } catch {
          // an unreadable body leaves only the status to report
        }
        if (res.status === REFUSED_STATUS) return { ok: false, detail: "this server's per-request limit was reached" };
        if (res.status !== 200) {
          const tag = typeof body.tag === "string" && TAG.test(body.tag) ? ` ${body.tag}` : "";
          return { ok: false, detail: `HTTP ${res.status}${tag}` };
        }
        const status = body.statuses?.[0];
        if (status?.status === "error") {
          const tag = status.error?.tag;
          if (tag === "CONTENT_NOT_CACHED") return { ok: true, copy: null };
          return { ok: false, detail: typeof tag === "string" && TAG.test(tag) ? tag : "the page could not be read" };
        }
        const result = body.results?.[0];
        return { ok: true, copy: result ? copyFromText(result.title, result.text) : null };
      } catch {
        return { ok: false, detail: controller.signal.aborted ? "timed out" : "connection failed" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
