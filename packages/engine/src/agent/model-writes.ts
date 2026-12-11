import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import {
  modelChecksListSchema,
  modelDescriptionSchema,
  modelDimensionsSchema,
  modelNotesSchema,
  partitionBySchema,
} from '../workspace/model-checks-file.ts'

type WithValueChanges = <T extends object>(
  engine: Engine,
  principal: Principal,
  result: T,
) => Promise<T & Record<string, unknown>>

const batchModelEntrySchema = z.object({
  name: z.string(),
  sql: z.string(),
  checks: z.array(z.unknown()).nullable().optional(),
  partitionBy: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  timeColumn: z.string().nullable().optional(),
  dimensions: z.record(z.string(), z.unknown()).nullable().optional(),
  notes: z.string().nullable().optional(),
})

type SaveModelBatchEntry = Parameters<Engine['saveModels']>[1][number]

function parseBatchEntry(entry: z.infer<typeof batchModelEntrySchema>): SaveModelBatchEntry {
  const out: SaveModelBatchEntry = { name: entry.name, sql: entry.sql }
  if (entry.checks !== undefined) out.checks = modelChecksListSchema.nullable().parse(entry.checks)
  if (entry.partitionBy !== undefined) out.partitionBy = partitionBySchema.nullable().parse(entry.partitionBy)
  if (entry.description !== undefined) {
    out.description = modelDescriptionSchema.nullable().parse(entry.description)
  }
  if (entry.timeColumn !== undefined) out.timeColumn = partitionBySchema.nullable().parse(entry.timeColumn)
  if (entry.dimensions !== undefined) {
    out.dimensions = modelDimensionsSchema.nullable().parse(entry.dimensions)
  }
  if (entry.notes !== undefined) out.notes = modelNotesSchema.nullable().parse(entry.notes)
  return out
}

export function saveModelsTool(engine: Engine, principal: Principal, withValueChanges: WithValueChanges) {
  const inTurn = { changes: engine.turnChanges }
  return tool({
    description:
      'Atomically create or replace multiple models in one DAG build pass (same fields as save_model). Use when editing upstream and downstream models together.',
    inputSchema: z.object({
      models: z.array(batchModelEntrySchema).min(1).max(20),
    }),
    execute: async ({ models }) => {
      const entries = models.map(parseBatchEntry)
      const saved = await engine.saveModels(principal, entries, inTurn)
      const cost = engine.turnSaveCost(principal, saved.work)
      const [reported, lintGroups] = await Promise.all([
        withValueChanges(engine, principal, { models: saved.result }),
        Promise.all(
          saved.result.map((res, idx) => {
            const entry = entries[idx]
            if (!entry) return Promise.resolve([])
            return engine.lintModelSql(principal, {
              name: entry.name,
              sql: entry.sql,
              builtRows: res.rows,
              partitionBy: res.partitionBy,
            })
          }),
        ),
      ])
      const lintWarnings = lintGroups.flat()
      return {
        ...reported,
        cost,
        ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
      }
    },
  })
}
