import { USAGE_RETENTION_DAYS } from "../config";
import { ERROR_REASONS, utcDay, type ErrorReason } from "../contract/envelope";
import { TOOL_NAMES, type ToolName, type ToolResult } from "../contract/tools";

/** How a tool call ended: its status, or its error reason when it failed. */
export type Outcome = "ok" | "partial" | ErrorReason;

const OUTCOMES: readonly Outcome[] = ["ok", "partial", ...ERROR_REASONS];

export type UsageRow = { day: string; tool: ToolName; outcome: Outcome; n: number };

/**
 * One way Exa turned the server's key away on one day: `n` is how many are new since the last
 * acknowledgement, and `total` the day's count when this was read, which is what an acknowledgement names.
 */
export type StoredCopyRefusal = { day: string; detail: string; n: number; total: number };

/** The most rows in one report: each is a line of at most about 80 characters, and the message must fit Discord's limit. */
export const REFUSALS_PER_REPORT = 20;

const REFUSAL_DETAIL = /^status \d{3}(?: [A-Z][A-Z_]{1,40})?$/;

const DAY_MS = 86_400_000;

export function outcomeOf(result: ToolResult): Outcome {
  return result.status === "error" ? (result.error?.reason ?? "source_unavailable") : result.status;
}

/**
 * The daily call cap and the usage counts, in the Limits object's SQLite.
 * A "day" is a UTC calendar day. `calls` holds how many calls each day
 * admitted, `stored_copy` how many requests went to Exa and `stored_copy_refusals` how often Exa turned
 * the server's key away; `usage` holds a count per day, tool and outcome, and nothing else:
 * no inputs, no addresses, no identifiers.
 */
export class UsageStore {
  readonly #sql: SqlStorage;
  readonly #now: () => number;
  readonly #cap: number;
  #prunedDay: string | null = null;

  constructor(sql: SqlStorage, now: () => number, cap: number) {
    this.#sql = sql;
    this.#now = now;
    this.#cap = cap;
    sql.exec("CREATE TABLE IF NOT EXISTS calls (day TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS stored_copy (day TEXT PRIMARY KEY, n INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS stored_copy_refusals (day TEXT NOT NULL, detail TEXT NOT NULL, n INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, detail))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, tool TEXT NOT NULL, outcome TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, tool, outcome))",
    );
  }

  /** Counts the call and returns true while today's admitted calls are under the cap; a refusal isn't counted. */
  admit(): boolean {
    const day = utcDay(this.#now());
    const row = this.#sql.exec<{ n: number }>("SELECT n FROM calls WHERE day = ?", day).toArray()[0];
    if ((row?.n ?? 0) >= this.#cap) return false;
    this.#sql.exec("INSERT INTO calls (day, n) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1", day);
    return true;
  }

  /** Counts one stored-copy request and returns true while today's are under `cap`; a refusal isn't counted. */
  admitStoredCopy(cap: number): boolean {
    const day = utcDay(this.#now());
    const row = this.#sql.exec<{ n: number }>("SELECT n FROM stored_copy WHERE day = ?", day).toArray()[0];
    if ((row?.n ?? 0) >= cap) return false;
    this.#sql.exec("INSERT INTO stored_copy (day, n) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1", day);
    return true;
  }

  /**
   * Counts one answer that turned the server's Exa key away. Only a status and one of Exa's own tags is
   * stored, in the shape this server builds, so nothing a caller typed can end up here.
   */
  recordStoredCopyRefusal(detail: string): void {
    if (!REFUSAL_DETAIL.test(detail)) return;
    this.#sql.exec(
      "INSERT INTO stored_copy_refusals (day, detail, n) VALUES (?, ?, 1) ON CONFLICT (day, detail) DO UPDATE SET n = n + 1",
      utcDay(this.#now()),
      detail,
    );
  }

  /**
   * The refusals not yet acknowledged, oldest first, at most REFUSALS_PER_REPORT: `n` is how many are
   * new since the last acknowledgement. Reading changes nothing, so a report that fails to send is
   * still pending; kinds past the limit wait for the next report.
   */
  pendingStoredCopyRefusals(): StoredCopyRefusal[] {
    return this.#sql
      .exec<StoredCopyRefusal>(
        "SELECT day, detail, n - acked AS n, n AS total FROM stored_copy_refusals WHERE n > acked ORDER BY day, detail LIMIT ?",
        REFUSALS_PER_REPORT,
      )
      .toArray();
  }

  /**
   * Marks these rows as reported up to the total each was read at. A refusal counted since then stays
   * pending, and two reports of the same reading acknowledge it once, not twice.
   */
  ackStoredCopyRefusals(rows: StoredCopyRefusal[]): void {
    for (const r of rows) {
      if (!Number.isInteger(r.total) || r.total <= 0) continue;
      this.#sql.exec("UPDATE stored_copy_refusals SET acked = MIN(n, MAX(acked, ?)) WHERE day = ? AND detail = ?", r.total, r.day, r.detail);
    }
  }

  /** Adds one to today's count for this tool and outcome. The first record of a day prunes old rows. */
  record(tool: ToolName, outcome: Outcome): void {
    // Only known names are stored, so nothing a caller typed can end up here.
    if (!TOOL_NAMES.includes(tool) || !OUTCOMES.includes(outcome)) return;
    const day = utcDay(this.#now());
    if (day !== this.#prunedDay) {
      const cutoff = utcDay(Date.parse(day) - USAGE_RETENTION_DAYS * DAY_MS);
      this.#sql.exec("DELETE FROM usage WHERE day < ?", cutoff);
      this.#sql.exec("DELETE FROM calls WHERE day < ?", cutoff);
      this.#sql.exec("DELETE FROM stored_copy WHERE day < ?", cutoff);
      this.#sql.exec("DELETE FROM stored_copy_refusals WHERE day < ?", cutoff);
      this.#prunedDay = day;
    }
    this.#sql.exec(
      "INSERT INTO usage (day, tool, outcome, n) VALUES (?, ?, ?, 1) ON CONFLICT (day, tool, outcome) DO UPDATE SET n = n + 1",
      day,
      tool,
      outcome,
    );
  }

  /** The counts from fromDay to toDay (YYYY-MM-DD, both included), by day, tool and outcome. */
  usage(fromDay: string, toDay: string): UsageRow[] {
    return this.#sql
      .exec<UsageRow>(
        "SELECT day, tool, outcome, n FROM usage WHERE day >= ? AND day <= ? ORDER BY day, tool, outcome",
        fromDay,
        toDay,
      )
      .toArray();
  }
}
