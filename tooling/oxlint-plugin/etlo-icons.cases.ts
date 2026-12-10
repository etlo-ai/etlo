import type { LintCase } from './lint-cases.ts'

export const cases: LintCase[] = [
  {
    rule: 'etlo-icons',
    code: "import { PlusIcon, EllipsisIcon } from 'lucide-react'",
    hits: 0,
  },
  {
    rule: 'etlo-icons',
    code: "import { TableIcon, DataIcon } from '~/components/icons'",
    hits: 0,
  },
  {
    rule: 'etlo-icons',
    code: "import { TableIcon } from 'lucide-react'",
    says: '~/components/icons',
    hits: 1,
  },
  {
    rule: 'etlo-icons',
    code: "import { DatabaseIcon, TriangleAlertIcon } from 'lucide-react'",
    says: '~/components/icons',
    hits: 2,
  },
  {
    rule: 'etlo-icons',
    code: "import { CopyIcon, DownloadIcon, ImageIcon, Maximize2Icon } from 'lucide-react'",
    says: '~/components/icons',
    hits: 4,
  },
  {
    rule: 'etlo-icons',
    code: "import { MoreHorizontalIcon } from 'lucide-react'",
    says: 'EllipsisIcon',
    hits: 1,
  },
]
