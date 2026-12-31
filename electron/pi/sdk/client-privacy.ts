import { createHmac, randomBytes } from 'node:crypto'
import { databaseTsvCells, groupPrivacyColumns, hasDatabaseTsvHeading, privacyRecordView, privacyTextRecordViews, privacyValueFragments, samplePrivacyColumn, spansInPrivacyRange, type PrivacyFieldLookup, type PrivacyScanLookup } from '../../domain/privacy-fields'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CLIENT_PRIVACY_COLUMN_THRESHOLDS, CLIENT_PRIVACY_TYPES, DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD, DEFAULT_CLIENT_PRIVACY_TYPES, type ClientPrivacyColumnThreshold, isClientPrivacyCredentialAlias, type ClientPrivacyCategory, type ClientPrivacyNotice, type ClientPrivacyPreferences, type ClientPrivacyResult } from '../../../src/shared/ipc'
import { clientPrivacyNerInput, columnKey, privacyColumnCandidate, hasCurrentTurnPrivacyReplacement, inferPrivacyColumnKind, isCoarseLocationCell, isCoarseLocationField, isPrivacyBusinessField, prepareGatewayPrivacyBody, privacyCandidates, smartTextEligible, structuredPrivacyRecordViews, tokenPattern, visitClientPrivacyText, type ConversationPrivacyFeedbackScope, type PrivacyCandidate, type PrivacyRecognizer } from './gateway-egress-privacy'
import { PrivacyProjectionCache, type Kind } from './gateway-privacy-cache'
import { writeJsonAtomic } from '../../data/atomic-file'
import { ClientPrivacyMappingStore, privacyAliasFactory, type PrivacyAliasFactory, type PrivacyVaultCipher } from '../../data/client-privacy-records'
import type { TaskOwnerScope } from '../../data/scope-path'
import { WriteChain } from '../../data/write-chain'
import { logger } from '../../common/logger'
import type { ConversationPrivacyStatus } from '../../../src/shared/conversation-privacy'
import { scanClientPrivacy, privacyNerStatus, stopClientPrivacyModel, privacyNerContextSegments, privacyNerMaxBatchTexts, privacyNerIpcBatchWindowBudget, privacyNerWindowCost as nerCost, type ModelSpan } from './client-privacy-model'

export type ClientPrivacySettings = Pick<ClientPrivacyPreferences, 'enabled' | 'nerEnabled' | 'types' | 'columnThreshold'>
const isColumnThreshold = (value: unknown): value is ClientPrivacyColumnThreshold =>
  CLIENT_PRIVACY_COLUMN_THRESHOLDS.some(threshold => threshold === value)
export const notifyClientPrivacyAttachment = (count: number, categories: readonly ClientPrivacyCategory[]) => {
  const active = config
  if (!active || count < 1) return
  try { active.notify({ kind: 'masked', count, categories: [...new Set(categories)], source: 'attachment' }) } catch { /* Closed renderer never blocks local operation. */ }
}
export const notifyClientPrivacyMasked = (count: number, categories: readonly ClientPrivacyCategory[]) => {
  const active = config
  if (!active || count < 1) return
  try { active.notify({ kind: 'masked', count, categories: [...new Set(categories)] }) } catch { /* Closed renderer never blocks local operation. */ }
}

