// The themes handler's write: per-cluster failures and token usage land in the
// row, because a background function's caller never sees the response.
// Supabase, the content read and the Claude call are mocked.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeResult } from '../claude'

const replies = new Map<string, ClaudeResult>()
const signals: (AbortSignal | undefined)[] = []
vi.mock('../claude', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claude')>()),
  callClaude: async (_key: string, _system: string, userPrompt: string, options: { signal?: AbortSignal }) => {
    signals.push(options.signal)
    for (const [marker, reply] of replies) if (userPrompt.includes(marker)) return reply
    throw new Error('unexpected Claude call')
  },
}))
vi.mock('../reads', () => ({
  readNodeContent: async () => ({ byKey: new Map(), gates: { embeddings: {}, nodes: {} }, missing: [] }),
}))
vi.mock('../renderTheme', () => ({
  renderThemePrompt: ({ members }: { members: { content: { key: string } }[] }) => `prompt for ${members[0].content.key}`,
}))

let row: Record<string, unknown>
const updates: Array<Record<string, unknown>> = []
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: row, error: null }) }) }),
      update: (payload: Record<string, unknown>) => {
        updates.push(payload)
        return { eq: async () => ({ error: null }) }
      },
    }),
  }),
}))

const { default: handler } = await import('../../../functions/extract-snapshot-themes-background')

function cluster(id: string, key: string, theme = '') {
  return { cluster_id: id, member_node_ids: [key], anchor_node_ids: [], theme_description: theme, engagement_weight: 1, size: 1, boards_touched: ['b1'] }
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test'
  process.env.SUPABASE_URL = 'http://localhost'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test'
  replies.clear()
  signals.length = 0
  updates.length = 0
  row = {
    id: 'snap-1',
    clusters: [cluster('c0', 'b1:n0'), cluster('c1', 'b1:n1', 'An earlier theme.'), cluster('c2', 'b1:n2')],
    generation_metadata: { anchors: [], boards: [{ id: 'b1', name: 'Board' }] },
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('extract-snapshot-themes write', () => {
  it('writes themes, the failure reason per cluster, and token usage in one update', async () => {
    replies.set('b1:n0', { text: 'Theme zero.', error: null, usage: { input_tokens: 100, output_tokens: 900 } })
    replies.set('b1:n1', { text: null, error: 'Model declined the request (stop_reason refusal, cyber)', retryable: false })
    replies.set('b1:n2', { text: 'Theme two.', error: null, usage: { input_tokens: 50, output_tokens: 400 } })

    await handler(new Request('http://localhost/api/extract-snapshot-themes', { method: 'POST', body: JSON.stringify({ snapshot_id: 'snap-1' }) }))

    expect(updates).toHaveLength(1)
    const clusters = updates[0].clusters as { cluster_id: string; theme_description: string }[]
    // A failed cluster keeps whatever theme it had.
    expect(clusters.map((c) => c.theme_description)).toEqual(['Theme zero.', 'An earlier theme.', 'Theme two.'])
    const meta = updates[0].generation_metadata as Record<string, unknown>
    expect(meta.theme_extraction_model).toBe('claude-fable-5-2')
    expect(meta.theme_extraction_errors).toBe(1)
    expect(meta.theme_extraction_failures).toEqual([{ cluster_id: 'c1', error: 'Model declined the request (stop_reason refusal, cyber)' }])
    expect(meta.theme_extraction_usage).toEqual({ input_tokens: 150, output_tokens: 1300 })
    expect(meta.theme_extraction_per_cluster_usage).toEqual([{ input_tokens: 100, output_tokens: 900 }, null, { input_tokens: 50, output_tokens: 400 }])
    expect(meta.theme_extraction_per_cluster_ms).toHaveLength(3)
  })

  it('puts every cluster call under one shared deadline', async () => {
    for (const key of ['b1:n0', 'b1:n1', 'b1:n2']) replies.set(key, { text: 'A theme.', error: null })
    await handler(new Request('http://localhost/api/extract-snapshot-themes', { method: 'POST', body: JSON.stringify({ snapshot_id: 'snap-1' }) }))
    expect(signals).toHaveLength(3)
    expect(signals[0]).toBeInstanceOf(AbortSignal)
    expect(new Set(signals).size).toBe(1)
  })
})
