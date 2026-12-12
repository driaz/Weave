import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStore } from '../customLlm/deps'
import { registerCustomLlmRoute } from '../customLlm/route'
import { registerVoiceAgentTokenRoute } from '../voiceAgentToken'
import { pipelineIsAgents } from '../voicePipeline'

const USER = 'bbbbbbbb-2222-4222-8222-222222222222'
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'
const BOARD = '11111111-2222-4333-8444-555555555555'
const EDGE = 'cccccccc-3333-4333-8333-333333333333'
const SECRET = 'test-session-secret-0123456789abcdef'

describe('pipelineIsAgents', () => {
  it('is on for exactly "agents"', () => {
    expect(pipelineIsAgents('agents')).toBe(true)
    for (const flag of [undefined, '', 'app', 'Agents', '1', 'true', ' agents']) expect(pipelineIsAgents(flag)).toBe(false)
  })
})

/**
 * Both routes on one server, wired to one value as index.ts wires them to
 * VOICE_PIPELINE. The value is read per request, so changing it needs no
 * new server.
 */
function server(initial: string | undefined) {
  const env = { VOICE_PIPELINE: initial }
  const voicePipeline = () => env.VOICE_PIPELINE
  const mint = vi.fn(async () => new Response(JSON.stringify({ token: 'lk_tok', conversation_id: 'conv_1' })))
  const callAnthropic = vi.fn(async () => new Response(''))
  const app = Fastify()
  registerVoiceAgentTokenRoute(app, {
    verifyUserToken: async () => USER,
    getEnv: () => ({ pipeline: voicePipeline(), apiKey: 'xi-key', agentId: 'agent_1', sessionSecret: SECRET }),
    getSession: async () => ({ userId: USER, anchorEdgeId: EDGE, endedAt: null }),
    getBoard: async () => ({ userId: USER }),
    getEdge: async () => ({ userId: USER, boardId: BOARD }),
    fetchImpl: mint as unknown as typeof fetch,
  })
  registerCustomLlmRoute(app, {
    getEnv: () => ({ pipeline: voicePipeline(), key: 'llm-key', sessionSecret: SECRET }),
    prompts: null,
    embedQuery: async () => [1, 0],
    matchNodes: async () => [],
    loadContext: async () => {
      throw new Error('not reached: these requests stop at the switch or the key')
    },
    loadDeposits: async () => [],
    callAnthropic,
    memory: createMemoryStore(),
  })
  const speak = async () =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/voice-agent-token',
        headers: { authorization: 'Bearer good-jwt' },
        payload: { voice_session_id: SESSION, board_id: BOARD, anchor_edge_id: EDGE },
      })
    ).json() as { pipeline: string; reason?: string }
  /** The agent's request, without its key: 401 when the endpoint is there to refuse it, 404 when it is off. */
  const llm = async () =>
    (await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { messages: [{ role: 'user', content: 'hi' }] } })).statusCode
  return { env, speak, llm, mint, callAnthropic }
}

describe('VOICE_PIPELINE, the one voice switch', () => {
  it('on: Speak is sent to Agents and the custom LLM endpoint answers', async () => {
    const { speak, llm } = server('agents')
    expect(await speak()).toMatchObject({ pipeline: 'agents' })
    expect(await llm()).toBe(401)
  })

  it.each([undefined, '', 'app', '1', 'AGENTS'])('off (%j): Speak is sent to the app pipeline and the endpoint is gone', async (value) => {
    const { speak, llm, mint, callAnthropic } = server(value)
    expect(await speak()).toEqual({ pipeline: 'app', reason: 'switch_off' })
    expect(await llm()).toBe(404)
    expect(mint).not.toHaveBeenCalled()
    expect(callAnthropic).not.toHaveBeenCalled()
  })

  it('flips both ways on the next request, on the same running server', async () => {
    const { env, speak, llm } = server('agents')
    expect([(await speak()).pipeline, await llm()]).toEqual(['agents', 401])
    env.VOICE_PIPELINE = 'app'
    expect([(await speak()).pipeline, await llm()]).toEqual(['app', 404])
    env.VOICE_PIPELINE = 'agents'
    expect([(await speak()).pipeline, await llm()]).toEqual(['agents', 401])
  })
})