function selectedTypes(value: unknown): Kind[] {
  if (!Array.isArray(value) || value.some(item => !CLIENT_PRIVACY_TYPES.includes(item))) return [...DEFAULT_CLIENT_PRIVACY_TYPES]
  return CLIENT_PRIVACY_TYPES.filter(type => value.includes(type))
}
type PrivacyOwner = TaskOwnerScope & { revision: number }
const log = logger.child('client-privacy')
const settingsWrites = new WriteChain()
export type ClientRestore = ReturnType<typeof prepareGatewayPrivacyBody>
const categories: Record<Kind, ClientPrivacyCategory> = {
  phone: '手机号', identity: '身份证号', bank: '金融账号', address: '详细住址', email: '邮箱',
  account: '个人账号', ip_address: '个人 IP', url: '私人链接', credential: '凭证', private_date: '个人日期时间', person: '姓名',
}
// This describes the wire format only. The original values and the reverse map stay on the client.
const privacyInstructions = [
  '【本机隐私保护】本请求中形如 [[SEP_类型_标识_格式标识]] 的值是敏感字段的占位符，映射只在客户端处理。不要猜测或索要原值。',
  `类型对照：${CLIENT_PRIVACY_TYPES.map(type => `${type.toUpperCase()}=${categories[type]}`).join('；')}。`,
  '只按 SEP_ 后的完整类型标记理解占位符。后面的标识不代表原值，不要按其字符或数字外观推断类型。无需引用时不要复述；确需在回复中引用时，逐字保留完整占位符，不改写、不拆分、不编造。',
  '调用工具时遵守原工具的参数结构和用户授权。模型副本中的占位符仅由本机在对应工具参数执行前恢复；不要修改字段名、工具名、调用 ID、SQL、命令、脚本或路径的结构。凭证也可在用户已授权的本机工具调用前恢复，但不得在模型回复或脱敏工具结果中回显。',
].join('\n')
const cache = new PrivacyProjectionCache()
const processAliasKey = randomBytes(32)
let config: { file: string; notify: (notice: ClientPrivacyNotice) => void; currentOwner?: () => PrivacyOwner | undefined; store?: ClientPrivacyMappingStore } | undefined
let preferenceVersion = 0

type Prepared = { payload: unknown; omitTrace: boolean; restore?: ClientRestore; nerIncomplete?: boolean; coverageIncomplete?: boolean; onDispatch?: () => void | Promise<void> }


