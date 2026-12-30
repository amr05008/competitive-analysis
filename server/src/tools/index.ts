import type { ToolInputs, ToolName, ToolResults } from "../contract/tools";
import { callCache } from "../shared/cache";
import type { ArchiveFetch, Fetcher } from "../shared/http";
import { countedFetch, Subrequests } from "../shared/subrequests";
import type { StoredCopySource } from "../sources/exa";
import { hackerNewsMentions } from "./hn-mentions";
import { jobOpenings } from "./job-openings";
import { pageHistory } from "./page-history";
import { secFilings } from "./sec-filings";

/**
 * What a tool may reach: every outbound request goes through these. `subrequests` counts this call's
 * fetches and cache calls, so a tool can stop before the platform's per-request limit.
 */
export type ToolDeps = {
  fetch: Fetcher;
  archive: ArchiveFetch;
  cache: Cache;
  now: () => number;
  subrequests: Subrequests;
  /** Exa's stored copies, for page_history when the Wayback Machine gave nothing to read. Absent, that fallback is off. */
  storedCopy?: StoredCopySource;
  /** True where this server doesn't ask the Wayback Machine at all (ARCHIVE = "off"). */
  archiveOff?: boolean;
};

/**
 * What makeDeps hands callDeps. `storedCopy` is built here from the call's bare fetch and a `reserve`
 * that counts each of its requests against the call's subrequests before it is sent.
 */
export type RawDeps = Omit<ToolDeps, "subrequests" | "storedCopy"> & { storedCopy?: (fetch: Fetcher, reserve: () => boolean) => StoredCopySource };

/**
 * One tool call's deps: `fetch` and `cache` counted against `limit` subrequests, and every cache key
 * kept under `environment`. Every call's deps are built here, by makeDeps.
 */
export function callDeps(raw: RawDeps, limit: number, environment: string): ToolDeps {
  const subrequests = new Subrequests(limit);
  const fetch = countedFetch(raw.fetch, subrequests);
  return {
    ...raw,
    fetch,
    // Counted here, at once, with room left for the cache write that follows: a request that is sent
    // is also cached. The fetch itself is the bare one, so it isn't counted twice.
    storedCopy: raw.storedCopy?.(raw.fetch, () => subrequests.left >= 2 && subrequests.take()),
    cache: callCache(raw.cache, environment, subrequests),
    subrequests,
  };
}

export type Implementation<K extends ToolName> = (input: ToolInputs[K], deps: ToolDeps) => Promise<ToolResults[K]>;

export const IMPLEMENTATIONS: { [K in ToolName]: Implementation<K> } = {
  page_history: pageHistory,
  job_openings: jobOpenings,
  hacker_news_mentions: hackerNewsMentions,
  sec_filings: secFilings,
};
