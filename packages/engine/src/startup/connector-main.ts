import { argv } from 'node:process'

if (argv[2] === 'pooled') {
  const { runPooledConnectorProcess } = await import('../connector-side/pooled-connector-process.ts')
  runPooledConnectorProcess()
} else {
  const { runConnectorProcess } = await import('../connector-side/connector-process.ts')
  await runConnectorProcess()
}
