# Competitive Analysis

Competitive Analysis turns "competitive analysis of <company>" into an evidence-graded teardown. It dates when a company's homepage and pricing changed from Wayback Machine captures, reads its public job board for what it's actually building, counts Hacker News discussion by year, and checks SEC EDGAR for Form D fundraising notices. Every claim comes back with a link, a date and a VERIFIED, COMPANY-CLAIMED or ESTIMATE label, and the report ends with one of four verdicts: compelling, promising but unproven, structurally challenged, or unclear.

## Try it

- `Competitive analysis of <company>`
- `Should we worry about <company>? <domain>`
- `What does this pricing page signal? <url>`

It researches companies, not people: no contact lookups and no enrichment of anyone.

## Set it up

- **Claude chat and Cowork:** after you add the plugin, open its page and connect its connector under **Connectors**, if it isn't connected already. There's no sign-in and nothing to paste. Then start a new chat.
- **Claude Code:** nothing to do. It connects to the server by itself.

The connector is what dates the homepage and pricing changes and reads the job board. Without it you still get a teardown, built from Claude's own web tools, and the report's coverage gaps say what it couldn't check.

## If something looks off

- **The report says the plugin's server isn't connected:** connect it under **Connectors** on the plugin's page, then start a new chat.
- **The report says the server is busy:** either its queue for the Wayback Machine was full, which clears in a few minutes, or it hit its daily cap on calls, which resets at 00:00 UTC. Either way the teardown finishes on Claude's own browsing and lists what it skipped.
- **A company has no job board or no SEC filings in the report:** that's usually a finding, not a failure. The report lists the boards and names it tried.
- **Anything else:** the support link below reaches me.

## What it sends and fetches

The plugin is one skill plus one connector, its own server at `https://competitive-analysis.aaronmichaelroy.com/mcp`. No sign-in, no keys.

- **What the server receives:** only the page addresses, company names and domains a teardown asks about.
- **What it reads:** free public sources only. That's the Wayback Machine (web.archive.org), the Greenhouse, Lever and Ashby job-board APIs and the company's own careers page (and one role page it links to), Hacker News search (hn.algolia.com), and SEC EDGAR.
- **How archive requests travel:** the Wayback Machine rate-limits the network the server runs on, so its archive requests go through a small relay I run on Vercel. The relay logs nothing.
- **What it keeps:** cached copies of the public pages it read, so a repeat call is quick, and a daily count of calls by tool and outcome. It keeps no personal data and doesn't log what you ask. A daily self-check on fixed test companies reports failures and a weekly count of calls to me.
- **On your side:** the skill also has Claude read public web pages with its own web tools.

The server's code is public in [`server/`](https://github.com/amr05008/competitive-analysis/tree/main/server) and the relay's in [`relay/`](https://github.com/amr05008/competitive-analysis/tree/main/relay). Neither runs on your machine.

- Privacy: https://aaronroy.com/competitive-analysis/privacy/
- Support: https://aaronroy.com/competitive-analysis/#support

## License

MIT. See [LICENSE](LICENSE).
