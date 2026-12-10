import type { Connector } from '@etlo/connector-sdk'
import csv from './csv.ts'
import demo from './demo.ts'
import postgres from './postgres/postgres.ts'

export { demoConnector } from './demo.ts'

export const builtInConnectors: Connector[] = [demo, csv, postgres]
