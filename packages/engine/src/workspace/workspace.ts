// oxlint-disable-next-line typescript/triple-slash-reference -- pulls in the *.sql module types for projects (the desktop app) that compile engine sources without its tsconfig
/// <reference path="../text-modules.d.ts" />
import type { Timezone } from '@etlo/calendar'
import { errorMessage, isCommunityId } from '@etlo/connector-sdk'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  type ModelCheck,
  type ModelFile,
  type ModelMetadata,
  type ModelSidecar,
  STAGED_MODEL_PREFIX,
} from '../shared/model-checks.ts'
import { isDerivedMetric, type MetricDef, type MetricFiles } from '../shared/metrics.ts'
import type {
  DashboardDef,
  DashboardFolder,
  ModelDef,
  SourceDef,
  WorkspaceSettings,
} from '../shared/types.ts'
import {
  deleteConnectorScript,
  readConnectorAddedFrom,
  readConnectorScripts,
  readConnectorSpec,
  writeConnectorAddedFrom,
  writeConnectorScripts,
  writeConnectorSpec,
} from './connector-files.ts'
import { normalizeBlocks, readDashboardFile, type UnreadableDashboard } from './dashboard-file.ts'
import { readDashboardFoldersFile, writeDashboardFoldersFile } from './dashboard-folders.ts'
import { deleteMetricFileIn, readMetricEntry, writeMetricFileIn } from './metric-file.ts'
import { readDirNames, WorkspaceFileCache, type DashboardEntry } from './stamped-cache.ts'
import {
  buildSidecarWrite,
  formatModelChecksFile,
  hasSidecarChanges,
  readModelChecksFile,
  type SaveModelSidecarInput,
  type SidecarWrite,
} from './model-checks-file.ts'
import { readProjectContextFile, writeProjectContextFile, type ProjectContext } from './project-context.ts'
import {
  PROJECT_FILE,
  projectFileWithSettings,
  projectFileWithTimezone,
  readProjectSettings,
  readProjectTimezone,
  type ProjectSettings,
  type ProjectSettingsPatch,
  type ProjectTimezone,
} from './project-file.ts'
import { seedDemoWorkspace } from './demo-seed.ts'
import { ID, isFileName, unknownIdError, validateConnectorTestId, validateId } from './workspace-ids.ts'

export { unknownIdError, validateId }
export type { SaveModelSidecarInput }

export interface DashboardFiles {
  dashboards: DashboardDef[]
  unreadable: UnreadableDashboard[]
}

export class Workspace {
  private readonly cache: WorkspaceFileCache

  constructor(readonly root: string) {
    this.cache = new WorkspaceFileCache(root)
  }

  invalidateCaches() {
    this.cache.invalidateAll()
  }

  enableStatCoalescing(windowMs = 250) {
    this.cache.setCoalesceWindowMs(windowMs)
  }

  modelsStamp() {
    return this.cache.modelsStamp()
  }

  metricsStamp() {
    return this.cache.metricsStamp()
  }

  dashboardsStamp() {
    return this.cache.dashboardsStamp()
  }

  lineageStamp() {
    return this.cache.lineageStamp()
  }

  get databasePath() {
    return join(this.root, 'warehouse.duckdb')
  }

  get metadataPath() {
    return join(this.root, 'meta.sqlite')
  }

  get connectorPidsPath() {
    return join(this.root, 'connector-pids')
  }

  private dir(
    name: 'sources' | 'models' | 'metrics' | 'dashboards' | 'connectors' | 'connector-tests' | 'uploads',
  ) {
    return join(this.root, name)
  }

  get uploadsDir() {
    return this.dir('uploads')
  }

  projectFile(kind: 'sources' | 'models' | 'metrics' | 'dashboards', id: string) {
    const extension = kind === 'models' ? '.sql' : '.json'
    return `${kind}/${id}${extension}`
  }

  modelChecksFile(name: string) {
    return `models/${name}.json`
  }

  connectorFolder(id: string) {
    return `connectors/${id}`
  }

