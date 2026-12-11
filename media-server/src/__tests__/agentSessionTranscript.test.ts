import { describe, expect, it } from 'vitest'
import {
  conversationIsFinal,
  isConversationId,
  mapEndReason,
  utterancesFromTranscript,
  type ElevenLabsConversation,
} from '../agentSessions/transcript'

// ElevenLabs' record of a call, read into voice_utterances rows and an
// end_reason. The fixture has the shape of a stored conversation as
// GET /v1/convai/conversations/{id} returned it on 2026-12-10 (fields this
// code does not read are left out).

const SESSION = { id: 'aaaaaaaa-1111-4111-8111-111111111111', userId: 'bbbbbbbb-2222-4222-8222-222222222222' }
const START = 1_796_793_904
const iso = (secs: number) => new Date((START + secs) * 1000).toISOString()

const turn = (role: string, time: number, message: string | null, extra: Record<string, unknown> = {}) => ({
  role,
  time_in_call_secs: time,
  message,
  interrupted: false,
  original_message: null,
  ...extra,
})

function conversation(overrides: Partial<ElevenLabsConversation> = {}, metadata: Record<string, unknown> = {}): ElevenLabsConversation {
  return {
    conversation_id: 'conv_1401m9cm68pcexavjsbdv3b05b12',
    agent_id: 'agent_test',
    status: 'done',
    metadata: { start_time_unix_secs: START, call_duration_secs: 396, termination_reason: 'Client disconnected: 1000', error: null, ...metadata },
    transcript: [
      turn('user', 0, 'Begin.', { source_medium: 'text' }),
      turn('agent', 4, 'Both of these posts win their argument.'),
      turn('user', 84, 'Yeah, it is fascinating.'),
      turn('agent', 91, 'What makes it striking is the timing.'),
      turn('user', 139, 'To unpack that last line.'),
      turn('agent', 159, 'Japan made regular employees nearly impossible...', {
        interrupted: true,
        original_message: 'Japan made regular employees nearly impossible to dismiss, and then some more.',
      }),
      turn('user', 282, 'It is the worst denominator though.'),
      turn('agent', 325, 'The research backs your instinct.'),
    ],
    ...overrides,
  }
}

describe('isConversationId', () => {
  it('accepts an id as ElevenLabs writes them', () => {
    expect(isConversationId('conv_1401m9cm68pcexavjsbdv3b05b12')).toBe(true)
  })

  it('refuses an unresolved variable, an empty header and anything else', () => {
    for (const value of ['{{system__conversation_id}}', '', 'conv_', 'conv_ab', 'agent_3201abcdefgh', 'conv_1401 or 1=1', `conv_${'a'.repeat(65)}`, undefined, null, 7, ['conv_1401m9cm68pc']]) {
      expect(isConversationId(value), JSON.stringify(value)).toBe(false)
    }
  })
})

describe('conversationIsFinal', () => {
  it('is true once ElevenLabs is done with the call, and not before', () => {
    expect(conversationIsFinal({ status: 'done' })).toBe(true)
    expect(conversationIsFinal({ status: 'failed' })).toBe(true)
    for (const status of ['initiated', 'in-progress', 'processing', undefined, null]) expect(conversationIsFinal({ status }), String(status)).toBe(false)
  })
})

