import { request } from './client'
import { moduleMeta } from '@/data/modules'
import type { ActionResult, EntryRow, OverviewResult, PageResult } from '@/data/types'
import {
  listAllEntries,
  newRequestId,
  submitAction,
} from '@/data/workbench'

export { moduleMeta }

/**
 * 读取整份列表。翻页、去重与续取规则统一放在 `data/workbench.ts`，
 * 这里只保留原有 `{ items, total, page, size }` 的返回形状。
 */
export async function listEntries(
  key: string,
  filters: Record<string, string> = {},
): Promise<PageResult> {
  return await listAllEntries(key, filters)
}

export async function createEntry(
  key: string,
  values: Record<string, string>,
): Promise<ActionResult> {
  const response = await request(`/api/${key}`, {
    method: 'POST',
    body: JSON.stringify({ values }),
  })
  return await response.json()
}

/**
 * 提交动作。可以传入稳定 requestId；未传入时为这次调用生成一个，
 * 旧的调用方式行为不变。
 */
export async function runAction(
  key: string,
  id: number,
  action: string,
  requestId: string = newRequestId(),
): Promise<ActionResult> {
  return await submitAction(key, id, action, requestId)
}

export async function downloadEntries(
  key: string,
  filters: Record<string, string> = {},
): Promise<void> {
  const query = new URLSearchParams(filters).toString()
  const response = await request(`/api/${key}/export?${query}`)
  if (!response.ok) throw new Error('业务数据导出失败')
  const url = URL.createObjectURL(await response.blob())
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${key}.csv`
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export async function loadOverview(): Promise<OverviewResult> {
  const response = await request('/api/overview')
  if (!response.ok) throw new Error('运营概览读取失败')
  return await response.json()
}

export type { EntryRow }
