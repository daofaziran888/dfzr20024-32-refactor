/**
 * 工作台共享取数规则：古籍登记与修复工序两个页面都从这里取数。
 *
 * 关键约定：
 * - 记录编号（id）是唯一稳定标识；行选择、跨页续取和独立核验都只认编号，
 *   绝不按当前列表中的位置（例如“第 200 项”）重新认领。
 * - 翻页使用 `after` 游标而不是页码偏移，确认动作导致记录状态变化时，
 *   后续页不会重复或遗漏。
 * - 每页结果先按 id 去重合并，迟到的古籍结果不会生成相同编号的第二行。
 * - 查询可以只完成一部分；调用方拿到 `complete: false` 的快照后仍可继续
 *   或重试，不会丢掉已经选定的记录。
 * - 动作提交带稳定 requestId；查询重试不会再次执行已经提交的确认动作。
 */
import type { ActionResult, EntryRow, PageResult } from './types'
import { request } from '@/api/client'

export const DEFAULT_PAGE_SIZE = 200

export type FilterValues = Record<string, string>

export type EntrySnapshot = {
  moduleKey: string
  items: EntryRow[]
  /** 完整取完时等于 items.length；未取完时是后端报告的筛选后总数。 */
  total: number
  page: number
  size: number
  /** 整份翻页列表是否已经取完。 */
  complete: boolean
  /** 取数失败时保留已经拿到的行，并给出可读原因。 */
  error?: string
  cancelled?: boolean
  /** 下一次续取应使用的记录编号游标。 */
  cursor: number | null
  /** 下一页页码，兼容不支持游标的服务端。 */
  nextPage: number
  pages: number
  filters: FilterValues
}

export type LoadEntriesOptions = {
  pageSize?: number
  retries?: number
  signal?: AbortSignal
  /** 每成功读取一页就回调一次，便于页面渐进展示并保留已选行。 */
  onSnapshot?: (snapshot: EntrySnapshot) => void
  /** 从某个记录编号之后续取，用于失败后接续。 */
  startCursor?: number | null
  /** 续取时从哪里开始翻页（服务端若不支持游标，仍可按页码继续）。 */
  startPage?: number
  initialItems?: EntryRow[]
  initialTotal?: number
}

export type VerifyEntryResult =
  | { state: 'found'; entry: EntryRow }
  | { state: 'missing' }
  | { state: 'error'; error: string }

export type SelectionCheckState = 'verified' | 'ready' | 'waiting' | 'missing'

export type SelectionCheck = {
  id: number
  state: SelectionCheckState
  entry: EntryRow | null
  /** 是否已经通过单条记录接口独立核验。 */
  independentlyVerified: boolean
  listComplete: boolean
  message: string
  canProceed: boolean
}

export type WorkbenchSelection = {
  moduleKey: string
  id: number
  row: EntryRow
  status: string
  /** 选定当时的筛选条件，便于在另一页重新整理登记查询结果。 */
  filters: FilterValues
  selectedAt: string
}

export type PendingAction = {
  requestId: string
  moduleKey: string
  entryId: number
  action: string
  state: 'pending' | 'done' | 'failed'
  receipt?: ActionResult
  message?: string
}

export type ActionReceipt = ActionResult & {
  requestId: string
  moduleKey: string
  entryId: number
  action: string
  at: string
}

/* -------------------------------------------------------------------------- */
/* 编号与筛选                                                                  */
/* -------------------------------------------------------------------------- */

