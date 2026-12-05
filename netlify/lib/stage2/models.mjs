// The one place a stage-2 model id is written. Imported by both Netlify
// functions and by scripts/run-themes.mjs / run-narrative.mjs.
export const STAGE2_MODELS = { fable: 'claude-fable-5-2', opus: 'claude-opus-4-7' }

// To revert stage 2 to Opus 4.7, change this one line to STAGE2_MODELS.opus.
// The request in claude.ts is the same for both models.
export const STAGE2_MODEL = STAGE2_MODELS.fable
export const TITLE_MODEL = 'claude-sonnet-4-6'
