<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <p v-if="selection" class="selection-bar" data-testid="selection-bar">
      <span>
        已选：编号 <b data-testid="selection-id">{{ selection.id }}</b>
        <template v-if="crossModuleSelection">（来自{{ meta.key === 'restore' ? '古籍登记' : selection.moduleKey }}）</template>
        · {{ selectedLabel }}
      </span>
      <button class="link" data-testid="selection-check" type="button" @click="checkSelectedRow()">
        独立核验
      </button>
      <button class="link" data-testid="selection-clear" type="button" @click="clearSelection">取消选定</button>
    </p>

    <p
      v-if="selection && selectionCheck"
      class="selection-check"
      :data-state="selectionCheck.state"
      :data-can-proceed="String(selectionCheck.canProceed)"
      data-testid="selection-status"
    >
      {{ selectionCheck.message }}
    </p>
    <p
      v-else-if="selection && crossModuleSelection"
      class="selection-check"
      data-state="waiting"
      data-can-proceed="false"
      data-testid="selection-status"
    >
      正在按编号 {{ selection.id }} 核对原选馆藏…
    </p>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="row in rows"
          :key="String(row.id)"
          :data-testid="`row-${row.id}`"
          :data-status="String(row.status)"
          :class="{ 'row-selected': selection && Number(row.id) === selection.id }"
        >
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              class="link"
              type="button"
              :data-testid="`select-${row.id}`"
              @click="selectRow(row)"
            >
              选定该册
            </button>
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              :disabled="isBusy(Number(row.id))"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <p
          v-if="sourceBlocked"
          class="selection-check"
          data-state="waiting"
          data-can-proceed="false"
          data-testid="create-source-status"
        >
          原选馆藏尚未取得独立核验结果，需等待本次不完整查询恢复后接续，暂不能提交该册工序。
        </p>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input
            v-model="createValues[field]"
            :data-testid="`create-${field}`"
            :readonly="field === sourceField && crossModuleSelection"
            :required="meta.fields.slice(0, 3).includes(field)"
          />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating || sourceBlocked">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="lastReceipt" class="receipt-text" data-testid="action-receipt">
        最近回执：{{ lastReceipt.message }}
      </span>
      <span v-if="infoMessage" class="info-text" data-testid="info-message">{{ infoMessage }}</span>
      <span v-if="errorMessage" class="error-text" data-testid="error-message">
        {{ errorMessage }}
        <button
          v-if="canResume"
          class="link"
          data-testid="resume-query"
          type="button"
          @click="resume"
        >
          接续取数
        </button>
      </span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import { createEntry, downloadEntries } from '@/api/backend-service'
import { useWorkbench } from '@/composables/useWorkbench'
import type { EntryRow } from '@/data/types'

const props = defineProps<{ moduleKey: string }>()

const {
  meta,
  rows,
  total,
  errorMessage,
  infoMessage,
  filters,
  filterFields,
  canResume,
  selection,
  selectionCheck,
  lastReceipt,
  stats,
  statusSummary,
  reload,
  resume,
  resetFilters,
  selectRow,
  clearSelection,
  checkSelectedRow,
  adoptSelectedEntry,
  selectedSourceEntry,
  runAction,
  isBusy,
} = useWorkbench(props.moduleKey, {
  // 修复工序登记页接续古籍登记页的已选馆藏，其余页面只接续本模块的选定。
  adoptSelectionFrom: props.moduleKey === 'restore' ? 'book' : undefined,
})

// 工序单里的“古籍编号”取自原选馆藏在古籍登记中的“馆藏编号”，
// 不能拿工序列表里现成的同名/同位置行来顶替。
const SOURCE_MATCH_FIELD = '馆藏编号'
const sourceField = meta.fields[0]
const crossModuleSelection = computed(
  () => Boolean(selection.value && selection.value.moduleKey !== meta.key),
)
const sourceBlocked = computed(
  () => crossModuleSelection.value && !selectionCheck.value?.canProceed,
)

const selectedLabel = computed(() => {
  const selected = selection.value
  if (!selected) return ''
  const first = meta.fields[0]
  if (crossModuleSelection.value) {
    const entry = selectedSourceEntry()
    const collected = entry
      ? (entry as Record<string, unknown>)[SOURCE_MATCH_FIELD]
      : (selected.row as Record<string, unknown>)[SOURCE_MATCH_FIELD]
    if (collected !== undefined && collected !== null) return String(collected)
  }
  return String((selected.row as Record<string, unknown>)[first] ?? '—')
})

/** 上游馆藏的准确馆藏编号：只来自独立核验或重新整理的登记查询结果。 */
const sourceValue = computed(() => {
  const entry: EntryRow | null = selectedSourceEntry()
  if (!entry) return ''
  const value = (entry as Record<string, unknown>)[SOURCE_MATCH_FIELD]
  return value === undefined || value === null ? '' : String(value)
})

const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

async function openCreate() {
  errorMessage.value = ''
  const values = Object.fromEntries(meta.fields.map((field) => [field, '']))
  if (selection.value) {
    // 先按原选编号核验，再把准确的馆藏编号带进登记表单。
    await checkSelectedRow()
    if (crossModuleSelection.value) {
      const resolved = sourceValue.value
      if (resolved) values[sourceField] = resolved
    }
  }
  createValues.value = values
  showCreate.value = true
}

async function submitCreate() {
  if (sourceBlocked.value) {
    errorMessage.value = '原选馆藏尚未取得独立核验结果，不能提交该册工序确认'
    return
  }
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

onMounted(async () => {
  await reload()
  // 打开修复工序登记时，接续原选馆藏：独立核验 + 重新整理登记查询结果。
  if (selection.value) await adoptSelectedEntry()
})
</script>