/** 只接受正整数记录编号；返回 null 表示这行不能参与选择或动作。 */
export function entryId(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/** 用编号找到真实记录行，不做任何下标回退。 */
export function findRowById(rows: readonly EntryRow[], id: number): EntryRow | undefined {
  return rows.find((row) => entryId(row.id) === id)
}

/** 去掉空白筛选值，保留原有模糊筛选字段与大小写语义。 */
export function normalizeFilters(filters: FilterValues = {}): FilterValues {
  const normalized: FilterValues = {}
  for (const [field, value] of Object.entries(filters)) {
    if (typeof value !== 'string') continue
    if (!value.trim()) continue
    normalized[field] = value
  }
  return normalized
}

export function filterSignature(moduleKey: string, filters: FilterValues = {}): string {
  const normalized = normalizeFilters(filters)
  return `${moduleKey}?${Object.keys(normalized)
    .sort()
    .map((field) => `${field}=${normalized[field]}`)
    .join('&')}`
}

/**
 * 按记录编号合并行：同一编号只保留一行，后来的数据覆盖先前快照。
 * 没有有效编号的行不进入结果，确保页面行始终对应真实模块记录。
 */
export function mergeEntryRows(rows: readonly EntryRow[]): EntryRow[] {
  const byId = new Map<number, EntryRow>()
  for (const row of rows) {
    const id = entryId(row?.id)
    if (id === null) continue
    byId.set(id, { ...row, id })
  }
  return [...byId.values()].sort((left, right) => Number(left.id) - Number(right.id))
}

function buildQuery(
  filters: FilterValues,
  pageSize: number,
  page: number,
  cursor: number | null,
): URLSearchParams {
  const query = new URLSearchParams(normalizeFilters(filters))
  query.set('size', String(pageSize))
  query.set('page', String(page))
  if (cursor !== null) query.set('after', String(cursor))
  return query
}

function snapshotOf(
  moduleKey: string,
  items: EntryRow[],
  total: number,
  page: number,
  pageSize: number,
  complete: boolean,
  cursor: number | null,
  pages: number,
  filters: FilterValues,
  error?: string,
): EntrySnapshot {
  const merged = mergeEntryRows(items)
  return {
    moduleKey,
    items: merged,
    total: complete ? merged.length : Math.max(total, merged.length),
    page,
    size: pageSize,
    complete,
    error,
    cursor,
    nextPage: page,
    pages,
    filters: { ...filters },
  }
}

/* -------------------------------------------------------------------------- */
/* 翻页取数                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 读取一个模块的全部（或可取得的）记录。
 *
 * 第一页按页码取得，后续页使用上一页最后一条记录的编号作为 `after` 游标。
 * 这样即使另一位馆员在翻页过程中确认了前面的记录，后面的页也不会因偏移
 * 漂移而重复或漏掉仍需办理的记录。
 */
export async function loadModuleEntries(
  moduleKey: string,
  filters: FilterValues = {},
  options: LoadEntriesOptions = {},
): Promise<EntrySnapshot> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
  const retries = Math.max(0, options.retries ?? 1)
  const normalizedFilters = normalizeFilters(filters)
  const items: EntryRow[] = mergeEntryRows(options.initialItems ?? [])
  const seen = new Set(items.map((row) => Number(row.id)))
  let cursor = options.startCursor ?? (items.length ? Math.max(...items.map((row) => Number(row.id))) : null)
  let total = options.initialTotal ?? items.length
  let pages = 0
  let page = 1
  let complete = false
  let error: string | undefined

  const makeSnapshot = (done: boolean, cancelled = false): EntrySnapshot => {
    const snapshot = snapshotOf(
      moduleKey, items, total, page, pageSize, done, cursor, pages,
      normalizedFilters, error,
    )
    if (cancelled) snapshot.cancelled = true
    return snapshot
  }

  try {
    for (;;) {
      if (options.signal?.aborted) {
        const snapshot = makeSnapshot(false, true)
        options.onSnapshot?.(snapshot)
        return snapshot
      }

      const query = buildQuery(normalizedFilters, pageSize, cursor === null ? 1 : page, cursor)
      let payload: PageResult | null = null
      let lastError = '业务数据读取失败'

      for (let attempt = 0; attempt <= retries; attempt++) {
        if (options.signal?.aborted) break
        try {
          const response = await request(`/api/${moduleKey}?${query}`, {
            signal: options.signal,
          })
          if (!response.ok) {
            lastError = `业务数据读取失败（HTTP ${response.status}）`
            continue
          }
          payload = await response.json() as PageResult
          lastError = ''
          break
        } catch (failure) {
          lastError = failure instanceof Error ? failure.message : '业务数据读取失败'
        }
      }

      if (!payload) {
        if (options.signal?.aborted) {
          const snapshot = makeSnapshot(false, true)
          options.onSnapshot?.(snapshot)
          return snapshot
        }
        error = lastError || '业务数据读取失败'
        break
      }

      pages += 1
      total = payload.total

      // 只接收编号大于当前游标的记录，旧服务端忽略游标时也不会重复。
      const incoming = (payload.items ?? []).filter((row) => {
        const id = entryId(row?.id)
        return id !== null && (cursor === null || id > cursor) && !seen.has(id)
      })
      for (const row of incoming) {
        const id = Number(row.id)
        seen.add(id)
        items.push({ ...row, id })
      }

      const freshCount = incoming.length
      const pageLength = (payload.items ?? []).length

      if (freshCount > 0) {
        cursor = Math.max(...items.map((row) => Number(row.id)))
      }

      const snapshot = makeSnapshot(false)
      options.onSnapshot?.(snapshot)

      // 短页就是最后一页；整页但没有新增记录则说明游标没有推进，
      // 保留已取到的行并报告错误，交由馆员重试续取。
      if (pageLength < pageSize) {
        complete = true
        break
      }
      if (freshCount === 0) {
        error = '翻页没有取得新的记录，请重试续取'
        break
      }
      page += 1
    }
  } catch (failure) {
    error = failure instanceof Error ? failure.message : '业务数据读取失败'
  }

  if (complete) {
    error = undefined
    total = items.length
  } else if (pages === 0 && !error) {
    error = '业务数据读取失败'
  }
  const finalSnapshot = makeSnapshot(complete)
  options.onSnapshot?.(finalSnapshot)
  return finalSnapshot
}

