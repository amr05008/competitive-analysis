import { ERROR_REASONS, utcDay } from "./contract/envelope";
import { TOOL_NAMES, type HnResult, type JobOpeningsResult, type PageHistoryResult, type SecResult, type ToolName, type ToolResult } from "./contract/tools";
import { postDiscord } from "./discord";
import type { runTool } from "./mcp";
import { limitsStub } from "./shared/limits";
import { ARCHIVE_REFUSED, NONE_CHECKED, NONE_READABLE } from "./tools/page-history";
import { ARCHIVE_OFF } from "./tools/stored-copy";
import type { StoredCopyRefusal, UsageRow } from "./shared/usage-store";

const DAY_MS = 86_400_000;

export type SelfCheck = {
  tool: ToolName;
  input: (now: number) => object;
  /** Null for a pass, or what failed. */
  pass: (result: ToolResult) => string | null;
};

/** The YYYY-MM three months before `now`, in UTC. */
function threeMonthsBefore(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3, 1)).toISOString().slice(0, 7);
}

function errorDetail(result: ToolResult): string | null {
  if (result.status !== "error") return null;
  // The detail is the only record of why: the server keeps no logs.
  const detail = result.error?.detail ? `: ${result.error.detail}` : "";
  return `error ${result.error?.reason ?? "unknown"}${detail}`;
}

export const SELF_CHECKS: SelfCheck[] = [
  {
    tool: "page_history",
    input: (now) => ({ url: "https://hightouch.com/", from: threeMonthsBefore(now), max_changes: 2 }),
    pass(result) {
      const r = result as PageHistoryResult;
      // The index can answer while the archive refuses or can't serve every capture, and then the tool
      // has no history to give. These notes come first, even on an error, so the alert carries the
      // cause: after a refusal the error itself only says requests are paused, and the server keeps no logs.
      const note = (r.notes ?? []).find((n) => n.startsWith(ARCHIVE_REFUSED) || n === NONE_CHECKED || n === NONE_READABLE);
      if (note) return note;
      if (r.status === "error") return errorDetail(r);
      // Where the server doesn't ask the archive, the stored copies are the answer to check.
      if ((r.notes ?? []).some((n) => n.startsWith(ARCHIVE_OFF))) {
        return (r.stored_copy_windows ?? []).length > 0 ? null : "no stored-copy windows";
      }
      if (!((r.captures_in_range ?? 0) > 0)) return "no captures in range";
      if (!r.first_capture) return "no first capture";
      return null;
    },
  },
  {
    tool: "job_openings",
    input: () => ({ domain: "hightouch.com", company_name: "Hightouch" }),
    pass(result) {
      const r = result as JobOpeningsResult;
      return errorDetail(r) ?? (r.board ? null : "no board found");
    },
  },
  {
    tool: "hacker_news_mentions",
    input: () => ({ query: "Hightouch", years: 2 }),
    pass(result) {
      const r = result as HnResult;
      const stories = (r.years ?? []).reduce((sum, y) => sum + y.stories, 0);
      return errorDetail(r) ?? (stories > 0 ? null : "no stories found");
    },
  },
  {
    tool: "sec_filings",
    input: () => ({ company_name: "Stripe" }),
    pass(result) {
      const r = result as SecResult;
      return errorDetail(r) ?? ((r.entities ?? []).some((e) => e.form_d.length > 0) ? null : "no Form D found");
    },
  },
];

/**
 * The production cron triggers, one tool each: a tool call may make only so many subrequests, and a
 * Cron Trigger gets little CPU on the free plan, so each check runs in its own invocation. The weekly
 * summary goes with the first.
 */
export const SCHEDULE: ReadonlyMap<string, ToolName> = new Map([
  ["0 13 * * *", "page_history"],
  ["5 13 * * *", "job_openings"],
  ["10 13 * * *", "hacker_news_mentions"],
  ["15 13 * * *", "sec_filings"],
]);
const SUMMARY_CRON = "0 13 * * *";

/** Runs the checks for `tools` (every tool unless given) once through `run`, as self-check calls. Returns the ones that failed. */
export async function runSelfCheck(
  run: typeof runTool,
  env: Env,
  ctx: ExecutionContext,
  now: number,
  tools: readonly ToolName[] = TOOL_NAMES,
): Promise<{ tool: ToolName; detail: string }[]> {
  const checks = SELF_CHECKS.filter((c) => tools.includes(c.tool));
  // Honored only in dev, so a stray value in production can't fake an alarm.
  if (env.ENVIRONMENT === "dev" && env.SELF_CHECK_FORCE_FAIL) {
    return checks.map((c) => ({ tool: c.tool, detail: "forced" }));
  }
  const failures: { tool: ToolName; detail: string }[] = [];
  for (const check of checks) {
    let detail: string | null;
    try {
      detail = check.pass(await run(check.tool, check.input(now), env, ctx, { selfCheck: true }));
    } catch {
      detail = "check threw";
    }
    if (detail !== null) failures.push({ tool: check.tool, detail });
  }
  return failures;
}

