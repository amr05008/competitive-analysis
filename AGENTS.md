# Competitive Analysis — repo notes for agents

A ChatGPT/Codex and Claude plugin: **Competitive Analysis**, plugin id
`competitive-analysis`, one skill with id `teardown`. **This repo's `teardown` skill is the
method's source of truth.** Aaron's private `house-teardown` skill is a layer on top of it:
it copies `plugin/skills/teardown/` from a release tag, so each tagged release is followed by
a re-sync there. Nothing flows the other way except deliberate edits made here.
0.1.0 was skills-only and never published. OpenAI stopped taking skills-only submissions,
so 0.2 adds the plugin's own MCP server in `server/`, in production since 2026-10-26 at
`competitive-analysis.aaronmichaelroy.com`, with staging alongside. The ChatGPT and Claude
versions ship together, except 0.2.4, 0.2.5 and 0.2.6: Claude-only releases (two changes to
`plugin/README.md`, Claude's listing, and one that moves files for Claude's directory), none
of which changes what the ChatGPT zip carries, so ChatGPT stays on 0.2.3. 0.2.7 changes
`SKILL.md` (stop when a source refuses a request) and hasn't been uploaded to ChatGPT.
0.2.8 tells the skill how to report `page_history`'s stored-copy windows (Exa, when the
archive gives nothing to read) and discloses Exa in the README and listing; Claude's directory
refused it (and 0.2.7) under its anti-bot-evasion rule, most likely for the README's account of
the archive relay. Since 2026-12-29 the server runs with `ARCHIVE = "off"`: `page_history`
answers from Exa alone and the relay is unused. 0.2.9 says so in the README and listing.
**0.2.3 is live in ChatGPT's plugin directory since 2026-11-17**
(`chatgpt.com/plugins/plugin_asdk_app_6ae934b3a1648191b35968ae36210e13`). **0.2.6 is live in
Claude's plugin directory since 2026-12-21** (`claude.ai/customize/plugins/id/ddfbccf4-9d98-4320-9c83-653cd1d228b9%40anthropic-plugin-directory`),
which follows `main`: a merge that changes `plugin/` is a candidate version, and Aaron
publishes each one from claude.ai/directory/manage (auto-publish is off). Production now
serves its users: ship server changes through `server/README.md` § Releases, staging and
the live check first. Start at § Pick up here in
`plans/next-steps-2026-10-05.md`. Formerly "Worry Or Not" (renamed 2026-10-11); plans keep
the old name as history.

## Where things live

- This checkout is at `~/.codex/plugins/competitive-analysis` **on purpose**: the ChatGPT
  desktop app's personal marketplace (`~/.agents/plugins/marketplace.json`) resolves plugin
  paths relative to the home folder and will not follow symlinks.
  `~/repos/competitive-analysis` is a symlink here. Do not move the directory without
  updating `marketplace.json`, whose entry points at `dist/chatgpt-local`, the build's local
  ChatGPT folder.
- **`plugin/` is the plugin**: the folder Claude's directory lists (Decision 1, 2026-10-26),
  and all that people who install it in Claude get. It holds `.claude-plugin/plugin.json`,
  `.claude-plugin/icon.png` (the icon, and the only image) and `.mcp.json`, `README.md`
  (the Claude listing's description), `LICENSE` (a copy of the root one, which the build
  checks) and `skills/`. The server, relay, scripts and listing stay outside it,
  so the directory never scans or ships them.
- **`chatgpt/` holds what only ChatGPT's package takes**: `plugin.json`, `mcp.json` and
  `assets/` (two SVGs). They were in `plugin/` until 0.2.6. Claude's directory refused
  0.2.5 on 2026-12-21: a new plugin may carry no image or font but its icon, and no text
  that names an image file. So nothing in `plugin/` may name an image except the manifest's
  `icon` field, and the build checks it. ChatGPT's package gets `LICENSE` and `skills/`
  from `plugin/`, and its `assets/logo.png` is the build's copy of the icon.
- **Only the production URL is ever committed** in the two MCP files, under the server key
  `competitive-analysis`. `--server staging` swaps the URL in `dist/` only, and the build
  fails if `plugin/` or `chatgpt/` carries any other URL.
- `scripts/package.py`, run by `build.sh`, writes each host's package from `plugin/` and
  `chatgpt/` and checks it, and checks `plugin/` against the directory's file limits. Production writes the
  OpenAI upload zip and the Claude zip; both builds write `dist/chatgpt-local/` (what the
  ChatGPT app installs) and `dist/claude-local/` (what `claude plugin eval` runs, with
  `evals/` copied in). `local/` (git-ignored) holds Aaron's ChatGPT app mappings,
  `local/chatgpt-app-<server>.json`, which go into `dist/chatgpt-local/` and nowhere else.
- `plugin/skills/teardown/references/report-template.md` is the report contract, a source
  file here since 2026-11-09 (before that, `build.sh` generated it from agent-skills). Edit
  it in a release like `SKILL.md`.
