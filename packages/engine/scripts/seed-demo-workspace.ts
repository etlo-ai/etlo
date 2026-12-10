import { seedDemoWorkspace } from '../src/testing/harness.ts'

const dir = process.argv[2]
if (!dir) throw new Error('Pass the directory to seed the demo workspace into.')
await seedDemoWorkspace(dir)
