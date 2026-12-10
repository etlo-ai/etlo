import type { LintCase } from './lint-cases.ts'

const rule = 'engine-layer-boundaries'

export const cases: LintCase[] = [
  {
    rule,
    dir: 'packages/engine/src/sources',
    code: "import { MetaDatabase } from '../db/meta/index.ts'",
    says: 'sources/ may import',
    hits: 1,
  },
  {
    rule,
    dir: 'packages/engine/src/sources',
    code: "import type { SyncRun } from '../db/meta/index.ts'",
    says: 'sources/ may import',
    hits: 1,
  },
  {
    rule,
    dir: 'packages/engine/src/sources',
    code: "import { redact } from '../shared/masking.ts'\nimport { run } from '../sync/sync-service.ts'",
    hits: 0,
  },
  {
    rule,
    dir: 'packages/engine/src',
    code: "import { MetaDatabase } from './db/meta/index.ts'",
    hits: 0,
  },
  {
    rule,
    dir: 'packages/engine/src/agent',
    code: "import type { Dashboard } from '../dashboards/shape.ts'",
    hits: 0,
  },
  {
    rule,
    dir: 'packages/engine/src/agent',
    code: "import { save } from '../dashboards/shape.ts'",
    says: 'takes only types from dashboards/',
    hits: 1,
  },
  {
    rule,
    dir: 'packages/engine/src/shared',
    code: "import { MetaDatabase } from '../db/meta/index.ts'",
    says: 'is shared',
    hits: 1,
  },
  {
    rule,
    dir: 'packages/engine/src/connector-side',
    code: "import { guard } from '../shared/net.ts'",
    hits: 0,
  },
  {
    rule,
    dir: 'packages/engine/src/connector-side',
    code: "import { MetaDatabase } from '../db/meta/index.ts'",
    says: 'connector process',
    hits: 1,
  },
  {
    rule,
    dir: 'packages/engine/src/sources',
    ext: 'test.ts',
    code: "import { MetaDatabase } from '../db/meta/index.ts'",
    hits: 0,
  },
]