/** 单条记录独立核验：不依赖当前列表是否完整或选中的位置。 */
export async function verifyEntry(
  moduleKey: string,
  id: number,
): Promise<VerifyEntryResult> {
  if (entryId(id) === null) return { state: 'missing' }
  try {
    const response = await request(`/api/${moduleKey}/${id}`)
    if (response.status === 404) return { state: 'missing' }
    if (!response.ok) {
      return { state: 'error', error: `记录核验失败（HTTP ${response.status}）` }
    }
    const entry = await response.json() as EntryRow
    if (entryId(entry?.id) !== id) {
      return { state: 'error', error: '核验返回的记录编号与所选编号不一致' }
    }
    return { state: 'found', entry: { ...entry, id } }
  } catch (failure) {
    return {
      state: 'error',
      error: failure instanceof Error ? failure.message : '记录核验请求失败',
    }
  }
}

/** 用已取到的列表快照判断选中记录能否直接办理，或需要等待查询恢复。 */
export async function checkSelection(
  moduleKey: string,
  selection: WorkbenchSelection,
  snapshot: EntrySnapshot | null,
  options: { verify?: boolean } = {},
): Promise<SelectionCheck> {
  const id = selection.id
  const listComplete = Boolean(snapshot?.complete)
  const listRow = snapshot ? findRowById(snapshot.items, id) : undefined
  const verification = options.verify === false
    ? null
    : await verifyEntry(moduleKey, id)

  if (verification?.state === 'found') {
    return {
      id,
      state: 'verified',
      entry: verification.entry,
      independentlyVerified: true,
      listComplete,
      canProceed: true,
      message: `已按编号 ${id} 独立核验，可直接办理该册工序`,
    }
  }

  if (verification?.state === 'missing') {
    return {
      id,
      state: 'missing',
      entry: null,
      independentlyVerified: false,
      listComplete,
      canProceed: false,
      message: `编号 ${id} 的记录已不存在，不能办理该册工序`,
    }
  }

  if (listRow) {
    if (listComplete) {
      return {
        id,
        state: 'ready',
        entry: listRow,
        independentlyVerified: false,
        listComplete: true,
        canProceed: true,
        message: `完整登记查询已确认编号 ${id} 的馆藏，可直接办理该册工序`,
      }
    }
    return {
      id,
      state: 'waiting',
      entry: listRow,
      independentlyVerified: false,
      listComplete: false,
      canProceed: false,
      message: `编号 ${id} 已按原选保留，但本次登记查询尚未完整，请恢复查询后接续办理`,
    }
  }

  return {
    id,
    state: 'waiting',
    entry: null,
    independentlyVerified: false,
    listComplete,
    canProceed: false,
    message: `编号 ${id} 暂时无法独立核验，请等待本次不完整查询恢复后接续`,
  }
}

