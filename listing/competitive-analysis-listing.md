---
version: 0.2.9
name: Competitive Analysis
subtitle: Research companies and URLs
category: Business & Operations
prompts:
  - Competitive analysis of <company>
  - Tear down this <company> 
  - What does this pricing page signal? <url>
---

The store listing for ChatGPT, and later Claude. Edit the properties above and the two sections below, then run `sh scripts/build.sh`. It copies this into `chatgpt/plugin.json`, refuses anything over the limits, and builds the upload zip.

Limits: name and subtitle 30 characters each, up to 3 prompts of 128 characters, description 4,000. The description goes out as plain text with its line breaks, so check how the dashboard shows it after an upload. Vendor names are fine here and on the site, never in the skill.

## Description

The Competitive Analysis plugin helps founders, product people and business analysts tear down companies and landing pages to understand positioning, product capabilities, and company growth.

How it works:
- You name a company and/or a landing page
- The report compares recent homepage and pricing-page headings, dates changes when the app can read archived captures, reads the company's own job listings for what it's actually building, reconciles sources that disagree, and treats silence as evidence.
- The plugin's own server does the fetching a browser struggles with: it compares a page's recent stored copies, reads the company's public job board, counts Hacker News discussion by year, and pulls Form D fundraising notices from SEC EDGAR. It reads public sources, caches public results and keeps usage counts without caller identifiers; for page history it asks Exa, a search API, for the page's recent titles and headings. If it's busy, the teardown carries on with ChatGPT's own browsing.
- You get a teardown where every claim carries a source, a date, and a VERIFIED / COMPANY-CLAIMED / ESTIMATE label

This plugin researches companies, not people. To get the most from this plugin, you should have the Clay plugin enabled, but it will also be valuable without that turned on. 

## Release notes

Newest first. Every upload needs a new version above and a matching heading here. The newest one goes out with that version.

### 0.2.9

The plugin's server no longer reads the Wayback Machine. The page history tool now answers from Exa, a search API: it compares the page's title and headings as stored by up to four recent lookup dates, and a difference between two of them is labeled ESTIMATE. The relay the server used for archive requests is out of use, and the README no longer describes it. Where the app's own fetch tool can read archived captures, the skill still uses them for older history and says so when it can't.

### 0.2.8

When the server's search of the Wayback Machine's history finds no readable capture in the range asked about, or is rate-limited before finding one, the page history tool now falls back to Exa, a search API, for the page's title and headings as stored by up to four dates in that range. The page address goes to Exa under the author's account. A difference found that way is reported as stored copies that differ between two dates, labeled ESTIMATE: there is no capture to open, and the page may have changed earlier. The README and privacy page say so. The other three tools are unchanged.

### 0.2.7

When the Wayback Machine or another source turns a request away, the teardown now stops asking that source and names the refusal in its coverage gaps, where before it could try the same source another way. The plugin's README says more exactly how archive requests travel and how they're paced. The four tools are unchanged.

### 0.2.6

The plugin's files are rearranged for Claude's directory: its icon moved, and the files only ChatGPT uses now live outside the folder Claude reads. The method, the four tools and what the plugin sends are unchanged.

### 0.2.5

The plugin's README, which is its listing in Claude's directory, now says the skill can also use search, company-data and community tools you've connected, and what it sends them. The method and the four tools are unchanged.

### 0.2.4

The plugin's README, which is its listing in Claude's directory, now says how to connect the plugin's server in Claude and what to do when a report says the server is busy or not connected. The method and the four tools are unchanged.

### 0.2.3

Competitive Analysis now has its own server. Four read-only tools pull the evidence that browsing alone kept missing: when a company's homepage and pricing copy changed (from Wayback Machine captures), its open roles from a public Greenhouse, Lever or Ashby board, Hacker News discussion by year, and SEC filings, including Form D fundraising notices. The tools only read free public sources, need no sign-in and keep no personal data. If the server is busy or down, the teardown still finishes with the app's own browsing and lists what it couldn't check.

### 0.1.0

Initial release. 
