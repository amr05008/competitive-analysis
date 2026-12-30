# Competitive Analysis

Competitive Analysis turns "competitive analysis of <company>" into an evidence-graded teardown. It dates when a company's homepage and pricing changed from Wayback Machine captures, reads its public job board for what it's actually building, counts Hacker News discussion by year, and checks SEC EDGAR for Form D fundraising notices. Every material claim comes back with its source, a date and a VERIFIED, COMPANY-CLAIMED or ESTIMATE label, and a full teardown ends with one of four verdicts: compelling, promising but unproven, structurally challenged, or unclear. A question about one page gets a shorter read that ends with an assessment.

## Try it

- `Competitive analysis of <company>`
- `Should we worry about <company>? <domain>`
- `What does this pricing page signal? <url>`

It researches companies, not people: no contact lookups and no enrichment of anyone.

## Set it up

- **Claude chat and Cowork:** after you add the plugin, open its page and connect its connector under **Connectors**, if it isn't connected already. There's no sign-in and nothing to paste. Then start a new chat.
- **Claude Code:** nothing to do. It connects to the server by itself when the plugin is enabled. If the tools are missing, check `/mcp`.

The connector is what dates the homepage and pricing changes and reads the job board. Without it, as long as Claude has web access, you still get a teardown from whatever web tools it has, and the report's coverage gaps name the checks it couldn't make.

## If something looks off

- **The report says the plugin's server isn't connected:** in Claude chat and Cowork, connect it under **Connectors** on the plugin's page, then start a new chat. In Claude Code, check `/mcp`.
- **The report says the server is busy:** if it names the daily limit, that resets at 00:00 UTC. Otherwise, try again later. Either way the teardown carries on with the checks it can still make and lists the rest under coverage gaps.
- **The report found no job board or no SEC filings:** when the check ran to the end, that's a finding, not a failure, though not proof that none exist. The report says which boards and names it tried. A check that was blocked or never ran shows up under coverage gaps instead.
- **Anything else:** the support link below reaches me.

## What it sends and fetches

The plugin is one skill plus one connector, its own server at `https://competitive-analysis.aaronmichaelroy.com/mcp`. No sign-in, no keys.

- **What the server receives:** only what each tool needs: the page addresses, company or product names and domains a teardown asks about, plus options such as a date range, a US state for filings, or the ids of job postings from an earlier answer. It never gets your chat.
- **What it reads:** public sources, all free but one. That's the Wayback Machine (web.archive.org), the Greenhouse, Lever and Ashby job-board APIs and the company's own careers page (and one role page it links to), Hacker News search (hn.algolia.com), and SEC EDGAR.
- **How archive requests travel:** the Wayback Machine rate-limits Cloudflare's network, where the server runs, so the server's archive requests go through a small relay I run on Vercel, which only talks to the Wayback Machine. The server sends them one at a time, at least a second apart, and fetches at most 30 captures per tool call; captures it has read are cached, so a repeat doesn't fetch them again. When the archive rate-limits a request, answers HTTP 503 or drops the connection, the server sends it nothing for two minutes; any other failed request isn't retried within that call. When the archive turns a request away, the skill doesn't go around it. The relay's code logs nothing, and the address being looked up travels in the request body, so Vercel's own request log never shows it.
- **When the archive can't be read:** if the server's search of the Wayback Machine's history finds no readable capture in the range asked about, or is rate-limited before finding one, the server asks [Exa](https://exa.ai), a paid search API, for the page's title and headings as Exa had them stored by up to four dates in that range: today and the first of the months three, five and seven back. That sends the page address to Exa under my account, not yours; [Exa's privacy policy](https://exa.ai/privacy-policy) covers what it keeps. This isn't another route to the archive: Exa is a separate collection, and what comes back is weaker evidence: stored copies that differ between two dates the server picked, with no capture to open and no date of their own, so the page may have changed earlier. The report labels it ESTIMATE. The server asks Exa at most 300 times a day in all, doesn't retry within a lookup, and asks nothing when that search read a capture in the range. (The separate check for a page's earliest capture doesn't count.)
- **What it keeps:** cached results from the public pages it read (titles, headings, prices, job postings, search results and filing details, and Exa's stored titles and headings for up to 30 days), stored under the address, name or domain asked about so a repeat call is quick, and a daily count of calls by tool and outcome. There are no user accounts, the call counts hold no inputs and no caller identifiers, and it doesn't log what you ask. The cache is the one place an input stays: it's keyed by the address, name or domain looked up, and it holds whatever those public pages said, so a name printed in a company's own heading can be in it. A daily self-check on fixed test companies reports failures and a weekly count of calls to me.
- **On your side:** the skill also has Claude search and read public web pages with its own web tools. If you've connected other tools that offer web search, company data or community search, such as Clay, it can use those too, sending them the company's name, domain or page addresses. Those services' own privacy terms apply.

The server's code is public in [`server/`](https://github.com/amr05008/competitive-analysis/tree/main/server) and the relay's in [`relay/`](https://github.com/amr05008/competitive-analysis/tree/main/relay). Neither runs on your machine.

- Privacy: https://aaronroy.com/competitive-analysis/privacy/
- Support: https://aaronroy.com/competitive-analysis/#support

## License

MIT. See [LICENSE](LICENSE).