/** 向后兼容的整份列表读取：接口返回形状保持 `{ items, total, page, size }`。 */
export async function listAllEntries(
  moduleKey: string,
  filters: FilterValues = {},
  options: LoadEntriesOptions = {},
): Promise<PageResult> {
  const snapshot = await loadModuleEntries(moduleKey, filters, options)
  if (!snapshot.complete && snapshot.error) throw new Error(snapshot.error)
  return {
    items: snapshot.items,
    total: snapshot.items.length,
    page: 1,
    size: options.pageSize ?? DEFAULT_PAGE_SIZE,
  }
}

/* -------------------------------------------------------------------------- */
/* 行选择：编号是唯一凭据，跨页面也保留                                        */
/* -------------------------------------------------------------------------- */

const memoryStore = new Map<string, string>()

function readRaw(key: string): string | null {
  try {
    const storage = globalThis.sessionStorage
    if (storage) return storage.getItem(key)
  } catch {
    /* 隐私模式或测试环境没有 sessionStorage 时退回内存。 */
  }
  return memoryStore.get(key) ?? null
}

function writeRaw(key: string, value: string): void {
  memoryStore.set(key, value)
  try {
    globalThis.sessionStorage?.setItem(key, value)
  } catch {
    /* 忽略存储不可用，内存副本仍然有效。 */
  }
}

function removeRaw(key: string): void {
  memoryStore.delete(key)
  try {
    globalThis.sessionStorage?.removeItem(key)
  } catch {
    /* 忽略存储不可用。 */
  }
}

function selectionKey(moduleKey: string): string {
  return `workbench.selection.${moduleKey}`
}

/** 最近一次选定的记录（可跨模块读取），用于修复工序页接续原选馆藏。 */
const LATEST_SELECTION_KEY = 'workbench.selection.latest'

export function readSelection(moduleKey: string): WorkbenchSelection | null {
  const raw = readRaw(selectionKey(moduleKey))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as WorkbenchSelection
    const id = entryId(parsed?.id)
    if (id === null || !parsed.row) return null
    return { ...parsed, id, row: { ...parsed.row, id } }
  } catch {
    return null
  }
}

/**
 * 读取最近一次选定。可限定只接受另一个模块的选择，
 * 修复工序页据此找到馆员在古籍登记页选定的第 200 项，而不是按位置猜测。
 */
export function readLatestSelection(fromModule?: string): WorkbenchSelection | null {
  const raw = readRaw(LATEST_SELECTION_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as WorkbenchSelection
    const id = entryId(parsed?.id)
    if (id === null || !parsed.row || typeof parsed.moduleKey !== 'string') return null
    if (fromModule !== undefined && parsed.moduleKey !== fromModule) return null
    return { ...parsed, id, row: { ...parsed.row, id } }
  } catch {
    return null
  }
}

/**
 * 记住一行选择。必须从真实返回的行及其稳定编号构造，
 * 不能按位置猜测，避免“第 200 项”在列表变化后指向另一册古籍。
 */