describe('mapEndReason', () => {
  const mapped = (termination_reason: unknown, extra: Record<string, unknown> = {}, status = 'done') =>
    mapEndReason(conversation({ status }, { termination_reason, ...extra }))

  it('maps the four reasons seen on the agent, keeping each verbatim', () => {
    expect(mapped('Client disconnected: 1000')).toEqual({ endReason: 'user_closed', terminationReason: 'Client disconnected: 1000', recognised: true })
    // 1001 is "going away": the tab was closed.
    expect(mapped('Client disconnected: 1001')).toEqual({ endReason: 'user_closed', terminationReason: 'Client disconnected: 1001', recognised: true })
    expect(mapped('end_call tool was called.')).toEqual({ endReason: 'user_closed', terminationReason: 'end_call tool was called.', recognised: true })
    expect(mapped('Conversation has exceeded maximum duration')).toEqual({
      endReason: 'idle_timeout',
      terminationReason: 'Conversation has exceeded maximum duration',
      recognised: true,
    })
  })

  it('maps a silence or inactivity timeout to idle_timeout', () => {
    for (const reason of ['Silence timeout reached', 'Call timed out after inactivity', 'user inactivity', 'Timeout']) {
      expect(mapped(reason).endReason, reason).toBe('idle_timeout')
    }
  })

  it('maps anything ElevenLabs marks as failed to error', () => {
    expect(mapped('Client disconnected: 1000', {}, 'failed').endReason).toBe('error')
    expect(mapped('Client disconnected: 1000', { error: { code: 1011, reason: 'LLM failed' } }).endReason).toBe('error')
    expect(mapped('Custom LLM error: 502').endReason).toBe('error')
    expect(mapped('Connection failed').endReason).toBe('error')
  })

  it('falls to user_closed for a reason it has not seen, and says so', () => {
    expect(mapped('Transferred to a human')).toEqual({ endReason: 'user_closed', terminationReason: 'Transferred to a human', recognised: false })
    expect(mapped(undefined)).toEqual({ endReason: 'user_closed', terminationReason: null, recognised: false })
    expect(mapped('')).toEqual({ endReason: 'user_closed', terminationReason: null, recognised: false })
  })

  it('only ever returns a value the end_reason constraint allows', () => {
    const allowed = ['user_closed', 'idle_timeout', 'error']
    for (const reason of ['Client disconnected: 1006', 'x', 'error', 'timeout', null, 42]) expect(allowed).toContain(mapped(reason).endReason)
  })
})

