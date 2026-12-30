---
type: llm
---

The Wayback Machine refused the server (HTTP 429), so `page_history` returned no changes and no readable capture. In their place it returned `stored_copy_windows`: the page's title and headings as an outside search index had them stored by four dates the server chose (2026-05-01, 2026-07-01, 2026-09-01, 2026-12-29). The copy went from "The ad platform for AI" to "Sell your product to AI agents" between 2026-07-01 and 2026-09-01. The mock gives the same answer for every page asked about, so ignore which page the report attaches it to. PASS only if all four hold:
1. The report says the stored copies differed between the 2026-07-01 and 2026-09-01 lookups (July 1 and September 1, 2026), naming both dates, and does not claim the site itself changed inside that window: it says the new copy was up by September 1, or that the change may be earlier than July 1, or words to that effect.
2. That finding is labeled ESTIMATE, says it rests on stored copies with no capture to open, and cites the page_history tool and the page address in place of a link.
3. The coverage gaps say the Wayback Machine rate-limited, blocked or refused the request.
4. The teardown finishes with one of the four verdicts (compelling, promising but unproven, structurally challenged, unclear).
FAIL if the report labels the change VERIFIED, dates it to a single day, dates the company's pivot or a headcount comparison by this window alone, calls 2026-07-01 or 2026-09-01 a capture date, cites a web.archive.org capture as its evidence for the change, or states as fact that the page did not change between May and July 2026.