export function installClientPrivacy(dir: string, notify: NonNullable<typeof config>['notify'], currentOwner?: () => PrivacyOwner | undefined, cipher?: PrivacyVaultCipher) {
  const previous = config
  const installed = { file: join(dir, 'client-privacy.json'), notify, currentOwner, store: cipher && new ClientPrivacyMappingStore(dir, cipher) }
  config = installed
  return () => { if (config === installed) config = previous }
}
export async function clientPrivacySettings(): Promise<ClientPrivacyPreferences> {
  let enabled = true, nerEnabled = true, types = selectedTypes(undefined)
  let columnThreshold: ClientPrivacyColumnThreshold = DEFAULT_CLIENT_PRIVACY_COLUMN_THRESHOLD
  if (config) try {
    const value = JSON.parse(await readFile(config.file, 'utf8'))
    if (typeof value.enabled === 'boolean') enabled = value.enabled
    if (typeof value.nerEnabled === 'boolean') nerEnabled = value.nerEnabled
    if (isColumnThreshold(value.columnThreshold)) columnThreshold = value.columnThreshold
    types = selectedTypes(value.types)
  } catch { /* Missing or invalid preferences default to protection. */ }
  const nerStatus = privacyNerStatus()
  return { enabled, nerEnabled, columnThreshold, types, nerStatus, modelConfigured: nerStatus !== 'missing', mappingAvailable: config?.store?.available() ?? false }
}
export async function setClientPrivacySettings(prefs: Partial<ClientPrivacySettings>) {
  const active = config
  if (!active) throw Error('本机隐私设置不可用')
  return settingsWrites.run(active.file, async () => {
    const previous = await clientPrivacySettings()
    const enabled = prefs.enabled ?? previous.enabled
    const nerEnabled = enabled ? prefs.nerEnabled ?? previous.nerEnabled : previous.nerEnabled
    const types = selectedTypes(prefs.types ?? previous.types)
    const columnThreshold = isColumnThreshold(prefs.columnThreshold) ? prefs.columnThreshold : previous.columnThreshold
    await writeJsonAtomic(active.file, { enabled, nerEnabled, types, columnThreshold }, { backup: false })
    if (enabled !== previous.enabled || nerEnabled !== previous.nerEnabled || columnThreshold !== previous.columnThreshold || types.join() !== previous.types.join()) {
      preferenceVersion++
      if (!enabled || !nerEnabled) stopClientPrivacyModel()
    }
    return clientPrivacySettings()
  })
}
function sameOwner(first: PrivacyOwner, second: PrivacyOwner | undefined): boolean {
  return !!second && first.revision === second.revision && first.memberId === second.memberId && first.enterpriseId === second.enterpriseId
}
async function withCurrentMappings<T>(operation: (store: ClientPrivacyMappingStore, owner: PrivacyOwner, current: () => boolean) => Promise<T>): Promise<T> {
  const active = config
  const owner = active?.currentOwner?.()
  if (!active?.store || !owner) throw Error('当前账号的敏感映射不可用')
  const current = () => active === config && sameOwner(owner, active.currentOwner?.())
  const result = await operation(active.store, owner, current)
  if (!current()) throw Error('登录状态已变更')
  return result
}
export const listClientPrivacyMappings = () => withCurrentMappings((store, owner) => store.list(owner))
export async function revealClientPrivacyMapping(alias: string, showOriginal?: (original: string, current: () => boolean) => Promise<void>): Promise<ClientPrivacyResult & { original?: string }> {
  return withCurrentMappings(async (store, owner, current) => {
    if (!store.available()) return { revealStatus: 'storage-unavailable' }
    if (isClientPrivacyCredentialAlias(alias) && !showOriginal) throw Error('凭证只允许在本机原生窗口查看')
    const original = await store.reveal(owner, alias)
    if (!current()) throw Error('登录状态已变更')
    if (original === undefined) return { revealStatus: 'missing' }
    if (showOriginal) {
      await showOriginal(original, current)
      return { revealStatus: 'shown-locally' }
    }
    return { original }
  })
}
export const deleteClientPrivacyMapping = (alias: string) => withCurrentMappings((store, owner, current) => store.remove(owner, alias, current))
export const deleteClientPrivacyMappings = (aliases: readonly string[]) => withCurrentMappings((store, owner, current) => store.removeMany(owner, aliases, current))

