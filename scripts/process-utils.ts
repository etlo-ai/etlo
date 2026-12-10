export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function resolveGitCommonDir(): string | undefined {
  const git = Bun.spawnSync(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  return git.exitCode === 0 ? git.stdout.toString().trim() : undefined
}