  async init(timezone: Timezone) {
    if (!existsSync(this.root)) await mkdir(this.root, { recursive: true, mode: 0o700 })
    const fresh = !existsSync(this.dir('sources'))
    await Promise.all([
      mkdir(this.dir('sources'), { recursive: true }),
      mkdir(this.dir('models'), { recursive: true }),
      mkdir(this.dir('metrics'), { recursive: true }),
      mkdir(this.dir('dashboards'), { recursive: true }),
      mkdir(this.dir('connectors'), { recursive: true }),
      mkdir(this.dir('uploads'), { recursive: true }),
    ])
    if (!fresh) return

    if ((await this.projectTimezone()).kind === 'missing') await this.saveProjectTimezone(timezone)
    await seedDemoWorkspace(this.root)
  }

  private databaseFiles(base = this.databasePath) {
    return [base, `${base}.wal`] as const
  }

  async setAsideDatabase() {
    const aside = `${this.databasePath}.unreadable-${Date.now()}`
    const [file, wal] = this.databaseFiles()
    const [asideFile, asideWal] = this.databaseFiles(aside)
    await rename(file, asideFile)
    if (existsSync(wal)) await rename(wal, asideWal)
    for (const path of this.databaseFiles(aside)) {
      if (existsSync(path)) await chmod(path, 0o600)
    }
    return aside
  }

  async restrictDatabaseAccess() {
    const existing = [
      ...this.databaseFiles(),
      this.metadataPath,
      `${this.metadataPath}-wal`,
      `${this.metadataPath}-shm`,
    ].filter((path) => existsSync(path))
    await Promise.all(existing.map((path) => chmod(path, 0o600)))
  }

  async sources(): Promise<SourceDef[]> {
    const { items } = await this.cache.sources.read(
      this.dir('sources'),
      '.json',
      async (path) => JSON.parse(await readFile(path, 'utf8')) as SourceDef,
    )
    return items
  }

  async source(id: string): Promise<SourceDef | undefined> {
    if (!isFileName(id)) return undefined
    const parsed = await this.cache.sources.readOne(
      join(this.dir('sources'), `${id}.json`),
      `${id}.json`,
      async (path) => JSON.parse(await readFile(path, 'utf8')) as SourceDef,
    )
    return parsed?.id === id ? parsed : undefined
  }

  async saveSource(source: SourceDef) {
    validateId(source.id)
    await writeFile(join(this.dir('sources'), `${source.id}.json`), JSON.stringify(source, null, 2))
    this.cache.sources.invalidate()
  }

  async deleteSource(id: string) {
    validateId(id)
    await rm(join(this.dir('sources'), `${id}.json`), { force: true })
    this.cache.sources.invalidate()
  }

  async models(): Promise<ModelDef[]> {
    const { items } = await this.cache.modelSql.read(
      this.dir('models'),
      '.sql',
      async (path, name) => ({ name: basename(name, '.sql'), sql: await readFile(path, 'utf8') }),
      (name) => !basename(name, '.sql').startsWith(STAGED_MODEL_PREFIX),
    )
    return items
  }

  async modelFiles(): Promise<ModelFile[]> {
    const [models, { items: sidecars }] = await Promise.all([
      this.models(),
      this.cache.modelSidecar.read(this.dir('models'), '.json', async (_path, fileName) => {
        const name = basename(fileName, '.json')
        return { name, sidecar: await this.modelChecks(name) }
      }),
    ])
    const sidecarByName = new Map(sidecars.map((entry) => [entry.name, entry.sidecar]))
    return models.map((model) => ({
      ...model,
      sidecar: sidecarByName.get(model.name) ?? { kind: 'none' },
    }))
  }

  async modelFile(name: string): Promise<ModelFile | undefined> {
    const model = await this.model(name)
    if (!model) return undefined
    return { ...model, sidecar: await this.modelChecks(model.name) }
  }

  async modelChecks(name: string): Promise<ModelSidecar> {
    let text: string | null
    try {
      text = await this.rawModelChecksFile(name)
    } catch (caught) {
      return { kind: 'unreadable', problem: this.unreadableChecksProblem(name, errorMessage(caught)) }
    }
    if (text === null) return { kind: 'none' }
    const read = readModelChecksFile(text)
    if ('checks' in read) {
      return { kind: 'valid', ...read }
    }
    return { kind: 'unreadable', problem: this.unreadableChecksProblem(name, read.wrong) }
  }

