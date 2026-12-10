import { argv } from 'node:process'

// ADR 0002
if (argv[2] === 'connector') {
  const { runConnectorProcess } = await import('../connector-side/connector-process.ts')
  await runConnectorProcess()
} else if (argv[2] === 'connector-pool') {
  const { runPooledConnectorProcess } = await import('../connector-side/pooled-connector-process.ts')
  runPooledConnectorProcess()
} else if (argv[2] === 'mcp-proxy') {
  await import('./mcp-proxy.ts')
} else {
  await import('./engine-process.ts')
}
