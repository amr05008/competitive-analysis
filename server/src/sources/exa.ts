import { STORED_COPY_MAX_CHARS, STORED_COPY_MIN_CHARS, STORED_COPY_TIMEOUT_MS, USER_AGENT } from "../config";
import { REFUSED_STATUS, type Fetcher } from "../shared/http";

/**
 * A page's title and headings as Exa had them stored on or before a date. Exa returns extracted text,
 * not HTML, and no date for the copy itself, so this is never a capture: it has no timestamp and no link.
 * Prices aren't read from it, because Exa's extraction keeps them in one version of a page and drops
 * them in the next.
 */
export type StoredCopy = { title: string; headline: string; subheadings: string[] };

/** `copy` is null when Exa has no copy of the page by that date, or one with no title or heading to compare. */
export type StoredCopyOutcome = { ok: true; copy: StoredCopy | null } | { ok: false; detail: string };

/**
 * Reads one page as of one UTC date (YYYY-MM-DD). Never throws. With `signal`, nothing is sent once it
 * has aborted, and a request in flight is cut.
 */
export type StoredCopySource = { read: (url: string, asOf: string, signal?: AbortSignal) => Promise<StoredCopyOutcome> };

const ENDPOINT = "https://api.exa.ai/contents";
const MAX_FIELD_CHARS = 200;
const MAX_SUBHEADINGS = 3;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
/** Exa's error tags are constants of its own, such as SNAPSHOT_NOT_ON_PLAN. Anything else isn't repeated. */
const TAG = /^[A-Z][A-Z_]{1,40}$/;

/** Statuses that mean the server's own key was turned away: not signed in, not paid up, or not allowed. */
const KEY_REFUSED: readonly number[] = [401, 402, 403];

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
  // The main heading is the first of the highest level present: a banner's h2 above the h1 isn't it.
  const level = Math.min(...headings.map((h) => h.level));
  const top = headings.find((h) => h.level === level);
  const subheadings = [...new Set(headings.filter((h) => h !== top).map((h) => h.text))].slice(0, MAX_SUBHEADINGS);
  const copy = { title: typeof title === "string" ? squash(title) : "", headline: top?.text ?? "", subheadings };
  // Text with neither a title nor a heading gives nothing to compare.
  return copy.title || copy.headline ? copy : null;
}

const words = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Whether two stored copies differ in title or main heading, or null when they share neither field, so
 * nothing can be said. Only a field both copies have is compared: a title or heading missing from one is
 * an extraction gap, not a change. Case, spacing and punctuation don't count. Subheadings are shown but
 * never decide it: on live pages they reshuffle between copies of the same page (carousels, logo rows).
 */
export function storedCopyChanged(a: StoredCopy, b: StoredCopy): boolean | null {
  const titles = a.title !== "" && b.title !== "";
  const headlines = a.headline !== "" && b.headline !== "";
  if (!titles && !headlines) return null;
  return (titles && words(a.title) !== words(b.title)) || (headlines && words(a.headline) !== words(b.headline));
}

type ExaBody = {
  tag?: unknown;
  results?: ({ url?: unknown; title?: unknown; text?: unknown } | null)[];
  statuses?: ({ status?: unknown; error?: { tag?: unknown } } | null)[];
};

/** The answer for one page in a 200 response, or null when the response isn't one this code knows. */
function answerOf(body: unknown): StoredCopyOutcome | null {
  if (typeof body !== "object" || body === null) return null;
  const { statuses, results } = body as ExaBody;
  if (!Array.isArray(statuses) || statuses.length !== 1) return null;
  const status = statuses[0];
  if (status?.status === "error") {
    const tag = status.error?.tag;
    if (tag === "CONTENT_NOT_CACHED") return { ok: true, copy: null };
    return { ok: false, detail: typeof tag === "string" && TAG.test(tag) ? tag : "the page could not be read" };
  }
  if (status?.status !== "success" || !Array.isArray(results) || results.length !== 1) return null;
  const result = results[0];
  if (typeof result !== "object" || result === null || typeof result.text !== "string") return null;
  return { ok: true, copy: copyFromText(result.title, result.text) };
}

/**
 * Exa's /contents with `snapshotAsOf`, on the server's own key. `admit` is asked before each request and
 * answers false once the day's cap is spent. `reserve`, when given, claims this call's room for the
 * request before anything is awaited and answers false when there is none, so reads started together
 * can't each count the same room and a request that can't be sent doesn't spend the day's allowance.
 * A failure's detail holds the status and Exa's own tag and nothing else: Exa's messages can repeat the
 * address that was asked about. Only a response this code recognizes is an answer; anything else, a
 * redirect included, is a failure, so an outage is never taken for a page with no stored copy.
 * `onKeyRefused` hears each answer that turned the key away, with the same detail and no address.
 */
export function exaStoredCopy(fetcher: Fetcher, apiKey: string, admit: () => Promise<boolean>,
  reserve?: () => boolean,
  onKeyRefused?: (detail: string) => void,
): StoredCopySource {
  return {
    async read(url, asOf, signal) {
      const late: StoredCopyOutcome = { ok: false, detail: "this call ran out of time" };
      if (signal?.aborted) return late;
      if (reserve && !reserve()) return { ok: false, detail: "this server's per-request limit was reached" };
      let allowed: boolean;
      try {
        allowed = await admit();
      } catch {
        return { ok: false, detail: "this server's limits are unavailable" };
      }
      if (!allowed) return { ok: false, detail: "its daily limit is reached; try again after 00:00 UTC" };
      // Admission can take a while; nothing is sent after the call's own deadline.
      if (signal?.aborted) return late;
      const timeout = AbortSignal.timeout(STORED_COPY_TIMEOUT_MS);
      try {
        const res = await fetcher(ENDPOINT, {
          method: "POST",
          headers: { "x-api-key": apiKey, "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ urls: [url], text: { maxCharacters: STORED_COPY_MAX_CHARS }, snapshotAsOf: asOf }),
          // A redirect would carry the key to wherever it points.
          redirect: "manual",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.status === REFUSED_STATUS) return { ok: false, detail: "this server's per-request limit was reached" };
        let body: unknown;
        let parsed = true;
        try {
          body = await res.json();
        } catch {
          parsed = false;
        }
        // The status is known from the headers, so a refusal is reported even when the call's deadline
        // cut the body short. The caller still hears that the call ran out of time.
        const cut = !parsed && signal?.aborted === true;
        if (cut && KEY_REFUSED.includes(res.status)) onKeyRefused?.(`status ${res.status}`);
        if (cut) return late;
        if (res.status !== 200) {
          // The status alone decides what this is; the body only adds Exa's tag when it has one.
          const tag = parsed ? (body as ExaBody | null)?.tag : undefined;
          const detail = `status ${res.status}${typeof tag === "string" && TAG.test(tag) ? ` ${tag}` : ""}`;
          // The key, its plan or its balance: every lookup will fail until someone acts, so it is reported.
          if (KEY_REFUSED.includes(res.status)) onKeyRefused?.(detail);
          return { ok: false, detail };
        }
        if (!parsed) return { ok: false, detail: "an unreadable answer" };
        return answerOf(body) ?? { ok: false, detail: "an answer in a shape this server doesn't know" };
      } catch {
        if (signal?.aborted) return late;
        return { ok: false, detail: timeout.aborted ? "timed out" : "connection failed" };
      }
    },
  };
}