// Keep offsets, not content, in the session cache. The inverse map stays request-local.
export function createClientPrivacySession(id: string, scan = scanClientPrivacy) {
  const sentAliases = new Set<string>()
  const spansByText = new Map<string, ModelSpan[]>()
  const key = randomBytes(32)
  const taskRef = createHmac('sha256', key).update(id).digest('hex')
  const fingerprint = (text: string) => createHmac('sha256', key).update(text, 'utf16le').digest('hex')
  const scope = { enterpriseId: 'local', userId: 'local', memberId: 'local', loginId: 'local', employeeId: 'local', subscriptionId: 'local', taskRef }
  return async (payload: unknown, signal?: AbortSignal, protocol: 'responses' | 'messages' | 'chat/completions' = 'responses',
    staticPromptSections?: readonly string[], attachmentAlias?: import('./gateway-egress-privacy').PrivacyAliasLookup,
    fieldLookup?: PrivacyFieldLookup, report?: (status: Partial<ConversationPrivacyStatus>) => void,
    scanLookup?: PrivacyScanLookup, feedbackScope?: ConversationPrivacyFeedbackScope): Promise<Prepared> => {
    signal?.throwIfAborted()
    const active = config
    if (!active) return { payload, omitTrace: false }
    const version = preferenceVersion
    const owner = active.currentOwner?.()
    const current = () => active === config && !!owner && sameOwner(owner, active.currentOwner?.())
    const prefs = await clientPrivacySettings()
    signal?.throwIfAborted()
    let dispatched = false
    const canDispatch = () => {
      if (dispatched || signal?.aborted || active !== config) return false
      dispatched = true
      return true
    }
    if (!prefs.enabled || !prefs.types.length) return { payload, omitTrace: true }
    // Tool policies apply to the model-facing copy, not to the tool's execution input.
    const options = { cache, protocol, types: prefs.types, maskTools: true, staticPromptSections }
    const original = JSON.stringify(payload)
    if (original === undefined) throw Error('本机脱敏未完成，本次未发送。')
    let aliasFor: PrivacyAliasFactory | undefined
    let durableAliases = false
    if (owner) {
      if (active.store?.available()) {
        try {
          aliasFor = await active.store.aliasFactory(owner, current)
          durableAliases = true
        } catch { log.warn('could not load local privacy aliases') }
      }
      aliasFor ??= privacyAliasFactory(createHmac('sha256', processAliasKey)
        .update(JSON.stringify([active.file, owner.enterpriseId, owner.memberId])).digest())
    }
    signal?.throwIfAborted()
    if (owner && !current()) throw Error('登录状态已变更，本次未发送。')
    let plan: ClientRestore | undefined
    try {
      let nerIncomplete = false
      const relevant = new Map<string, ModelSpan[]>()
      type Target = { value: string; source: string; start: number; end: number; offset: number; business?: boolean; field?: string; column?: string; leaf?: { start: number; end: number }; databaseCell?: true }
      const contextual = new Map<string, Map<string, Target[]>>()
      const bound = new Map<string, Map<string, Map<string, Target[]>>>()
      const columnSamples = new Map<string, readonly Target[]>()
      const columnKinds = new Map<string, Kind>()
      const inlineLocations = new Map<string, Array<{ start: number; end: number }>>()
      const columnMode = prefs.columnThreshold < 1
      const leafKey = (leaf: { id: string; path: readonly (string | number)[] }) => JSON.stringify([leaf.id, leaf.path])
      if (prefs.nerEnabled) {
        const candidates = new Map<string, { text: string; scanText: string; priority: number }>()
        const addCandidate = (text: string, priority: number) => {
          const scanText = clientPrivacyNerInput(text)
          if (!smartTextEligible(scanText)) return
          const previous = candidates.get(text)
          if (!previous || priority < previous.priority) candidates.set(text, { text, scanText, priority })
        }
        visitClientPrivacyText(JSON.parse(original), (text, source, leaf) => {
          const inline = feedbackScope?.inlineAttachmentContext
          const inlineStart = source === 'user' && inline ? text.indexOf(inline) : -1
          if (inline && inlineStart >= 0) {
            // The inline snapshot was already projected locally. Preserve coarse sheet locations
            // if the gateway's second NER pass sees them without their field labels.
            const spans = [...inline.matchAll(/(?:^附件 [^\r\n]*[：:]\r?\n|^\[([^\]\r\n]+)\][ \t]*\r?$)/gm)]
            const ranges = spans.flatMap((match, index) => {
              if (!match[1]) return []
              const start = match.index!
              const section = inline.slice(start, spans[index + 1]?.index ?? inline.length)
              return [...privacyTextRecordViews(section, field => columnKey(field) ?? (isCoarseLocationField(field) ? 'location' : undefined))]
                .flatMap(view => view.targets.flatMap(cell => cell.address && isCoarseLocationCell(cell.field, cell.value)
                  ? [{ start: inlineStart + start + cell.sourceStart, end: inlineStart + start + cell.sourceEnd }] : []))
            })
            if (ranges.length) inlineLocations.set(text, ranges)
          }
          if (leaf) {
            let results = bound.get(leaf.id)
            if (!results) bound.set(leaf.id, results = new Map())
            let paths = results.get(leaf.resultText)
            if (!paths) {
              paths = new Map()
              results.set(leaf.resultText, paths)
              const add = (path: readonly (string | number)[], target: Target) => {
                const key = JSON.stringify(path)
                const items = paths!.get(key) ?? []
                items.push(target)
                paths!.set(key, items)
              }
              const namespace = JSON.stringify([leaf.id, results.size])
              const bind = (source: string, cell: { start: number; end: number; field?: string; column?: string }) => ({
                ...cell, source, value: source.slice(cell.start, cell.end), offset: 0,
                column: cell.column === undefined ? undefined : `${namespace}:${cell.column}`,
                business: cell.field !== undefined && isPrivacyBusinessField(cell.field),
              })
              const supplied = scanLookup?.(leaf.resultText, leaf.id)
              const evidence: Array<Target & { column: string }> = []
              const collect = (target: Target) => { if (columnMode && target.column !== undefined) evidence.push({ ...target, column: target.column }) }
              if (supplied?.length) for (const block of supplied) {
                if (!columnMode && block.samples !== undefined) continue
                for (const target of block.targets) {
                  if (target.start >= target.end || target.end > block.text.length) continue
                  add(target.path, bind(block.text, target))
                }
                if (columnMode) for (const sample of block.samples ?? []) {
                  if (sample.start < sample.end && sample.end <= block.text.length) collect(bind(block.text, sample))
                }
              }
              else for (const view of structuredPrivacyRecordViews(leaf.resultText)) for (const cell of view.targets) {
                const target = bind(view.text, cell)
                add(cell.path, target)
                collect(target)
              }
              for (const [column, cells] of groupPrivacyColumns(evidence)) {
                const samples = samplePrivacyColumn(cells)
                if (!samples.length) continue
                columnSamples.set(column, samples)
                for (const sample of samples) if (!sample.business) addCandidate(sample.source, 1)
              }
            }
            const path = JSON.stringify(leaf.path)
            const targets = paths.get(path)?.filter(target => target.value === text) ?? []
            const textEvidence: Array<Target & { column: string }> = []
            let textNamespace: string | undefined
            const databaseText = leaf.databaseQuery && hasDatabaseTsvHeading(text)
            const databaseCells = databaseText ? databaseTsvCells(text) : undefined
            if (databaseCells) {
              const namespace = JSON.stringify(['database', leafKey(leaf), fingerprint(leaf.resultText)])
              const rows = new Map<number, typeof databaseCells>()
              for (const cell of databaseCells) {
                const row = rows.get(cell.row) ?? []
                row.push(cell)
                rows.set(cell.row, row)
                if (isPrivacyBusinessField(cell.field)) continue
                for (const part of privacyValueFragments(cell.value, cell.field)) {
                  const view = privacyRecordView([{ field: cell.field, value: part.value }])
                  const projected = view.targets[0]
                  if (!projected) continue
                  const target = { ...projected, source: view.text, offset: cell.sourceStart + part.offset,
                    databaseCell: true as const, column: part.value === cell.value ? `${namespace}:${cell.column}` : undefined }
                  targets.push(target)
                  if (columnMode && target.column) textEvidence.push({ ...target, column: target.column })
                }
              }
              // Keep short record context as a second view: a standalone address can lose useful neighbors.
              for (const row of rows.values()) {
                if (row.length < 2 || row.reduce((n, cell) => n + cell.field.length + cell.value.length + 3, 0) > 320) continue
                const view = privacyRecordView(row)
                if (view.text.normalize('NFKC').length > 320) continue
                for (const cell of view.targets) if (!isPrivacyBusinessField(cell.field)) targets.push({ ...cell, source: view.text,
                  offset: cell.sourceStart, column: undefined, databaseCell: true })
              }
            }
            for (const view of databaseText ? [] : privacyTextRecordViews(text, field => columnKey(field) ?? (isCoarseLocationField(field) ? 'location' : undefined))) for (const cell of view.targets) {
              if (text.slice(cell.sourceStart, cell.sourceEnd) !== cell.value) continue
              textNamespace ??= JSON.stringify(['text', leafKey(leaf), fingerprint(leaf.resultText)])
              const target = { ...cell, column: `${textNamespace}:${cell.column}`, source: view.text, offset: cell.sourceStart, business: isPrivacyBusinessField(cell.field), leaf: { start: cell.sourceStart, end: cell.sourceEnd } }
              targets.push(target)
              if (columnMode) textEvidence.push(target)
            }
            for (const [column, cells] of groupPrivacyColumns(textEvidence)) {
              const samples = samplePrivacyColumn(cells)
              if (samples.length) columnSamples.set(column, samples)
            }
            if (targets.length) {
              const key = leafKey(leaf)
              let inputs = contextual.get(key)
              if (!inputs) contextual.set(key, inputs = new Map())
              inputs.set(text, targets)
              for (const target of targets) if (!target.business) addCandidate(target.source, 1)
              // Native whole-leaf bindings supply the preferred view; text spans are supplemental.
              if (targets.every(target => target.offset === 0 && target.value === text)) return text
            }
            // A decoded database table has exact cell boundaries, including business-only tables.
            if (databaseCells) return text
          }
          const scanText = clientPrivacyNerInput(text)
          if (smartTextEligible(scanText)) {
            const priority = source === 'user' ? 0 : source === 'tool' ? 1 : 2
            const previous = candidates.get(text)
            if (!previous || priority < previous.priority) candidates.set(text, { text, scanText, priority })
          }
          return text
        }, options.maskTools)
        type Piece = { target: string; start: number; end: number }
        const pending = new Map<string, { text: string; pieces: Piece[] }>()
        const attach = ({ target, start, end }: Piece, spans: ModelSpan[]) => {
          if (!spans.length) return
          const result = relevant.get(target) ?? []
          const seen = new Set(result.map(([left, right, kind]) => `${left}:${right}:${kind}`))
          for (const [left, right, kind] of spans) {
            if (left < 0 || right <= left || start + right > end) continue
            const span: ModelSpan = [start + left, start + right, kind]
            const key = `${span[0]}:${span[1]}:${span[2]}`
            if (!seen.has(key)) { seen.add(key); result.push(span) }
          }
          relevant.set(target, result)
        }
        const collect = (target: string, part: { text: string; start: number; end: number }) => {
          if (!part.text.trim()) return
          const hash = fingerprint(part.text)
          const piece = { target, start: part.start, end: part.end }
          const remembered = spansByText.get(hash)
          if (remembered) { attach(piece, remembered); return }
          const duplicate = pending.get(hash)
          if (duplicate) { duplicate.pieces.push(piece); return }
          if (scan === scanClientPrivacy && !prefs.modelConfigured) { nerIncomplete = true; return }
          pending.set(hash, { text: part.text, pieces: [piece] })
        }
        const ordered = [...candidates.values()].sort((a, b) => a.priority - b.priority)
        const tails = []
        // Give every user message its first window before spending more on any long leaf.
        for (const { text, scanText, priority } of ordered) {
          if (priority !== 0) break
          const parts = privacyNerContextSegments(scanText)
          const first = parts.next()
          if (!first.done) collect(text, first.value)
          tails.push({ text, parts })
        }
        for (const { text, parts } of tails) for (const part of parts) collect(text, part)
        for (const { text, scanText, priority } of ordered) if (priority !== 0) {
          for (const part of privacyNerContextSegments(scanText)) collect(text, part)
        }
        const jobs = [...pending]
        // Batch size controls IPC only. Process every batch without a request-wide scanning quota or deadline.
        for (let offset = 0; offset < jobs.length;) {
          if (version !== preferenceVersion) { nerIncomplete = true; break }
          signal?.throwIfAborted()
          let cost = 0, end = offset
          while (end < jobs.length && end - offset < privacyNerMaxBatchTexts &&
            cost + nerCost(jobs[end][1].text) <= privacyNerIpcBatchWindowBudget) cost += nerCost(jobs[end++][1].text)
          const batch = jobs.slice(offset, end)
          const found = await scan(batch.map(([, job]) => job.text), taskRef, signal).catch(() => undefined)
          signal?.throwIfAborted()
          if (found?.length !== batch.length) { nerIncomplete = true; offset = end; continue }
          batch.forEach(([hash, job], i) => {
            const spans = found[i]
            if (!spans) { nerIncomplete = true; return }
            spansByText.set(hash, spans)
            for (const piece of job.pieces) attach(piece, spans)
          })
          offset = end
        }
        while (spansByText.size > 2048) spansByText.delete(spansByText.keys().next().value!)
        if (!nerIncomplete) for (const [column, samples] of columnSamples) {
          const kind = inferPrivacyColumnKind(samples, prefs.columnThreshold, prefs.types, source => relevant.get(source))
          if (kind) columnKinds.set(column, kind)
        }
      }
      const smart: PrivacyRecognizer<{ id: string; path: readonly (string | number)[]; databaseQuery?: true }> | undefined = relevant.size || contextual.size ? (text, leaf) => {
        const targets = leaf && contextual.get(leafKey(leaf))?.get(text)
        const databaseText = leaf?.databaseQuery && hasDatabaseTsvHeading(text)
        if (!targets?.length) {
          const spans = relevant.get(text)
          if (!spans || (databaseText && databaseTsvCells(text))) return
          const preserved = inlineLocations.get(text)
          return privacyCandidates(spans.filter(([left, right, kind]) =>
            (!databaseText || !/[\t\r\n]/.test(text.slice(left, right))) &&
            (kind !== 'address' || !preserved?.some(cell => left < cell.end && cell.start < right))), 'ner')
        }
        const business = targets.filter(target => target.business)
        const rawSpans = databaseText || targets.some(target => target.databaseCell) ? [] : relevant.get(text) ?? []
        // Whole-table hits are scanned without cell boundaries (a tab is just text to the
        // model), so a hit may span into the next column or land inside a business cell.
        // Keep only hits contained in one non-business cell; per-record views supply the
        // clipped detections for every cell.
        const cells = targets.flatMap(target => target.leaf && !target.business ? [target.leaf] : [])
        const raw = cells.length
          ? rawSpans.filter(([start, end]) => cells.some(cell => start >= cell.start && end <= cell.end))
          : rawSpans.filter(([start, end, kind]) => !business.some(target =>
              /^(?:phone|bank|identity|account|private_date)$/.test(kind) && start < target.offset + target.value.length && target.offset < end))
        const locations = targets.filter(target => isCoarseLocationCell(target.field, target.value))
        const direct = [...raw, ...targets.flatMap(target => {
          if (target.business) return []
          const spans = relevant.get(target.source) ?? []
          const bounded = target.databaseCell ? spans.filter(([start, end]) => start >= target.start && end <= target.end) : spans
          return spansInPrivacyRange(bounded, target.start, target.end)
            .map(([start, end, kind]): ModelSpan => [target.offset + start, target.offset + end, kind])
        })].filter(([start, end, kind]) => kind !== 'address' || !locations.some(target =>
          start < target.offset + target.value.length && target.offset < end))
        const supplemental: PrivacyCandidate[] = []
        for (const target of targets) {
          const kind = target.column === undefined ? undefined : columnKinds.get(target.column)
          const candidate = kind && !target.business ? privacyColumnCandidate(kind, target.value, target.offset, target.field) : undefined
          if (!candidate) continue
          const { start, end } = candidate
          if (!direct.some(([a, b, detected]) => a < end && start < b && (detected !== kind || (a <= start && b >= end)))) {
            supplemental.push(candidate)
          }
        }
        const projected = privacyCandidates(direct, 'ner').map(candidate => {
          if (candidate.kind !== 'person') return candidate
          const target = targets.find(target => target.field && target.offset <= candidate.start &&
            candidate.end <= target.offset + target.value.length)
          return target?.field ? { ...candidate, field: target.field } : candidate
        })
        return [...projected, ...supplemental]
      } : undefined
      plan = prepareGatewayPrivacyBody(original, scope, options, smart, aliasFor, attachmentAlias, fieldLookup)
      if (plan.fallback && smart) {
        plan.dispose()
        nerIncomplete = true
        plan = prepareGatewayPrivacyBody(original, scope, options, undefined, aliasFor, attachmentAlias, fieldLookup)
      }
      signal?.throwIfAborted()
      if (owner && !current()) throw Error('登录状态已变更，本次未发送。')
      if (version !== preferenceVersion) throw Error('隐私设置已变更，请重新发送。')
      if (plan.fallback) {
        plan.dispose()
        log.warn('local privacy projection unavailable; continuing without projection')
        return { payload, omitTrace: true, coverageIncomplete: true }
      }
      const finalPlan = plan
      const projected = plan.tokenPrefix ? JSON.parse(plan.body) as Record<string, unknown> : undefined
      const aliases = new Map<string, ClientPrivacyCategory>()
      if (plan.tokenPrefix) for (const match of plan.body.matchAll(tokenPattern)) {
        if (plan.auditValue(match[0]) !== undefined) aliases.set(match[0], categories[match[1].toLowerCase() as Kind])
      }
      if (projected && aliases.size) {
        if (protocol === 'messages') {
          if (Array.isArray(projected.system)) projected.system = [...projected.system, { type: 'text', text: privacyInstructions }]
          else projected.system = typeof projected.system === 'string' && projected.system
            ? `${projected.system}\n\n${privacyInstructions}` : privacyInstructions
        } else if (protocol === 'chat/completions' && Array.isArray(projected.messages)) {
          projected.messages = [{ role: 'system', content: privacyInstructions }, ...projected.messages]
        } else {
          const existing = typeof projected.instructions === 'string' ? projected.instructions : ''
          projected.instructions = existing ? `${existing}\n\n${privacyInstructions}` : privacyInstructions
        }
      }
      if (!plan.tokenPrefix) plan.dispose()
      return { payload: projected ?? payload, restore: plan.tokenPrefix ? plan : undefined, omitTrace: true, nerIncomplete, coverageIncomplete: plan.partial, async onDispatch() {
        if (!canDispatch()) return
        if (version !== preferenceVersion || (owner && !sameOwner(owner, active.currentOwner?.()))) return
        if (owner && durableAliases && active.store && aliases.size) {
          const at = Date.now()
          const entries = [...aliases].flatMap(([alias, category]) => {
            const original = finalPlan.auditValue(alias)
            return original ? [{ alias, category, original, at }] : []
          })
          await active.store.remember(owner, entries, () => active === config && sameOwner(owner, active.currentOwner?.()))
            .catch(() => log.warn('could not store local privacy mappings'))
        }
        if (report && projected && aliases.size) {
          try {
            if (hasCurrentTurnPrivacyReplacement(payload, JSON.parse(finalPlan.body), finalPlan.auditValue, attachmentAlias, feedbackScope)) {
              report({ masked: true })
            }
          } catch { /* Presentation never interrupts sending. */ }
        }
        const fresh = [...aliases].filter(([alias]) => !sentAliases.has(alias))
        for (const alias of aliases.keys()) sentAliases.add(alias)
        while (sentAliases.size > 4096) sentAliases.delete(sentAliases.values().next().value!)
        if (fresh.length) try {
          active.notify({ kind: 'masked', count: fresh.length, categories: [...new Set(fresh.map(([, category]) => category))] })
        } catch { /* A closed renderer never interrupts sending. */ }
      } }
    } catch (error) { plan?.dispose(); throw error }
  }
}