- The store listing's source is `listing/competitive-analysis-listing.md`: version, name,
  subtitle, category and prompts in its frontmatter, the description and release notes in its
  body. `scripts/build.sh` (via `scripts/listing.py`) copies them into `chatgpt/plugin.json`
  (and `version` and `displayName` into `plugin/.claude-plugin/plugin.json`),
  checks the directory's limits, the plugin id and vendor names in `plugin/skills/`, and zips
  the package into `dist/`. Never hand-edit `version`, `displayName`, `shortDescription`,
  `longDescription`, `category`, `defaultPrompt` or `publication.release_notes` in
  `chatgpt/plugin.json`; the rest of it (URLs, icons, ids) is edited by hand. Aaron edits
  the listing in Obsidian: `listing/` is symlinked into his vault at
  `_areas/competitive-analysis/listing`, so only add frontmatter fields `listing.py` knows.
  The site pages' copy (project, privacy, terms) isn't here: it's
  `src/content/competitive-analysis/` in `~/repos/aaronroy.com`, which he edits through the
  vault's `_areas/competitive-analysis/site`. A stray file in `listing/` fails the production
  build's clean-tree check.
  His private status notes (dashboard links, review history, update checklist) are in
  `_areas/competitive-analysis/competitive-analysis-reference.md` in the vault, not here.
- `plans/` is a **git-ignored symlink** to Aaron's private vault
  (`~/repos/vault/_areas/competitive-analysis/plans/`): the plans, the server design and the
  run log. It exists only on Aaron's Macs, and the files are committed in the vault repo, not
  here. Moved out of this public repo on 2026-10-20, and the server design was removed from
  its history.
- `server/`: the plugin's MCP server (Cloudflare Worker). Public code, never in the zip. The
  tool contract in `server/src/contract/` changes additively only, and `npm test` enforces
  it. Never log tool inputs.
- `relay/`: a Vercel Function (Hobby) that made the server's Wayback Machine requests. Unused
  since 2026-12-29, when the server's archive path was switched off; kept with that path.
  Token-gated, logs nothing, never in the zip.
- Each uploaded zip's commit is tagged `v<version>`. The build refuses to zip a tagged
  version from different files.
- This repo is Aaron's only public competitive-analysis plugin. The February 2026 Claude
  Code plugin `amr05008/clay-claude-competitor-analysis` was archived on 2026-10-18 with a
  README pointing here; don't revive it or send users to it.
- Background and decisions: `claude-channels/plans/worry-or-not-2026-10-05.md` and
  `claude-channels/plans/competitive-research-plugin-landscape-2026-10-05.md`.

## Rules

- No key, token, or credential of anyone's, ever: not in the package, the repo, a settings
  field, or a reply. Users connect their own Exa/Firecrawl/Monid.
- Teardowns are of companies, not people. No enrichment, no contact data.
- Write "the model", never a model name, in `SKILL.md`.
- Nothing from Aaron's private `house-teardown` layer (house config, social reader,
  Artifact, paid-source CLIs, operator profile) belongs here.
- Feature branches and PRs, never straight to `main`: a live version is listed since
  2026-11-17.
- This repo is public. Plans, designs, run logs and anything about Aaron's accounts or limits
  go in `plans/` (the vault), never in git. Write new ones there as
  `plans/<topic>-<YYYY-MM-DD>.md`.

## Test loop

1. Edit `plugin/skills/teardown/SKILL.md`.
2. `sh scripts/build.sh --server staging`, then quit the ChatGPT desktop app (Cmd+Q),
   reopen, Plugins → "Aaron's local plugins" → reinstall if offered. The app installs
   `dist/chatgpt-local`, so an edit reaches it only through a build.
3. New chat, no @-mention: `Should we worry about ZeroClick? zeroclick.ai`. Runs so far are
   Codex chats in the app (share links `chatgpt.com/s/cx_...`). Note whether Exa is on.
4. Score against `plans/next-steps-2026-10-05.md` § Scoring, which also covers the Claude
   Code reference teardown and how to read share links (Chrome; WebFetch gets 403).

The Claude loop uses the same staging build:
- **claude.ai:** in **Customize > Plugins**, remove the old upload, upload
  `dist/competitive-analysis-<version>-claude-staging.zip`, connect it on the plugin's
  **Connectors** tab, then start a new chat.
- **Claude Code:** the claude.ai upload syncs into Claude Code (`competitive-analysis@synced`)
  when a new session starts, so test there; `--plugin-dir dist/claude-local` on top of it
  loads the plugin twice. On Aaron's machines a plain teardown prompt goes to his private
  `house-teardown` skill, so name the plugin's skill (`/competitive-analysis:teardown`) and
  check which skill fired.
- **Evals:** `evals/` holds five cases (Hightouch, ZeroClick, source refused, server busy and stored copy, the
  last three with a mocked server). After the staging build, run `claude plugin eval dist/claude-local --mocks record
  --allow-real-servers --allow-tools "mcp__plugin_competitive-analysis_competitive-analysis__*"
  WebFetch WebSearch --no-publish --judge-model sonnet --max-cost-usd 25 --trust-plugin`.
  Runs are isolated from Aaron's plugins and skills and go one at a time (staging's archive
  queue holds three); one pass of the first three
  cases (measured before source refused was added) costs about $3, and `--runs 3 --ablation
  with-without` (each case three times, with and without the plugin) about $16 and an hour.
  Results land in `dist/claude-local/evals/results/`, with each run's final message but not
  its tool calls. The traces are written in each run's scaffold folder, which `--keep-temp`
  keeps.
