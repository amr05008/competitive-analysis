// Env fields that `wrangler types` doesn't generate: secrets, a var only
// some environments set, and a local-only value.
interface Env {
  /** The Discord webhook for self-check failures and the weekly summary (`wrangler secret put`). */
  DISCORD_WEBHOOK_URL?: string;
  /** The archive relay's endpoint, in an environment's vars. Unset (dev, tests), archive requests go direct. */
  /** "off": page_history never asks the Wayback Machine and answers from stored copies alone. */
  ARCHIVE?: string;
  ARCHIVE_RELAY_URL?: string;
  /** The archive relay's shared token (`wrangler secret put`). */
  ARCHIVE_RELAY_TOKEN?: string;
  /** The server's own Exa key, for page_history's stored-copy fallback (`wrangler secret put`). Unset, the fallback is off. */
  EXA_API_KEY?: string;
  /** OpenAI's domain-verification token, served at /.well-known/openai-apps-challenge (`wrangler secret put`). */
  OPENAI_APPS_CHALLENGE?: string;
  /** In .dev.vars only; honored just when ENVIRONMENT is dev. Marks every self-check failed. */
  SELF_CHECK_FORCE_FAIL?: string;
}
