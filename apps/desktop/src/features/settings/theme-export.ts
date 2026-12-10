interface ExportToast {
  title: string
  type: 'success'
}

export const exportToast = ({ written, name }: { written: boolean; name: string }): ExportToast | undefined =>
  written ? { title: `Exported ${name}`, type: 'success' } : undefined
