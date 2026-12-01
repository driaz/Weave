import { readFileSync } from 'node:fs'
import { computePromptVersion, SUMMARY_PROMPT_URL } from './core.mjs'
import type { DepositLog } from './generateDeposits.js'

/**
 * Read the summarization prompt the image ships and derive its version
 * (sha256 of the bytes, first 16 hex — the same rule the operator script
 * uses, from the same file). Null when the file cannot be read: the caller
 * turns deposits off rather than crashing the server.
 */
export function loadSummaryPrompt(
  log: DepositLog,
  url: URL = SUMMARY_PROMPT_URL,
): { text: string; version: string } | null {
  try {
    const text = readFileSync(url, 'utf8')
    return { text, version: computePromptVersion(text) }
  } catch (err) {
    log.error(
      { event: 'deposits.prompt_missing', path: url.pathname, error: err instanceof Error ? err.message : String(err) },
      'deposits: summarization prompt file is unreadable — deposits are off',
    )
    return null
  }
}
