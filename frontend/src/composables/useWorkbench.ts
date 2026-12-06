/**
 * 工作台共享取数、查询刷新与动作刷新。
 *
 * 古籍登记和修复工序两个页面都实例化这一份逻辑：
 * - 分页取数、筛选、去重 → `data/workbench.ts`
 * - 动作提交、回执保留、查询重试 → 本文件
 *
 * 页面只负责渲染，不再各写一套请求和刷新流程。
 */
import { computed, ref } from 'vue'

import { moduleMeta } from '@/data/modules'
import type { EntryRow } from '@/data/types'
import {
  checkSelection,
  clearPendingAction,
  entryId,
  findRowById,
  forgetSelection,
  getOrCreateActionRequest,
  latestActionReceipt,
  loadModuleEntries,
  mergeEntryRows,
  readPendingAction,
  readSelection,
  readLatestSelection,
  rememberSelection,
  saveActionReceipt,
  savePendingAction,
  submitAction,
  type ActionReceipt,
  type EntrySnapshot,
  type FilterValues,
  type SelectionCheck,
  type WorkbenchSelection,
} from '@/data/workbench'

export type UseWorkbenchOptions = {
  pageSize?: number
  /** 页面打开时可接续的“上游”选定，例如修复工序接续古籍登记的已选馆藏。 */
  adoptSelectionFrom?: string
}

