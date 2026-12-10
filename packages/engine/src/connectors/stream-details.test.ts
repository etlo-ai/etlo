import { describe, expect, test } from 'bun:test'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import { streamDetailsByName } from './stream-details.ts'

describe('streamDetailsByName', () => {
  test('derives landed columns, flattened nested objects, roles, descriptions, and child tables', () => {
    const parsed = parseConnectorSpec({
      id: 'cards',
      name: 'Cards',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      streams: [
        {
          name: 'card',
          path: '/cards',
          records: 'data',
          primaryKey: ['id'],
          incremental: {
            cursorField: 'updatedAt',
            param: 'since',
            cursorFormat: 'iso',
          },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique card identifier' },
              updatedAt: { type: ['string', 'null'], format: 'date-time' },
              prices: {
                type: 'object',
                singular: 'price',
                properties: {
                  usd: { type: ['number', 'null'], description: 'USD market price' },
                },
              },
              artist_ids: {
                type: 'array',
                singular: 'artist_id',
                description: 'Artist identifiers',
                items: { type: 'string' },
              },
              card_faces: {
                type: 'array',
                singular: 'card_face',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Face title' },
                    manaCost: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))

    const details = streamDetailsByName(parsed.spec, parsed.facts)
    expect(details.card).toEqual({
      cursorColumn: 'updated_at',
      columns: [
        { name: 'id', type: 'VARCHAR', role: 'pk', description: 'Unique card identifier' },
        { name: 'updated_at', type: 'TIMESTAMP', role: 'cursor', description: null },
        { name: 'price_usd', type: 'DOUBLE', role: null, description: 'USD market price' },
      ],
      childTables: [
        {
          name: 'card_artist_id',
          parentKey: ['card_id'],
          columns: [
            { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
            { name: 'value', type: 'VARCHAR', role: null, description: 'Artist identifiers' },
          ],
        },
        {
          name: 'card_card_face',
          parentKey: ['card_id'],
          columns: [
            { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
            { name: 'name', type: 'VARCHAR', role: null, description: 'Face title' },
            { name: 'mana_cost', type: 'VARCHAR', role: null, description: null },
          ],
        },
      ],
    })
  })

  test('includes partition key columns as primary keys in landed columns', () => {
    const parsed = parseConnectorSpec({
      id: 'helpdesk',
      name: 'Helpdesk',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      config: [{ key: 'queues', label: 'Queues', type: 'list', required: true }],
      streams: [
        {
          name: 'tickets',
          path: '/tickets',
          records: 'tickets',
          primaryKey: ['id'],
          partition: { type: 'list', name: 'queue', config: 'queues' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              subject: { type: 'string' },
            },
          },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))

    const details = streamDetailsByName(parsed.spec, parsed.facts)
    expect(details.tickets?.columns).toEqual([
      { name: 'queue', type: 'VARCHAR', role: 'pk', description: null },
      { name: 'id', type: 'BIGINT', role: 'pk', description: null },
      { name: 'subject', type: 'VARCHAR', role: null, description: null },
    ])
  })
})
