import { argv, env, exit } from 'node:process'
import { errorMessage } from '@etlo/connector-sdk'
import { runStdioProxy, stdioProxySettings } from '../mcp/stdio-proxy.ts'

// MCP: stdout carries protocol frames only, so every word for a person goes to stderr.
let settings: ReturnType<typeof stdioProxySettings>
try {
  settings = stdioProxySettings(argv.slice(3), env)
} catch (error) {
  console.error(`etlo-engine mcp-proxy: ${errorMessage(error)}`)
  exit(2)
}
if (settings.credential.kind === 'unusable') {
  console.error(`etlo-engine mcp-proxy: ${settings.credential.problem}`)
}
await runStdioProxy(settings)
exit(0)
