// Time and concurrency limits for the two stage-2 background functions.

/** Stage-2 Claude calls stop here, leaving two of a background function's 15 minutes for the row write. */
export const STAGE2_DEADLINE_MS = 13 * 60_000

/** Theme calls in flight at once. One at a time would not fit 15 minutes if each cluster took over a minute. */
export const THEME_CONCURRENCY = 4

export const TITLE_TIMEOUT_MS = 60_000
