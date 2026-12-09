import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Connection } from '../../api/claude'
import type { SerializedBoard, SerializedNode } from '../../types/board'
import { connectionIdentityKey } from '../../utils/connectionIdentity'
import { persistence } from '../index'
import { syncBoardToSupabase } from '../syncBoard'
import { createTestUser, hasServiceRole, type TestUser } from './setup'

/**
 * Migration 047: the edge UPDATE branch of replace_board_contents skips an
 * edge whose data and label already match, so a save that only moves a node
 * no longer rewrites (and re-dates) every edge on the board. Every save here
 * goes through the real client path (syncBoardToSupabase).
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function textNode(id: string, x: number): SerializedNode {
  return { id, type: 'textCard', position: { x, y: 0 }, data: { text: `node ${id}` } }
}

function connection(from: string, to: string, label: string, strength = 0.5): Connection {
  return { from, to, mode: 'weave', label, explanation: '', type: 'related', strength, surprise: 0.5 }
}

describe.skipIf(!hasServiceRole())('replace_board_contents edge skip (047, integration)', () => {
  let user: TestUser
  const now = new Date().toISOString()
  const board: SerializedBoard = {
    id: crypto.randomUUID(),
    name: `__persistence_test_edge_skip_${Date.now()}__`,
    nodes: [textNode('5', 0), textNode('7', 100), textNode('9', 200)],
    connections: [connection('5', '7', 'first'), connection('7', '9', 'second')],
    nodeIdCounter: 10,
    createdAt: now,
    updatedAt: now,
  }
  const key57 = connectionIdentityKey({ from: '5', to: '7', mode: 'weave' })
  const key79 = connectionIdentityKey({ from: '7', to: '9', mode: 'weave' })
  let ids: Map<string, string>

  async function rows() {
    const list = await persistence.edges.listByBoard(board.id)
    return new Map(list.map((r) => [r.id, r]))
  }

  beforeAll(async () => {
    user = await createTestUser('edge-skip')
    ids = await syncBoardToSupabase(user.userId, board)
  })

  afterAll(async () => {
    await persistence.boards.delete(board.id).catch(() => {})
    await user.cleanup()
  })

  it('an identical save and a node-only move leave every edge untouched', async () => {
    const before = await rows()
    expect(before.size).toBe(2)

    await sleep(1100)
    const sameIds = await syncBoardToSupabase(user.userId, board)
    const moved = { ...board, nodes: [textNode('5', 50), board.nodes[1], board.nodes[2]] }
    const movedIds = await syncBoardToSupabase(user.userId, moved)

    // A skipped edge is still resolved and returned with its id.
    for (const result of [sameIds, movedIds]) {
      expect(result.get(key57)).toBe(ids.get(key57))
      expect(result.get(key79)).toBe(ids.get(key79))
    }
    const after = await rows()
    expect(after.size).toBe(2)
    for (const [id, row] of before) {
      expect(after.get(id)?.updated_at, `edge ${id}`).toBe(row.updated_at)
    }
  })

  it('a changed label or data updates that edge only', async () => {
    const before = await rows()
    const id57 = ids.get(key57) as string
    const id79 = ids.get(key79) as string

    await sleep(1100)
    await syncBoardToSupabase(user.userId, {
      ...board,
      connections: [connection('5', '7', 'relabelled'), board.connections[1]],
    })
    const relabelled = await rows()
    expect(relabelled.get(id57)?.relationship_label).toBe('relabelled')
    expect(relabelled.get(id57)?.updated_at).not.toBe(before.get(id57)?.updated_at)
    expect(relabelled.get(id79)?.updated_at).toBe(before.get(id79)?.updated_at)

    await sleep(1100)
    await syncBoardToSupabase(user.userId, {
      ...board,
      connections: [connection('5', '7', 'relabelled'), connection('7', '9', 'second', 0.9)],
    })
    const restrengthened = await rows()
    expect((restrengthened.get(id79)?.data as Record<string, unknown>).strength).toBe(0.9)
    expect(restrengthened.get(id79)?.updated_at).not.toBe(before.get(id79)?.updated_at)
    expect(restrengthened.get(id57)?.updated_at).toBe(relabelled.get(id57)?.updated_at)
  })

  it('an edge left out of the save is still pruned', async () => {
    await syncBoardToSupabase(user.userId, {
      ...board,
      connections: [connection('5', '7', 'relabelled')],
    })
    const after = await rows()
    expect([...after.keys()]).toEqual([ids.get(key57)])
  })
})