export function rememberSelection(
  moduleKey: string,
  row: EntryRow,
  filters: FilterValues = {},
): WorkbenchSelection | null {
  const id = entryId(row?.id)
  if (id === null) return null
  const selection: WorkbenchSelection = {
    moduleKey,
    id,
    row: { ...row, id },
    status: String(row.status ?? ''),
    filters: { ...normalizeFilters(filters) },
    selectedAt: new Date().toISOString(),
  }
  const encoded = JSON.stringify(selection)
  writeRaw(selectionKey(moduleKey), encoded)
  writeRaw(LATEST_SELECTION_KEY, encoded)
  return selection
}

export function forgetSelection(moduleKey: string): void {
  removeRaw(selectionKey(moduleKey))
}

/* -------------------------------------------------------------------------- */
/* 动作提交：稳定 requestId、保留回执、查询失败不重做动作                      */
/* -------------------------------------------------------------------------- */

const pendingMemory = new Map<string, string>()
const receiptMemory = new Map<string, string>()

function pendingKey(moduleKey: string, entryIdValue: number, action: string): string {
  return `workbench.action.pending.${moduleKey}.${entryIdValue}.${action}`
}

function receiptsKey(moduleKey: string): string {
  return `workbench.action.receipts.${moduleKey}`
}

export function newRequestId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/** 同一记录同一动作的重试复用原 requestId，避免服务端重复执行。 */
export function getOrCreateActionRequest(
  moduleKey: string,
  entryIdValue: number,
  action: string,
): PendingAction {
  const key = pendingKey(moduleKey, entryIdValue, action)
  const raw = readRaw(key)
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as PendingAction
      if (parsed.requestId) return parsed
    } catch {
      /* 损坏的缓存重新生成。 */
    }
  }
  const request: PendingAction = {
    requestId: newRequestId(),
    moduleKey,
    entryId: entryIdValue,
    action,
    state: 'pending',
  }
  writeRaw(key, JSON.stringify(request))
  return request
}

export function savePendingAction(request: PendingAction): void {
  writeRaw(pendingKey(request.moduleKey, request.entryId, request.action), JSON.stringify(request))
}

export function readPendingAction(
  moduleKey: string,
  entryIdValue: number,
  action: string,
): PendingAction | null {
  const key = pendingKey(moduleKey, entryIdValue, action)
  const raw = readRaw(key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PendingAction
  } catch {
    return null
  }
}

export function clearPendingAction(moduleKey: string, entryIdValue: number, action: string): void {
  removeRaw(pendingKey(moduleKey, entryIdValue, action))
}

export function readActionReceipts(moduleKey: string): ActionReceipt[] {
  const raw = readRaw(receiptsKey(moduleKey)) ?? receiptMemory.get(receiptsKey(moduleKey))
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as ActionReceipt[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 保存动作回执；即使随后查询刷新失败，回执也不会丢。 */
export function saveActionReceipt(moduleKey: string, receipt: ActionReceipt): void {
  const key = receiptsKey(moduleKey)
  const existing = readActionReceipts(moduleKey).filter(
    (item) => !(item.entryId === receipt.entryId && item.action === receipt.action),
  )
  const next = [...existing, receipt].slice(-50)
  const encoded = JSON.stringify(next)
  receiptMemory.set(key, encoded)
  writeRaw(key, encoded)
}

export function latestActionReceipt(
  moduleKey: string,
  entryIdValue?: number,
  action?: string,
): ActionReceipt | null {
  const receipts = readActionReceipts(moduleKey)
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const receipt = receipts[index]
    if (entryIdValue !== undefined && receipt.entryId !== entryIdValue) continue
    if (action !== undefined && receipt.action !== action) continue
    return receipt
  }
  return null
}

/**
 * 提交动作。网络或服务端失败时抛出，由调用方保留 pending 请求；
 * 同一 requestId 的重试由后端回执去重，不会把确认动作再做一遍。
 */
export async function submitAction(
  moduleKey: string,
  entryIdValue: number,
  action: string,
  requestId: string,
): Promise<ActionResult> {
  const response = await request(`/api/${moduleKey}/${entryIdValue}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action, request_id: requestId }),
  })
  if (!response.ok) throw new Error(`动作提交失败（HTTP ${response.status}）`)
  return await response.json() as ActionResult
}
