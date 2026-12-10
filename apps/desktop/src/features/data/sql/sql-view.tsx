import { BackButton } from '~/components/back-button'
import {
  PageHeader,
  PageHeaderLeading,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { SqlEditor } from '~/features/data/sql/sql-editor'
import { sqlEditorReducer, sqlEditorState } from '~/features/data/sql/sql-editor-reducer'
import { useEffectStore, useStore } from '~/lib/effect-store'

export function SqlView({ sql, backTo, onBack }: { sql: string; backTo: string; onBack: () => void }) {
  const store = useEffectStore(sqlEditorReducer, () => sqlEditorState(sql), {})
  const editor = useStore(store)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader>
        <PageHeaderLeading hasBack>
          <BackButton to={backTo} onClick={onBack} />
          <PageHeaderTitle>SQL editor</PageHeaderTitle>
          <PageHeaderSubtitle className="hidden sm:inline">
            Read-only query over your tables and models
          </PageHeaderSubtitle>
        </PageHeaderLeading>
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        <SqlEditor state={editor} dispatch={store.dispatch} />
      </div>
    </div>
  )
}