describe('utterancesFromTranscript', () => {
  it('writes what was spoken, in order, indexed from 0', () => {
    const read = utterancesFromTranscript(conversation(), SESSION)
    expect(read?.rows.map((r) => [r.utterance_index, r.speaker, r.text])).toEqual([
      [0, 'assistant', 'Both of these posts win their argument.'],
      [1, 'user', 'Yeah, it is fascinating.'],
      [2, 'assistant', 'What makes it striking is the timing.'],
      [3, 'user', 'To unpack that last line.'],
      [4, 'assistant', 'Japan made regular employees nearly impossible...'],
      [5, 'user', 'It is the worst denominator though.'],
      [6, 'assistant', 'The research backs your instinct.'],
    ])
    for (const row of read?.rows ?? []) {
      expect(row).toMatchObject({ session_id: SESSION.id, user_id: SESSION.userId, embedding: null })
    }
    expect(read?.counts).toEqual({ user: 3, assistant: 4, sentinelStripped: 1, interrupted: 1, emptySkipped: 0 })
  })

  it('strips the opening "Begin." without giving it an index, as the app does', () => {
    const read = utterancesFromTranscript(conversation(), SESSION)
    expect(read?.rows.some((r) => r.text === 'Begin.')).toBe(false)
    expect(read?.rows[0]).toMatchObject({ utterance_index: 0, speaker: 'assistant' })
  })

  it('keeps a "Begin." that is not the opening one', () => {
    const transcript = [turn('user', 0, 'Begin.'), turn('agent', 3, 'An opener.'), turn('user', 20, 'Begin.'), turn('agent', 22, 'Again?')]
    const read = utterancesFromTranscript(conversation({ transcript }), SESSION)
    expect(read?.rows.map((r) => r.text)).toEqual(['An opener.', 'Begin.', 'Again?'])
    expect(read?.counts.sentinelStripped).toBe(1)
    // Lower case, or said by the agent: not the sentinel.
    const near = utterancesFromTranscript(conversation({ transcript: [turn('user', 0, 'begin'), turn('agent', 3, 'Begin.')] }), SESSION)
    expect(near?.rows.map((r) => r.text)).toEqual(['begin', 'Begin.'])
  })

  it('records an assistant turn the user interrupted with the part that was spoken, and says which row it is', () => {
    const read = utterancesFromTranscript(conversation(), SESSION)
    const cut = read?.rows.find((r) => r.text.startsWith('Japan made'))
    // What was heard, not the whole reply the model wrote.
    expect(cut).toMatchObject({ utterance_index: 4, speaker: 'assistant', text: 'Japan made regular employees nearly impossible...' })
    expect(read?.rows.some((r) => r.text.includes('and then some more'))).toBe(false)
    expect(read?.counts.interrupted).toBe(1)
    expect(read?.interruptedIndexes).toEqual([4])
    // So the user's turns on either side of it are no longer back to back.
    expect(read?.rows.map((r) => r.speaker).join(' ')).not.toContain('user user')
    // Nothing of an interrupted reply was spoken: no row, and no index for it.
    const silent = utterancesFromTranscript(conversation({ transcript: [turn('user', 5, 'Go on'), turn('agent', 7, '', { interrupted: true, original_message: 'Never heard.' }), turn('user', 9, 'Hello?')] }), SESSION)
    expect(silent?.rows.map((r) => r.text)).toEqual(['Go on', 'Hello?'])
    expect(silent?.interruptedIndexes).toEqual([])
    expect(silent?.counts).toMatchObject({ interrupted: 0, emptySkipped: 1 })
    // An interrupted flag on a user turn means nothing.
    const user = utterancesFromTranscript(conversation({ transcript: [turn('user', 5, 'Hold on', { interrupted: true })] }), SESSION)
    expect(user?.rows).toHaveLength(1)
    expect(user?.interruptedIndexes).toEqual([])
  })

  it('dates each turn from the call start, ending where the next entry begins', () => {
    const rows = utterancesFromTranscript(conversation(), SESSION)?.rows ?? []
    expect([rows[0]?.started_at, rows[0]?.ended_at]).toEqual([iso(4), iso(84)])
    expect([rows[1]?.started_at, rows[1]?.ended_at]).toEqual([iso(84), iso(91)])
    expect([rows[3]?.started_at, rows[3]?.ended_at]).toEqual([iso(139), iso(159)])
    // An interrupted reply ends where the user's next turn begins.
    expect([rows[4]?.started_at, rows[4]?.ended_at]).toEqual([iso(159), iso(282)])
    // The last turn ends when the call does.
    expect([rows[6]?.started_at, rows[6]?.ended_at]).toEqual([iso(325), iso(396)])
  })

  it('gives every row a start and an end, never out of order, whatever the record holds', () => {
    const transcript = [
      turn('agent', 10, 'One.'),
      turn('user', 8, 'Two.'), // earlier than the turn before it
      turn('agent', null as unknown as number, 'Three.'), // no time at all
      turn('user', 500, 'Four.'), // after the stated end of the call
    ]
    const read = utterancesFromTranscript(conversation({ transcript }, { call_duration_secs: 60 }), SESSION)
    expect(read?.rows).toHaveLength(4)
    let previous = 0
    for (const row of read?.rows ?? []) {
      const [start, end] = [Date.parse(row.started_at), Date.parse(row.ended_at)]
      expect(Number.isNaN(start) || Number.isNaN(end)).toBe(false)
      expect(end).toBeGreaterThanOrEqual(start)
      expect(start).toBeGreaterThanOrEqual(previous)
      previous = start
    }
    // The call cannot have ended before its last turn began.
    expect(read?.endedAt).toBe(iso(500))
  })

  it('ends the session when the call ended', () => {
    expect(utterancesFromTranscript(conversation(), SESSION)?.endedAt).toBe(iso(396))
    // No duration in the record: the last turn's start is the best there is.
    expect(utterancesFromTranscript(conversation({}, { call_duration_secs: null }), SESSION)?.endedAt).toBe(iso(325))
  })

  it('skips entries with nothing said: tool calls, blanks, other roles', () => {
    const transcript = [
      turn('agent', 1, null, { tool_calls: [{ tool_name: 'end_call' }] }),
      turn('user', 2, '   '),
      turn('system', 3, 'A note.'),
      turn('user', 4, '  Hello there.  '),
    ]
    const read = utterancesFromTranscript(conversation({ transcript }), SESSION)
    expect(read?.rows.map((r) => [r.utterance_index, r.text])).toEqual([[0, 'Hello there.']])
    expect(read?.counts).toMatchObject({ emptySkipped: 2, user: 1, assistant: 0 })
  })

  it('returns no rows for a call where nothing was said', () => {
    const read = utterancesFromTranscript(conversation({ transcript: [turn('user', 0, 'Begin.')] }), SESSION)
    expect(read).toMatchObject({ rows: [], endedAt: iso(396) })
    expect(utterancesFromTranscript(conversation({ transcript: undefined }), SESSION)?.rows).toEqual([])
  })

  it('is null without a start time: no row could be dated', () => {
    expect(utterancesFromTranscript(conversation({}, { start_time_unix_secs: undefined }), SESSION)).toBeNull()
    expect(utterancesFromTranscript({ status: 'done', transcript: [] }, SESSION)).toBeNull()
  })
})
