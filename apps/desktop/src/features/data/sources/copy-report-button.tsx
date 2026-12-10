import { useMutation } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { toast } from '~/components/ui/toast'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { version as appVersion } from '../../../../package.json'

export function CopyReportButton({ sourceId }: { sourceId: string }) {
  const copy = useMutation({
    mutationFn: async () => {
      const { report } = await client.sources.report(sourceId, appVersion)
      await navigator.clipboard.writeText(report)
    },
    onSuccess: () =>
      toast({
        title: 'Report copied',
        description: 'Secrets are masked. Paste it wherever you report the problem.',
        type: 'success',
      }),
    onError: (error) => reportError(error, 'copy the report'),
  })
  return (
    <Button
      variant="outline"
      size="sm"
      className="shrink-0"
      pending={copy.isPending}
      onClick={() => copy.mutate()}
    >
      Copy report
    </Button>
  )
}
