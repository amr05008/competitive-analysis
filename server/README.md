# Competitive Analysis server

The MCP server behind the Competitive Analysis plugin. It's a Cloudflare Worker with four
read-only tools over free, public sources:

- `page_history`: when a company page's copy changed, from Wayback Machine captures
- `job_openings`: open roles from a company's public Greenhouse, Lever or Ashby board
- `hacker_news_mentions`: Hacker News stories and comments that mention a company, by year
- `sec_filings`: a company's filings on SEC EDGAR, including Form D fundraising notices

It speaks MCP over Streamable HTTP at `/mcp`, stateless, with no sign-in. `GET /` is a short
about page. This folder is public code, and it never goes in the plugin zip.

## Layout

- `src/contract/`: the four tools as a directory reviews them (names, descriptions, schemas,
  annotations), the result envelope, and the additive-only check
- `src/tools/`: one function per tool
- `src/shared/`: plumbing the tools share
- `src/mcp.ts`: the MCP server and endpoint. `src/index.ts` routes requests.
- `test/`: tests, which run inside the Workers runtime

## Commands

```bash
npm install
npm test            # every test, inside workerd
npm run typecheck   # the Worker, then scripts/ with Node's types
npm run dev         # a local server at http://localhost:8787
npm run live -- --url http://localhost:8787/mcp --out ../plans/live-YYYY-MM-DD-local.json
                    # live checks against real Hightouch and ZeroClick data
npm run deploy:staging
                    # https://competitive-analysis-staging.aaronmichaelroy.com/mcp
npm run live -- --archive off --url https://competitive-analysis-staging.aaronmichaelroy.com/mcp \
  --out ../plans/live-YYYY-MM-DD-staging.json
                    # the same checks, from Cloudflare's network
npm run deploy:production
                    # https://competitive-analysis.aaronmichaelroy.com/mcp
```

`npm run live` is a client only: it calls a running server's tools with real inputs, prints
each call's status, wall time, fetches and key facts, and with `--out` writes the full results
as JSON. A `page_history` call that comes back partial is made once more with the same input,
since captures already read are cached. It exits non-zero when a call fails, a result doesn't
match its output schema, or a call takes 30 s or more. It reaches the Wayback Machine, EDGAR,
Hacker News search and the job boards, so run it sparingly. Its results name real companies,
so `--out` refuses any path in the repo outside the ignored `plans/` folder.

## Releases

1. `npm test`, then `npm run deploy:staging`.
2. `npm run live` against staging, as above.
3. `npm run deploy:production`.
4. If anything breaks: `npx wrangler rollback --env production`.
5. After a production deploy that changes tool metadata (names, descriptions, schemas or
   annotations), request OpenAI's rescan.

Production's address is the one directories register, so it never changes. Its secrets are
`ARCHIVE_RELAY_TOKEN`, the same value the relay and staging hold, and `DISCORD_WEBHOOK_URL`,
where the self-check posts failures and the Monday summary. `EXA_API_KEY` is optional: with it,
`page_history` asks Exa for stored copies when the Wayback Machine gave nothing to read (see
below); without it that fallback is off and nothing goes to Exa. Set each with
`npx wrangler secret put <NAME> --env production`; without `--env`, Wrangler targets the
top-level dev Worker and creates it if it doesn't exist. To rotate the relay token, set one new
value in all three places, then redeploy the relay so it reads the new one.

## The contract only grows

Once a directory approves the tools, they can gain optional inputs, output fields, notes and
error reasons, and nothing else. `test/__snapshots__/tools-list.json` holds the `tools/list`
response. A contract change fails `npm test` twice over: the snapshot no longer matches, and
`assertAdditive` checks the committed snapshot against the new list.

For an additive change, run `npx vitest run -u` and commit the new snapshot with the change.
A breaking change still fails on that run. Don't run it again to make it pass; add a new tool
instead.

## Rules

- Never log tool inputs. Observability is off in `wrangler.toml`.
- No keys or tokens in this folder. Secrets go in with `wrangler secret put`.
- Tools take companies, never people, and their output never names a person.

## Notes

- After editing `wrangler.toml`, run `npx wrangler types` and commit
  `worker-configuration.d.ts`.
- Staging (`[env.staging]`) is public but unlisted, with no crons. It's on a custom domain
  rather than `workers.dev` because the Cache API does nothing on `workers.dev`. It repeats
  the vars and the `LIMITS` binding, since environments don't inherit those.