  async rawModelChecksFile(name: string): Promise<string | null> {
    if (!isFileName(name)) throw new Error(`${name} is not a model file name in models/`)
    const path = join(this.dir('models'), `${name}.json`)
    await this.refuseSymlink(path, this.modelChecksFile(name), 'read')
    return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }

  async writeRawModelChecksFile(name: string, text: string | null) {
    validateId(name)
    const path = join(this.dir('models'), `${name}.json`)
    await this.refuseSymlink(path, this.modelChecksFile(name), 'write')
    if (text === null) await rm(path, { force: true })
    else await writeFile(path, text)
    this.cache.modelSidecar.invalidate()
  }

  private async refuseSymlink(path: string, label: string, action: 'read' | 'write') {
    const found = await lstat(path).catch(() => null)
    if (!found?.isSymbolicLink()) return
    const advice = action === 'write' ? '; delete it, then save again' : ''
    throw new Error(`${label} is a link, not a file${advice}`)
  }

  private unreadableChecksProblem(name: string, wrong: string) {
    const file = this.modelChecksFile(name)
    return `${file} is not a model checks file this version of Etlo reads: ${wrong}. Fix the file, or undo the change that broke it in History.`
  }

  async model(name: string): Promise<ModelDef | undefined> {
    if (!isFileName(name) || name.startsWith(STAGED_MODEL_PREFIX)) return undefined
    const path = join(this.dir('models'), `${name}.sql`)
    try {
      return { name, sql: await readFile(path, 'utf8') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async saveModel(model: ModelDef, options?: SaveModelSidecarInput) {
    validateId(model.name)
    const sidecar = await this.prepareSidecarWrite(model.name, options)
    const sql = model.sql.endsWith('\n') ? model.sql : `${model.sql}\n`
    await writeFile(join(this.dir('models'), `${model.name}.sql`), sql)
    if (sidecar.kind === 'delete') {
      await this.deleteModelChecks(model.name)
    } else if (sidecar.kind === 'write') {
      await this.writeModelChecks(model.name, sidecar.checks, sidecar.partitionBy, sidecar.metadata)
    }
    this.cache.modelSql.invalidate()
    this.cache.modelSidecar.invalidate()
  }

  private async prepareSidecarWrite(
    name: string,
    options: SaveModelSidecarInput | undefined,
  ): Promise<SidecarWrite> {
    if (!options || !hasSidecarChanges(options)) return { kind: 'keep' }
    await this.refuseSymlink(join(this.dir('models'), `${name}.json`), this.modelChecksFile(name), 'write')
    const current = await this.modelChecks(name)
    return buildSidecarWrite(options, current.kind === 'valid' ? current : undefined)
  }

  async deleteModelChecks(name: string) {
    validateId(name)
    await rm(join(this.dir('models'), `${name}.json`), { force: true })
    this.cache.modelSidecar.invalidate()
  }

  async deleteModelSql(name: string) {
    validateId(name)
    await rm(join(this.dir('models'), `${name}.sql`), { force: true })
    this.cache.modelSql.invalidate()
  }

  private async writeModelChecks(
    name: string,
    checks: readonly ModelCheck[],
    partitionBy?: string,
    metadata: ModelMetadata = {},
  ) {
    const path = join(this.dir('models'), `${name}.json`)
    await this.refuseSymlink(path, this.modelChecksFile(name), 'write')
    await writeFile(path, formatModelChecksFile(checks, partitionBy, metadata))
    this.cache.modelSidecar.invalidate()
  }

  async deleteModel(name: string) {
    validateId(name)
    await Promise.all([
      rm(join(this.dir('models'), `${name}.sql`), { force: true }),
      rm(join(this.dir('models'), `${name}.json`), { force: true }),
    ])
    this.cache.modelSql.invalidate()
    this.cache.modelSidecar.invalidate()
  }

  async metricFiles(): Promise<MetricFiles> {
    const { items } = await this.cache.metrics.read(this.dir('metrics'), '.json', (path) =>
      readMetricEntry(path),
    )
    const files: MetricFiles = { metrics: [], unreadable: [] }
    for (const entry of items) {
      if ('metric' in entry) files.metrics.push(entry.metric)
      else files.unreadable.push(entry)
    }
    return files
  }

  async metrics(): Promise<MetricDef[]> {
    return (await this.metricFiles()).metrics
  }

  async metric(id: string): Promise<MetricDef | undefined> {
    if (!isFileName(id)) return undefined
    const entry = await this.cache.metrics.readOne(
      join(this.dir('metrics'), `${id}.json`),
      `${id}.json`,
      (path) => readMetricEntry(path),
    )
    if (entry === undefined) return undefined
    if ('metric' in entry) return entry.metric
    throw new Error(entry.problem)
  }

  async saveMetric(metric: MetricDef): Promise<MetricDef> {
    validateId(metric.id)
    if (isDerivedMetric(metric)) {
      for (const legId of Object.values(metric.metrics)) validateId(legId)
    } else {
      validateId(metric.model)
    }
    const saved = await writeMetricFileIn(this.dir('metrics'), metric)
    this.cache.metrics.invalidate()
    return saved
  }

  async deleteMetric(id: string) {
    validateId(id)
    await deleteMetricFileIn(this.dir('metrics'), id)
    this.cache.metrics.invalidate()
  }

  private async readDashboardEntry(path: string, fileName: string): Promise<DashboardEntry> {
    const id = basename(fileName, '.json')
    const read = readDashboardFile(await readFile(path, 'utf8'))
    if ('dashboard' in read && read.dashboard.id === id) return { dashboard: read.dashboard }
    if ('dashboard' in read) {
      const wrong = `its id is "${read.dashboard.id}", not "${id}" (rename the file to ${read.dashboard.id}.json or change its id to "${id}")`
      return { unreadable: { id, problem: this.unreadableProblem(id, wrong) } }
    }
    return { unreadable: { id, problem: this.unreadableProblem(id, read.wrong) } }
  }

  async dashboardFiles(): Promise<DashboardFiles> {
    const { items } = await this.cache.dashboards.read(this.dir('dashboards'), '.json', (path, fileName) =>
      this.readDashboardEntry(path, fileName),
    )
    const files: DashboardFiles = { dashboards: [], unreadable: [] }
    for (const entry of items) {
      if ('dashboard' in entry) files.dashboards.push(entry.dashboard)
      else files.unreadable.push(entry.unreadable)
    }
    return files
  }

  async dashboards(): Promise<DashboardDef[]> {
    const { dashboards } = await this.dashboardFiles()
    return dashboards
  }

  async dashboard(id: string): Promise<DashboardDef | undefined> {
    if (!isFileName(id)) return undefined
    const entry = await this.cache.dashboards.readOne(
      join(this.dir('dashboards'), `${id}.json`),
      `${id}.json`,
      (path, fileName) => this.readDashboardEntry(path, fileName),
    )
    if (entry === undefined) return undefined
    if ('dashboard' in entry) return entry.dashboard
    throw new Error(entry.unreadable.problem)
  }

  private unreadableProblem(id: string, wrong: string) {
    const file = this.projectFile('dashboards', id)
    return `${file} is not a dashboard this version of Etlo reads: ${wrong}. Fix the file, or undo the change that broke it in History.`
  }

  async saveDashboard(dashboard: DashboardDef) {
    validateId(dashboard.id)
    const normalized = normalizeBlocks(dashboard)
    await writeFile(join(this.dir('dashboards'), `${dashboard.id}.json`), JSON.stringify(normalized, null, 2))
    this.cache.dashboards.invalidate()
    return normalized
  }

  async deleteDashboard(id: string) {
    validateId(id)
    await rm(join(this.dir('dashboards'), `${id}.json`), { force: true })
    this.cache.dashboards.invalidate()
  }

  connectorSpec(id: string): Promise<{ id: string; spec: unknown } | null> {
    if (!isFileName(id)) return Promise.resolve(null)
    const dir = this.dir('connectors')
    return this.cache.readConnectorSpec(dir, id, () => readConnectorSpec(dir, id))
  }

  async connectorSpecs() {
    const ids = await readDirNames(this.dir('connectors'))
    return (await Promise.all(ids.sort().map((id) => this.connectorSpec(id)))).filter((s) => s !== null)
  }

  async saveConnectorSpec(id: string, spec: unknown) {
    validateId(id)
    await writeConnectorSpec(this.dir('connectors'), id, spec)
    this.cache.connectorSpecs.invalidate()
  }

  connectorScripts(id: string, files: readonly string[]): Promise<Record<string, string>> {
    return readConnectorScripts(this.dir('connectors'), id, files)
  }

  saveConnectorScripts(id: string, scripts: Record<string, string>) {
    validateId(id)
    return writeConnectorScripts(this.dir('connectors'), id, scripts)
  }

  removeConnectorScript(id: string, file: string) {
    validateId(id)
    return deleteConnectorScript(this.dir('connectors'), id, file)
  }

  addedFrom(id: string): Promise<unknown> {
    return readConnectorAddedFrom(this.dir('connectors'), id)
  }

  saveAddedFrom(id: string, from: unknown) {
    validateId(id)
    return writeConnectorAddedFrom(this.dir('connectors'), id, from)
  }

  async deleteConnector(id: string) {
    validateId(id)
    await rm(join(this.dir('connectors'), id), { recursive: true, force: true })
  }

  async connectorTestConfig(id: string): Promise<Record<string, unknown>> {
    if (!isCommunityId(id) && !ID.test(id)) return {}
    try {
      return JSON.parse(await readFile(this.connectorTestFile(id), 'utf8'))
    } catch {
      return {}
    }
  }

  async saveConnectorTestConfig(id: string, config: Record<string, unknown>) {
    validateConnectorTestId(id)
    const file = this.connectorTestFile(id)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(config, null, 2))
  }

  async deleteConnectorTestConfig(id: string) {
    validateConnectorTestId(id)
    await rm(this.connectorTestFile(id), { force: true })
  }

  private connectorTestFile(id: string) {
    return join(this.dir('connector-tests'), `${id}.json`)
  }

  async projectTimezone(): Promise<ProjectTimezone> {
    return this.cache.projectTimezone.read(join(this.root, PROJECT_FILE), async () =>
      readProjectTimezone(await this.projectFileText()),
    )
  }

  async projectSettings(): Promise<ProjectSettings> {
    return this.cache.projectSettings.read(join(this.root, PROJECT_FILE), async () =>
      readProjectSettings(await this.projectFileText()),
    )
  }

  async saveProjectTimezone(timezone: Timezone) {
    await writeFile(
      join(this.root, PROJECT_FILE),
      projectFileWithTimezone(await this.projectFileText(), timezone),
    )
    this.cache.invalidateProjectFile()
  }

  async saveProjectSettings(patch: ProjectSettingsPatch): Promise<ProjectSettings> {
    const text = projectFileWithSettings(await this.projectFileText(), patch)
    await writeFile(join(this.root, PROJECT_FILE), text)
    this.cache.invalidateProjectFile()
    return readProjectSettings(text)
  }

  dashboardFolders(): Promise<DashboardFolder[]> {
    return this.cache.dashboardFolders.read(join(this.root, PROJECT_FILE), () =>
      readDashboardFoldersFile(this.root),
    )
  }

  async saveDashboardFolders(folders: readonly DashboardFolder[]): Promise<DashboardFolder[]> {
    const saved = await writeDashboardFoldersFile(this.root, folders)
    this.cache.invalidateProjectFile()
    return saved
  }

  private projectFileText() {
    return readFile(join(this.root, PROJECT_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }

  projectContext(): Promise<ProjectContext> {
    return readProjectContextFile(this.root)
  }

  saveProjectContext(markdown: string): Promise<ProjectContext> {
    return writeProjectContextFile(this.root, markdown)
  }

  async settings(): Promise<WorkspaceSettings> {
    try {
      return JSON.parse(await readFile(join(this.root, 'settings.json'), 'utf8'))
    } catch {
      return {}
    }
  }

  async saveSettings(settings: WorkspaceSettings) {
    await writeFile(join(this.root, 'settings.json'), JSON.stringify(settings, null, 2))
  }
}