const OUTCOME_ORDER: readonly string[] = ["ok", "partial", ...ERROR_REASONS];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** One day's line: its calls, then each tool that had any. Outcomes stay in the weekly line. */
function dayLine(rows: UsageRow[], day: string): string {
  const label = `- ${WEEKDAYS[new Date(Date.parse(day)).getUTCDay()]} ${day}: `;
  const perTool = TOOL_NAMES.map((tool) => [tool, rows.filter((r) => r.day === day && r.tool === tool).reduce((sum, r) => sum + r.n, 0)] as const).filter(
    ([, n]) => n > 0,
  );
  if (perTool.length === 0) return `${label}no calls`;
  const total = perTool.reduce((sum, [, n]) => sum + n, 0);
  return `${label}${total} ${total === 1 ? "call" : "calls"} (${perTool.map(([tool, n]) => `${tool} ${n}`).join(", ")})`;
}

/**
 * Anonymous counts for the days from `fromDay` to `toDay`: a line with each tool's total and outcomes,
 * then a line per UTC day with its calls per tool.
 */
export function weeklySummary(rows: UsageRow[], fromDay: string, toDay: string): string {
  const head = `competitive-analysis usage, ${fromDay} to ${toDay}: `;
  if (rows.length === 0) return `${head}no calls this week`;
  const days: string[] = [];
  for (let t = Date.parse(fromDay); t <= Date.parse(toDay); t += DAY_MS) days.push(utcDay(t));
  const parts = TOOL_NAMES.map((tool) => {
    const byOutcome = new Map<string, number>();
    for (const row of rows) if (row.tool === tool) byOutcome.set(row.outcome, (byOutcome.get(row.outcome) ?? 0) + row.n);
    if (byOutcome.size === 0) return `${tool} none`;
    const total = [...byOutcome.values()].reduce((a, b) => a + b, 0);
    const detail = [...byOutcome]
      .sort(([a], [b]) => OUTCOME_ORDER.indexOf(a) - OUTCOME_ORDER.indexOf(b))
      .map(([outcome, n]) => `${outcome} ${n}`)
      .join(", ");
    return `${tool} ${total} (${detail})`;
  });
  return [head + parts.join("; "), ...days.map((day) => dayLine(rows, day))].join("\n");
}

/**
 * One daily cron invocation: run the check for the cron's tool (see SCHEDULE) and post a failure, and
 * with the first cron on Mondays (UTC), post last week's usage. A cron not in SCHEDULE does nothing.
 */
export async function runScheduled(
  env: Env,
  ctx: ExecutionContext,
  cron: string,
  now: number,
  deps: { run: typeof runTool; fetcher: typeof fetch },
): Promise<void> {
  const tool = SCHEDULE.get(cron);
  if (tool === undefined) return;
  const failures = await runSelfCheck(deps.run, env, ctx, now, [tool]);
  if (failures.length > 0) {
    const lines = failures.map((f) => `- ${f.tool}: ${f.detail}`);
    await postDiscord(deps.fetcher, env.DISCORD_WEBHOOK_URL, [`competitive-analysis self-check (${env.ENVIRONMENT}) failed:`, ...lines].join("\n"));
  }
  // With the page_history run: each new time Exa turned the server's key away. The stored-copy fallback
  // is dead until someone tops up or replaces the key, and nothing else would say so. The counts are
  // acknowledged only once Discord has taken the message, so a failed post is sent again by the next run.
  if (tool === "page_history") {
    const head = `competitive-analysis (${env.ENVIRONMENT}): Exa turned away the server's key, so page_history's stored-copy fallback is failing. New since the last report:`;
    let limits: ReturnType<typeof limitsStub> | null = null;
    let refusals: StoredCopyRefusal[] | null = null;
    try {
      // Getting the stub can throw too, and nothing here may stop the weekly summary below.
      limits = limitsStub(env);
      refusals = await limits.pendingStoredCopyRefusals();
    } catch {
      // The Limits object couldn't be read. Said plainly, since silence here would look like a healthy key.
      await postDiscord(deps.fetcher, env.DISCORD_WEBHOOK_URL, `competitive-analysis (${env.ENVIRONMENT}): the count of Exa key refusals is unavailable today`);
    }
    if (limits && refusals && refusals.length > 0) {
      const lines = refusals.map((r) => `- ${r.day}: ${r.detail}, ${r.n} ${r.n === 1 ? "lookup" : "lookups"}`);
      if (await postDiscord(deps.fetcher, env.DISCORD_WEBHOOK_URL, [head, ...lines].join("\n"))) {
        try {
          await limits.ackStoredCopyRefusals(refusals);
        } catch {
          // The report went out and couldn't be marked, so the next run sends the same counts again.
          await postDiscord(
            deps.fetcher,
            env.DISCORD_WEBHOOK_URL,
            `competitive-analysis (${env.ENVIRONMENT}): the Exa key report above couldn't be marked as sent, so it may repeat`,
          );
        }
      }
    }
  }
  if (cron === SUMMARY_CRON && new Date(now).getUTCDay() === 1) {
    const fromDay = utcDay(now - 7 * DAY_MS);
    const toDay = utcDay(now - DAY_MS);
    let rows: UsageRow[];
    try {
      rows = await limitsStub(env).usage(fromDay, toDay);
    } catch {
      await postDiscord(deps.fetcher, env.DISCORD_WEBHOOK_URL, `competitive-analysis usage summary unavailable this week (${fromDay} to ${toDay})`);
      return;
    }
    await postDiscord(deps.fetcher, env.DISCORD_WEBHOOK_URL, weeklySummary(rows, fromDay, toDay));
  }
}