- The Wayback Machine rate-limits Cloudflare's whole network as one client. So where an
  environment sets `ARCHIVE_RELAY_URL`, archive requests go through the relay in `../relay`,
  with the `ARCHIVE_RELAY_TOKEN` secret. Dev and tests leave it unset and go direct. An answer
  the relay didn't mark as the archive's is reported as the relay's failure, never as the
  archive's status.
- `SUBREQUEST_LIMIT` caps each tool call's fetches plus Cache API calls, and a tool that
  reaches it returns what it has as partial, with a note to call again. Dev keeps 45, under the
  free plan's 50 per request; staging and production set 900 on the paid plan.
- The daily self-check runs one tool per Cron Trigger, at 13:00, 13:05, 13:10 and 13:15 UTC
  (`SCHEDULE` in `src/selfcheck.ts`), so each invocation stays within its subrequest and CPU
  limits. The Monday usage summary goes with 13:00: the week's calls per tool and outcome, then
  one line per UTC day. Self-check calls aren't counted. The crons belong to production only; any
  other cron does nothing. The `page_history` check fails when the archive refuses a request, no
  capture was read, or none that was read had readable copy, even if the index answered; it can't see a refusal on a day when every
  sampled capture is already cached. A test fails if `[env.production.triggers]` and `SCHEDULE` differ.
- `ARCHIVE = "off"` in `wrangler.toml` (set for staging and production since 2026-12-29) makes
  `page_history` skip the Wayback Machine entirely: no index query, no capture read, no relay.
  It answers from Exa's stored copies alone, described next, as `ok` with `stored_copy_windows`,
  `first_capture: null` and empty `changes`; `partial` when any date failed, with or without
  windows; `source_unavailable` when every date failed or `EXA_API_KEY` isn't set. Fewer than two
  readable copies with no failed date is `ok` with a note that sends the caller to the archive
  itself. Each date is cut at the call's hard deadline on its own and counted as failed. The self-check then passes on one or more
  windows. Remove the line to bring the archive path back; nothing else changes.
- `page_history` has a fallback for when the Wayback Machine refuses, or has no capture it can
  read, and the range reaches the last 7 months. With `EXA_API_KEY` set it asks Exa's `/contents`
  for the page as of four dates (the first of the months 7, 5 and 3 back, and today) and returns
  `stored_copy_windows`: the title and headings on each side of each window, and whether they
  differ. Exa gives no date for a copy and no link to it, so the windows are the dates asked
  about, never capture dates, and prices aren't read from its text. It sends the page address to
  Exa from the Worker, on the server's own paid key; at most `STORED_COPY_DAILY_CAP` requests a
  day, counted in the Limits object; answers are cached (30 days, one for today's); a failure is
  noted and never retried, and only an answer this code recognizes is cached, so an outage is
  never stored as "no copy". It is asked only after a rate limit from the archive or when the
  archive had nothing readable: not after a timeout or a 502, which a narrower range can get
  past, not when this server ran out of time, and never when the archive gave a readable
  capture. The lookup ends at the call's hard deadline and sends nothing after it. When Exa turns
  the key away (HTTP 401, 402 or 403: a bad key, an empty balance, a plan without the
  feature), the status and Exa's own tag are counted in the Limits object, with no address. The
  next 13:00 UTC run after a refusal posts the new counts to Discord, and marks them reported
  only once Discord has taken the message, so a failed post goes out again the next day. One
  report holds at most 20 kinds of refusal; more wait for the next run. It is
  production only, where the crons run, and it reports a refusal that happened: while the
  archive keeps answering, nothing asks Exa, and a dead key stays unseen.
- To test a failure alert locally, put `DISCORD_WEBHOOK_URL` and `SELF_CHECK_FORCE_FAIL=1` in
  `.dev.vars` (git ignores it), run `npx wrangler dev --test-scheduled`, and open
  `http://localhost:8787/__scheduled?cron=5+13+*+*+*`. The forced failure works only in dev.
- `GET /.well-known/openai-apps-challenge` serves OpenAI's domain-verification token as plain
  text, from the `OPENAI_APPS_CHALLENGE` secret
  (`npx wrangler secret put OPENAI_APPS_CHALLENGE --env production`). Unset, it's a 404. The
  token is tied to the publisher's OpenAI account, so it stays out of git.
- Cache keys start with the environment's name and a version per source, since staging and
  production share one zone's cache. Bump a source's version when its cached shape changes.
- The compatibility date (2026-08-15) is the newest the test pool's bundled workerd supports,
  so tests and production run the same runtime flags. Raise it when the pool catches up.
- Output values from sets that may grow (error reasons, job board services) are plain strings
  in the schema, with today's values listed in the description. The TypeScript types stay
  closed, so the code only emits known values.
