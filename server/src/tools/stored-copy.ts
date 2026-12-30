import { STORED_COPY_MONTHS_BACK, TTL_STORED_COPY, TTL_STORED_COPY_TODAY } from "../config";
import { utcDay } from "../contract/envelope";
import type { PageHistoryResult } from "../contract/tools";
import { cached } from "../shared/cache";
import { storedCopyChanged, type StoredCopy, type StoredCopySource } from "../sources/exa";

export type StoredCopyWindow = NonNullable<PageHistoryResult["stored_copy_windows"]>[number];

/** How the note starts when stored copies stand in for captures. The skill and the tests look for it. */
export const STORED_COPY_USED = "the Wayback Machine gave no readable capture in this range, so stored_copy_windows";

/** How it starts where this server doesn't ask the archive at all. The self-check looks for it. */
export const ARCHIVE_OFF = "this server doesn't read the Wayback Machine, so stored_copy_windows";

/** Bumped whenever what is cached, or how a copy is read, changes: an old entry can last 30 days. */
const CACHE_PREFIX = "exa:v2:";

/** What a date cut at the call's hard deadline is counted as. */
export const STORED_COPY_CUT = "cut at the call's time limit";

const monthIndexOf = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
const firstOfMonth = (index: number): string =>
  `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}-01`;

/**
 * The dates asked about, oldest first: the first day of each month in STORED_COPY_MONTHS_BACK, then
 * today, keeping only those in the months `from`…`to` (YYYY-MM). First-of-month dates repeat across
 * calls, so their answers are cached once for everyone.
 */
export function storedCopyDates(now: number, from: string, to: string): string[] {
  const today = utcDay(now);
  const month = monthIndexOf(today);
  const dates = [...[...STORED_COPY_MONTHS_BACK].sort((a, b) => b - a).map((back) => firstOfMonth(month - back)), today];
  const lo = monthIndexOf(`${from}-01`);
  const hi = monthIndexOf(`${to}-01`);
  return [...new Set(dates)].filter((d) => monthIndexOf(d) >= lo && monthIndexOf(d) <= hi);
}

/**
 * The page's stored copies at the dates in range, compared between neighbours. Null when fewer than two
 * dates fall in the range, so nothing was asked. Each date is one request unless cached; a failed one is
 * noted and never retried, and only an answer (a copy, or none stored) is cached. `signal` is the call's
 * deadline: once it aborts, nothing more is sent. With `bound`, each date (its cache read, admission and
 * request) is cut at the deadline on its own and counted as failed, so the dates that answered still compare.
 */
export async function storedCopyWindows(
  source: StoredCopySource,
  cache: Cache,
  url: string,
  range: { from: string; to: string },
  now: number,
  signal?: AbortSignal,
  lead: string = STORED_COPY_USED,
  bound?: <T>(work: () => Promise<T>, cut: () => T) => Promise<T>,
): Promise<{ windows: StoredCopyWindow[]; notes: string[]; failed: number; asked: number } | null> {
  const dates = storedCopyDates(now, range.from, range.to);
  if (dates.length < 2) return null;
  const today = utcDay(now);
  const failures: string[] = [];
  const answers = await Promise.all(
    dates.map((asOf) => {
      let cut = false;
      // What the source answered, kept before the cache write so a slow write can't lose it.
      let got: { copy: StoredCopy | null } | undefined;
      const read = async () => {
        const { value } = await cached<{ copy: StoredCopy | null }>(
          cache,
          `${CACHE_PREFIX}${asOf}:${url}`,
          asOf === today ? TTL_STORED_COPY_TODAY : TTL_STORED_COPY,
          async () => {
            const r = await source.read(url, asOf, signal);
            if (!r.ok) {
              // A date already cut is counted once, as cut.
              if (!cut) failures.push(r.detail);
              return null;
            }
            got = { copy: r.copy };
            return got;
          },
        );
        return { asOf, copy: value?.copy ?? null };
      };
      if (!bound) return read();
      return bound(read, () => {
        if (got) return { asOf, copy: got.copy };
        cut = true;
        failures.push(STORED_COPY_CUT);
        return { asOf, copy: null };
      });
    }),
  );

  const notes: string[] = [];
  if (failures.length) {
    const details = [...new Set(failures)].join("; ");
    notes.push(`the stored-copy lookup (Exa) failed for ${failures.length} of ${dates.length} dates (${details}) and wasn't retried`);
  }
  const readable = answers.filter((a): a is { asOf: string; copy: StoredCopy } => a.copy !== null);
  if (readable.length < 2) {
    if (failures.length < dates.length) {
      notes.push(`Exa had a readable stored copy of this page at ${readable.length} of the ${dates.length} dates asked about, too few to compare`);
    }
    return { windows: [], notes, failed: failures.length, asked: dates.length };
  }
  // Each copy is compared with the nearest earlier one it shares a title or heading with, so a copy
  // that shares neither doesn't hide a change between the copies on either side of it.
  const windows: StoredCopyWindow[] = [];
  for (let k = 1; k < readable.length; k++) {
    const after = readable[k];
    for (let j = k - 1; j >= 0; j--) {
      const before = readable[j];
      const changed = storedCopyChanged(before.copy, after.copy);
      if (changed === null) continue;
      windows.push({ from: before.asOf, to: after.asOf, source: "exa", changed, before: before.copy, after: after.copy });
      break;
    }
  }
  if (!windows.length) {
    notes.push("Exa's stored copies of this page share no title or heading to compare");
    return { windows, notes, failed: failures.length, asked: dates.length };
  }
  // Only the dates a window uses: a copy that was read and compared with nothing isn't claimed.
  const used = [...new Set(windows.flatMap((w) => [w.from, w.to]))].sort();
  notes.unshift(
    `${lead} compares the page's title and headings in Exa's stored copies as of ${used.join(", ")}; ` +
      "those are the dates asked about, not capture dates, a stored copy can't be opened by link, and no change between two dates can also mean no new copy was stored",
  );
  return { windows, notes, failed: failures.length, asked: dates.length };
}