function selectionTime(selection: WorkbenchSelection | null): number {
  if (!selection) return -1
  const parsed = Date.parse(selection.selectedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 打开页面时取哪一条选定：本模块自己的选定与上游选定都有时，
 * 以最近一次选定的为准，避免旧的本模块选择盖住馆员刚选中的第 200 项。
 */
function pickInitialSelection(
  moduleKey: string,
  adoptFrom?: string,
): WorkbenchSelection | null {
  const own = readSelection(moduleKey)
  const upstream = adoptFrom ? readLatestSelection(adoptFrom) : null
  if (!upstream) return own
  if (!own) return upstream
  return selectionTime(upstream) > selectionTime(own) ? upstream : own
}

export function useWorkbench(moduleKey: string, options: UseWorkbenchOptions = {}) {
  const meta = moduleMeta(moduleKey)

  const rows = ref<EntryRow[]>([])
  const total = ref(0)
  const errorMessage = ref('')
  const infoMessage = ref('')
  const filters = ref<FilterValues>({})
  const snapshot = ref<EntrySnapshot | null>(null)
  const loading = ref(false)
  const complete = ref(false)
  const selection = ref<WorkbenchSelection | null>(
    pickInitialSelection(moduleKey, options.adoptSelectionFrom),
  )
  const lastReceipt = ref<ActionReceipt | null>(latestActionReceipt(moduleKey))
  const selectionCheck = ref<SelectionCheck | null>(null)
  const sourceSnapshot = ref<EntrySnapshot | null>(null)
  const busyIds = ref<Set<number>>(new Set())
  let sourceRequest = 0

  const filterFields = meta.fields.slice(0, 3)
  const canResume = computed(() =>
    Boolean(snapshot.value && !snapshot.value.complete && snapshot.value.cursor !== null),
  )

  const stats = computed(() => [
    { label: meta.metrics[0], value: total.value },
    {
      label: meta.metrics[1],
      value: rows.value.filter((row) => row.status === meta.statuses[1]).length,
    },
    {
      label: meta.metrics[2],
      value: rows.value.filter(
        (row) =>
          row.status ===
          (meta.statuses.includes('已确认')
            ? '已确认'
            : meta.statuses[meta.statuses.length - 1]),
      ).length,
    },
  ])

  const statusSummary = computed(() =>
    meta.statuses.map((status) => ({
      status,
      count: rows.value.filter((row) => String(row.status) === status).length,
    })),
  )

  let requestNumber = 0
  let controller: AbortController | null = null

  function applySnapshot(next: EntrySnapshot) {
    snapshot.value = next
    complete.value = next.complete
    if (next.error) {
      // 查询失败时保留已经取到的行，绝不用空结果覆盖馆员正在办理的清单。
      errorMessage.value = next.error
    } else {
      errorMessage.value = ''
    }
    if (next.items.length || next.complete) {
      rows.value = mergeEntryRows(next.items)
    }
    total.value = next.complete ? rows.value.length : Math.max(next.total, rows.value.length)
    // 已选记录只按编号保留，不跟随列表位置的重新排序而改变。
    if (selection.value) {
      const selectedRow = findRowById(rows.value, selection.value.id)
      if (selectedRow) selection.value = { ...selection.value, row: selectedRow }
    }
  }

  async function load(resume = false) {
    const current = ++requestNumber
    controller?.abort()
    controller = new AbortController()
    loading.value = true
    infoMessage.value = ''

    const previous = snapshot.value
    const useResume = Boolean(resume && previous && !previous.complete)
    const result = await loadModuleEntries(moduleKey, filters.value, {
      pageSize: options.pageSize,
      signal: controller.signal,
      initialItems: useResume ? rows.value : undefined,
      initialTotal: useResume ? previous?.total : undefined,
      startCursor: useResume ? previous?.cursor : null,
      onSnapshot: (partial) => {
        if (current !== requestNumber) return
        applySnapshot(partial)
      },
    })
    if (current !== requestNumber) return
    loading.value = false
    applySnapshot(result)
    if (!result.complete && !result.error) {
      infoMessage.value = '本次清单尚未取完，可继续接取剩余记录'
    }
    return result
  }

  async function reload() {
    return await load(false)
  }

  /** 查询失败后从游标处接续，不动已经选定的记录。 */
  async function resume() {
    return await load(true)
  }

  function resetFilters() {
    filters.value = {}
    selectionCheck.value = null
    return load(false)
  }

  function selectRow(row: EntryRow) {
    const stored = rememberSelection(moduleKey, row, filters.value)
    if (!stored) {
      errorMessage.value = '该行没有稳定的记录编号，不能选定'
      return null
    }
    selection.value = stored
    selectionCheck.value = null
    sourceSnapshot.value = null
    return stored
  }

  function clearSelection() {
    forgetSelection(moduleKey)
    selection.value = null
    selectionCheck.value = null
    sourceSnapshot.value = null
  }

  /**
   * 重新整理“上游”登记查询结果，取得所选馆藏的准确信息。
   * 例如修复工序页据此在古籍登记中按原选编号核对馆藏编号，
   * 不会把已选编号换成当前工序列表的第 200 项。
   */
  async function loadSourceSelection(selectionValue: WorkbenchSelection) {
    if (selectionValue.moduleKey === moduleKey) return snapshot.value
    const current = ++sourceRequest
    const source = await loadModuleEntries(
      selectionValue.moduleKey,
      selectionValue.filters,
      { pageSize: options.pageSize },
    )
    if (current !== sourceRequest) return sourceSnapshot.value
    if (source.items.length || source.complete) sourceSnapshot.value = source
    return source
  }

  /** 按编号独立核验已选记录；查询不完整时也能判断能否直接办理。 */
  async function checkSelectedRow(row?: EntryRow) {
    if (!selection.value) {
      selectionCheck.value = null
      return null
    }
    if (row) {
      const stored = rememberSelection(moduleKey, row, filters.value)
      if (stored) selection.value = stored
    }
    const selected = selection.value
    let source = snapshot.value
    if (selected.moduleKey !== moduleKey) {
      source = await loadSourceSelection(selected)
    }
    const result = await checkSelection(selected.moduleKey, selected, source)
    selectionCheck.value = result
    return result
  }

  /**
   * 已选馆藏的准确记录：优先使用独立核验或重新整理后的登记查询结果，
   * 绝不退回到当前列表中的同名/同位置行。
   */
  function selectedSourceEntry(): EntryRow | null {
    const check = selectionCheck.value
    if (check?.entry) return check.entry
    const selected = selection.value
    if (!selected) return null
    const source = selected.moduleKey === moduleKey ? snapshot.value : sourceSnapshot.value
    return source ? findRowById(source.items, selected.id) ?? null : null
  }

  /**
   * 执行行动作：先带稳定 requestId 提交，再刷新查询。
   * 查询刷新失败只影响列表，不会让重试查询再次提交确认动作；
   * 失败的动作保留同一个 requestId，由后端回执去重。
   */
  async function runAction(action: string, row: EntryRow) {
    errorMessage.value = ''
    infoMessage.value = ''

    const id = entryId(row?.id)
    if (id === null) {
      errorMessage.value = '该行没有稳定的记录编号，不能提交动作'
      return null
    }
    // 只对当前模块真实返回的行执行动作；迟到的其他模块结果或重复行不参与。
    const currentRow = findRowById(rows.value, id)
    if (!currentRow) {
      errorMessage.value = `编号 ${id} 不属于当前${meta.name}清单，不能提交动作`
      return null
    }

    const pending =
      readPendingAction(moduleKey, id, action) ??
      getOrCreateActionRequest(moduleKey, id, action)
    pending.state = 'pending'
    savePendingAction(pending)
    busyIds.value = new Set([...busyIds.value, id])

    try {
      const result = await submitAction(moduleKey, id, action, pending.requestId)
      if (!result.ok) throw new Error(result.message)

      const receipt: ActionReceipt = {
        ...result,
        requestId: pending.requestId,
        moduleKey,
        entryId: id,
        action,
        at: new Date().toISOString(),
      }
      // 回执独立于查询刷新保存：刷新在翻页时失败也不会丢。
      saveActionReceipt(moduleKey, receipt)
      lastReceipt.value = receipt
      pending.state = 'done'
      pending.receipt = result
      savePendingAction(pending)
      clearPendingAction(moduleKey, id, action)

      await load(false)
      if (snapshot.value?.error) {
        infoMessage.value = `动作「${action}」已提交并保留回执；清单读取未完成，可继续查询核对`
      }
      return receipt
    } catch (failure) {
      pending.state = 'failed'
      pending.message = failure instanceof Error ? failure.message : '动作提交失败'
      savePendingAction(pending)
      errorMessage.value = pending.message
      return null
    } finally {
      const next = new Set(busyIds.value)
      next.delete(id)
      busyIds.value = next
    }
  }

  /** 查询失败后重试：只重试查询；若之前动作未拿到回执，可用原 requestId 补领。 */
  async function retryQuery() {
    return await load(false)
  }

  /**
   * 打开页面时接续原选馆藏：登记查询完成后按编号独立核验，
   * 并重新整理上游登记清单，取得该册的实际馆藏编号供工序登记使用。
   */
  async function adoptSelectedEntry() {
    if (!selection.value) return null
    const result = await checkSelectedRow()
    if (selection.value.moduleKey !== moduleKey) {
      await loadSourceSelection(selection.value)
    }
    return result
  }

  function isBusy(id: number) {
    return busyIds.value.has(id)
  }

  return {
    meta,
    rows,
    total,
    errorMessage,
    infoMessage,
    filters,
    filterFields,
    snapshot,
    loading,
    complete,
    canResume,
    selection,
    selectionCheck,
    lastReceipt,
    stats,
    statusSummary,
    reload,
    resume,
    retryQuery,
    resetFilters,
    selectRow,
    clearSelection,
    checkSelectedRow,
    adoptSelectedEntry,
    selectedSourceEntry,
    runAction,
    isBusy,
  }
}
