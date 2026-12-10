import { runConnectorProcess } from '../connector-side/connector-process.ts'
import { allConnectors } from './connectors.ts'

// Bun: a bundle built with `bytecode: true` can't hold a top-level await.
void runConnectorProcess(allConnectors)
