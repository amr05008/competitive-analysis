# Competitive Analysis

A ChatGPT/Codex and Claude plugin that produces an evidence-graded teardown of one
company. The method lives here, in `plugin/skills/teardown`; it started as the
`competitive-analysis` skill in
[amr05008/agent-skills](https://github.com/amr05008/agent-skills). The ChatGPT and Claude
versions ship together.

Version 0.2 adds the plugin's own MCP server, with tools for page history, job boards,
Hacker News discussion and SEC filings. The server in `server/` has been live at
`competitive-analysis.aaronmichaelroy.com` since 2026-10-26; the skill starts using it in
0.2. 0.2.3 has been live in
[ChatGPT's plugin directory](https://chatgpt.com/plugins/plugin_asdk_app_6ae934b3a1648191b35968ae36210e13)
since 2026-11-17, and 0.2.6 in
[Claude's plugin directory](https://claude.ai/customize/plugins/id/ddfbccf4-9d98-4320-9c83-653cd1d228b9%40anthropic-plugin-directory)
since 2026-12-21.

## Layout

- `listing/competitive-analysis-listing.md`: the store listing (name, subtitle, prompts,
  description, release notes). The one place to edit them.
- `plugin/`: the Claude plugin, the folder Claude's directory reads. Everything below it
  is what someone who installs the plugin in Claude gets.
  - `.claude-plugin/plugin.json`: Claude's manifest. Its `version` and `displayName` come
    from the listing file; the rest is edited by hand.
  - `.claude-plugin/icon.png`: the icon, and the only image in the folder. Claude's
    directory refuses a new plugin that carries any other image, or text that names an
    image file.
  - `.mcp.json`: the server, under the key `competitive-analysis`, at its production URL.
    Only that URL is ever committed.
  - `README.md`: what Claude's directory shows as the listing, including what the plugin
    sends and fetches.
  - `skills/teardown/SKILL.md`: the method, written for a model with a browser and
    whatever plugins the user connected.
  - `skills/teardown/references/report-template.md`: the report contract, edited here
    like `SKILL.md`. Its first line still says it was generated from agent-skills, which
    was true until 2026-11-09; the next release removes it.
  - `LICENSE`: a copy of the root `LICENSE`; the build checks that they match.
- `chatgpt/`: what only ChatGPT's package takes. The build adds `LICENSE` and `skills/`
  from `plugin/`, and copies the icon in as `assets/logo.png`.
  - `plugin.json`: the portable manifest. Its listing fields are **generated** from the
    listing file; the rest is edited by hand.
  - `mcp.json`: the server, as ChatGPT reads it, at the production URL.
  - `assets/`: the small icon and the vector logo.
- `scripts/build.sh`: regenerates the manifests' listing fields, checks the listing limits
  and vendor names, and has `scripts/package.py` write and check each host's package in
  `dist/`: the OpenAI upload zip, the Claude zip, and local test folders for both apps.
  `--server staging` builds the test folders against the staging server.
- `server/`: the MCP server, a Cloudflare Worker. Public code, and it never goes in the
  zip. See [`server/README.md`](server/README.md).
- `relay/`: a Vercel Function that makes the server's Wayback Machine requests, because the
  archive rate-limits Cloudflare's network. Never in the zip. See
  [`relay/README.md`](relay/README.md).
- `evals/`: `claude plugin eval` cases (Hightouch, ZeroClick, a mocked busy server, and mocked sources that refuse).
  The build copies them into `dist/claude-local/`; never in the zip.
- `LICENSE`: MIT.

Planning notes and the test log are kept outside this repo.

## 0.1.0 checklist (skills-only, parked)

0.1.0 was uploaded to OpenAI as a draft but never submitted, because OpenAI stopped taking
skills-only submissions. The checklist for 0.2, the version with the server, is kept with
the private plans.

- [x] Fetch test passed in ChatGPT (CDX, raw `id_` capture, Greenhouse and Ashby JSON). 2026-10-05
- [ ] `developerName` matches the verified identity exactly.
- [ ] Privacy and terms pages live at the URLs in `plugin.json`.
- [x] `assets/icon-small.svg` and `assets/logo.png` exist.
- [x] Installed from a local marketplace; "should we worry about ZeroClick" triggers
      the skill without a mention; labels present; pivot dated. Run 2, 2026-10-05.
- [x] Wayback rerun dates the ZeroClick pivot from captures (Exa off). Runs 6–7,
      2026-10-11: dated, but bracket wide (archive refused connections mid-run).
- [x] `sh scripts/build.sh` run against a fresh `agent-skills` pull. 2026-10-11, agent-skills@2f3a16a,
      no change. Rerun if agent-skills moves before upload.
- [x] Listing copy: `longDescription` reworded (no "worry"), Clay added. 2026-10-17.
- [x] Clay run in the app: ZeroClick with Clay connected. Headcount labeled ESTIMATE with
      Clay named, Clay in the Run row, no Clay contact tools called. Run 10, 2026-10-17.
- [x] `sh scripts/build.sh` passes and writes `dist/competitive-analysis-0.1.0.zip`
      (`plugin.json`, `LICENSE`, `skills/`, `assets/`). 2026-10-18.
- [x] Support section live at `supportURL` (aaronroy.com/competitive-analysis/#support). 2026-10-18.
- [ ] Tag the uploaded commit `v0.1.0`.
