import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { configureClientPrivacyModel, privacyNerStatus, scanClientPrivacy, stopClientPrivacyModel, type ModelSpan, type ModelSpans } from './client-privacy-model'
import { CLIENT_PRIVACY_TYPES, type ClientPrivacyNotice } from '../../../src/shared/ipc'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { clientPrivacySettings, createClientPrivacySession, deleteClientPrivacyMapping, installClientPrivacy, listClientPrivacyMappings, revealClientPrivacyMapping, setClientPrivacySettings } from './client-privacy'
import { queryXlsx } from '../../runtime/xlsx-analyzer'
import { createAttachmentAliasRegistry, createConversationAttachmentPrivacy } from '../../runtime/conversation-attachments'
import { extractAttachment } from '../../runtime/attachment-extractor'
import type { ConversationPrivacyStatus } from '../../../src/shared/conversation-privacy'
import { PiCodingAgentAdapter } from './pi-coding-agent-adapter'
import { guardGatewayResponse } from './gateway-response'
import { restoreGatewayCompletion } from './gateway-privacy-restore'
import { SharedPiSession } from './pi-shared-session'
import { prepareGatewayPrivacyBody, redactKnowledgeText, tokenPattern, visitClientPrivacyText } from './gateway-egress-privacy'
import { endResponse, writeResponseDelta } from '../../../scripts/responses-test-fixture'

// Explicit scope for tests of selectable categories, independent of application defaults.
const nameEnabledTypes = [...CLIENT_PRIVACY_TYPES.filter(type => type !== 'private_date' && type !== 'address')]
const fixturePhone = '13900001234'
const pattern = /\[\[SEP_PHONE_[a-f0-9]{16}_[a-f0-9]{12}\]\]/
const payload = { instructions: '固定配置，不显示在对照中', input: [{ role: 'user', content: [{ type: 'input_text', text: `手机号：${fixturePhone}；订单号：A-001` }] }] }

test('keeps the original payload when local privacy projection is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-privacy-fallback-'))
  const notices: unknown[] = []
  const uninstall = installClientPrivacy(dir, notice => notices.push(notice))
  try {
    await setClientPrivacySettings({ enabled: true, nerEnabled: false, types: ['phone'] })
    const unsupported = [{ type: 'input_text', text: `手机号：${fixturePhone}` }]
    const checked = await createClientPrivacySession('unavailable-projection')(unsupported)
    assert.equal(checked.payload, unsupported)
    assert.equal(checked.omitTrace, true)
    assert.equal(checked.coverageIncomplete, true)
    assert.equal(checked.restore, undefined)
    assert.deepEqual(notices, [])
  } finally { uninstall(); await rm(dir, { recursive: true, force: true }) }
})

test('reports actual replacement in the current turn, including pre-masked attachment data, but not historical hits or unchecked fragments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-privacy-status-'))
  installClientPrivacy(dir, () => {})
  try {
    await setClientPrivacySettings({ nerEnabled: false })
    const attachment = createAttachmentAliasRegistry()
    const alias = attachment.replace('phone', fixturePhone)!
    const id = '110105199001010010'
    const body = { messages: [
      { role: 'user', content: '旧消息：手机号：13900009876' },
      { role: 'assistant', content: '已收到' },
      { role: 'user', content: `邮箱：alice@example.com\n附件：${alias}` },
      { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ cells: [{ 身份证号: id }], text: alias }) },
    ] }
    const updates: Partial<ConversationPrivacyStatus>[] = []
    const prepare = createClientPrivacySession('privacy-status')
    const result = await prepare(body, undefined, 'chat/completions', undefined, attachment.lookup, undefined, status => updates.push(status))
    try {
      assert.equal(updates.length, 0)
      assert.ok(!JSON.stringify(result.payload).includes(id))
      assert.ok(JSON.stringify(result.payload).includes(alias))
      await result.onDispatch?.()
      await result.onDispatch?.()
      assert.deepEqual(updates.slice(), [{ masked: true }])
      assert.ok(JSON.stringify(body).includes(id))
      const run = async (messages: unknown[], scope?: Parameters<typeof prepare>[8]) => {
        updates.length = 0
        const checked = await prepare({ messages }, undefined, 'chat/completions', undefined, attachment.lookup, undefined, status => updates.push(status), undefined, scope)
        try { await checked.onDispatch?.(); return JSON.stringify(checked.payload) } finally { checked.restore?.dispose() }
      }
      const inline = `附件：${alias}`
      const context = `历史附件名称：alice@example.com\n\n${inline}`
      await run([{ role: 'user', content: [{ type: 'text', text: '核对附件' }, { type: 'text', text: context }] }],
        { turnContext: context, inlineAttachmentContext: inline })
      assert.deepEqual(updates, [{ masked: true }])
      const pastContext = '历史附件信息：手机号：13900003333'
      const wire = await run([...body.messages, { role: 'user', content: [{ type: 'text', text: '继续' }, { type: 'text', text: pastContext }] }], { turnContext: pastContext })
      assert.doesNotMatch(wire, /alice@example\.com|13900009876|13900003333/)
      assert.deepEqual(updates, [])
      await run([...body.messages, { role: 'user', content: '手机号：13900009876' }])
      assert.deepEqual(updates, [{ masked: true }])
      const historyPrefix = '历史记录：手机号：13900009876\n\n新的用户消息：\n'
      await run([{ role: 'user', content: historyPrefix + '继续' }], { historyPrefix })
      assert.deepEqual(updates, [])
      await run([{ role: 'user', content: historyPrefix + '手机号：13900009876' }], { historyPrefix })
      assert.deepEqual(updates, [{ masked: true }])
      await run([{ role: 'user', content: `引用旧占位符：${alias}` }])
      assert.deepEqual(updates, [])
      await run([{ role: 'user', content: '读附件' }, body.messages[3], { role: 'tool', tool_call_id: 'call_1', content: JSON.stringify({ text: alias }) }],
        { toolResultIds: new Set(['call_1']), attachmentResultIds: new Set(['call_1']) })
      assert.deepEqual(updates, [{ masked: true }])
      await run([body.messages[0], body.messages[1], { role: 'user', content: '继续' }, body.messages[3],
        { role: 'tool', tool_call_id: 'call_1', content: '{"text":"unfinished' }])
      assert.deepEqual(updates, [])
    } finally { result.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('carries equal field semantics across labeled text, CSV, TSV and arbitrary tool JSON', () => {
  const id = '110105199001010010', bank = '6225880000000012', order = '13900009999'
  const labels = ['手机号', '身份证号', '银行卡号', '订单号', '金额']
  const row = [fixturePhone, id, bank, order, '45.20']
  const cases = [labels.map((label, i) => `${label}：${row[i]}`).join('\n'),
    `"${labels.join('\",\"')}"\r\n"${row.join('\",\"')}"`, `${labels.join('\t')}\n${row.join('\t')}`,
    JSON.stringify([Object.fromEntries(labels.map((label, i) => [label, row[i]]))]),
    JSON.stringify({ columns: labels, rows: [row] }),
  ]
  for (const output of cases) {
    const body = JSON.stringify({ input: [{ type: 'function_call', call_id: 'fixture', name: 'new_data_tool', arguments: '{}' },
      { type: 'function_call_output', call_id: 'fixture', output }] })
    const result = prepareGatewayPrivacyBody(body)
    try {
      const text = (JSON.parse(result.body) as { input: [{}, { output: string }] }).input[1].output
      assert.ok(![fixturePhone, id, bank].some(value => text.includes(value)))
      assert.ok(text.includes(order) && text.includes('45.20'))
      assert.deepEqual([...text.matchAll(tokenPattern)].map(match => match[1]), ['PHONE', 'IDENTITY', 'BANK'])
      assert.deepEqual([...text.matchAll(tokenPattern)].map(match => result.restoreText(match[0])), row.slice(0, 3))
    } finally { result.dispose() }
  }
})

test('keeps table field meanings separate across sheets, reordered columns and later headers', () => {
  const id = '110105199001010010', bank = '6225880000000012', order = '13900009999'
  const first = `[联系人]\nA1: 联系人资料\nA3: 金额\tB3: 手机号\tC3: 订单号\nA4: 45.20\tB4: ${fixturePhone}\tC4: ${order}`
  const second = `[结算]\nA8: 银行卡号\tB8: 身份证号\nA9: ${bank}\tB9: ${id}\nA20: 订单号\tB20: 金额\nA21: ${order}\tB21: 31.25`
  const original = `${first}\n\n${second}`
  const result = prepareGatewayPrivacyBody(JSON.stringify({ input: original }))
  try {
    const text = JSON.parse(result.body).input as string
    assert.ok(![fixturePhone, id, bank].some(value => text.includes(value)))
    assert.deepEqual([...text.matchAll(tokenPattern)].map(match => match[1]), ['PHONE', 'BANK', 'IDENTITY'])
    assert.ok(text.includes(`C4: ${order}`) && text.includes(`A21: ${order}\tB21: 31.25`))
  } finally { result.dispose() }
})

test('scans bracket-headed tool prose without treating broken JSON as prose', () => {
  const heading = '[工作表]\n请问林小禾。'
  const input = { input: [{ type: 'function_call_output', output: JSON.stringify({ text: heading }) },
    { type: 'function_call_output', output: '{"text":"unfinished' }] }
  const seen: string[] = []
  visitClientPrivacyText(input, text => { seen.push(text); return text })
  assert.deepEqual(seen, [heading])
})

test('xlsx source fields survive data-only ranges and grouped results without changing model JSON schema', async () => {
  const data = Buffer.from(`联系记录\n请核对\n手机号,身份证号,银行卡号,金额\n${fixturePhone},110105199001010010,6225880000000012,45.20\n`)
  const sheet = 'Sheet1'
  for (const query of [{ operation: 'xlsx_read_range', sheet, range: 'A4:D4' },
    { operation: 'xlsx_analyze', sheet, range: 'A4:D4', kind: 'group_sum', columns: ['A', 'B', 'C'], valueColumn: 'D' }] as const) {
    const { privacyFields, privacyScanBlocks, ...result } = await queryXlsx(data, { ...query, ...(query.columns ? { columns: [...query.columns] } : {}) } as Parameters<typeof queryXlsx>[1], 'csv')
    assert.ok(!privacyScanBlocks || privacyScanBlocks.every(block => block.targets.length > 0))
    assert.equal(privacyFields?.length, 3)
    const output = JSON.stringify(result)
    const body = JSON.stringify({ input: [{ type: 'function_call', call_id: 'fixture', name: 'xlsx_file', arguments: JSON.stringify({ path: 'contacts.csv', ...query }) },
      { type: 'function_call_output', call_id: 'fixture', output }] })
    const projected = prepareGatewayPrivacyBody(body, undefined, undefined, undefined, undefined, undefined,
      (value, id) => value === output && id === 'fixture' ? privacyFields : undefined)
    try {
      const wire = JSON.parse(projected.body).input[1].output as string
      assert.ok(![fixturePhone, '110105199001010010', '6225880000000012'].some(value => wire.includes(value)))
      assert.ok(wire.includes('45.2') && !wire.includes('privacyFields'))
      assert.deepEqual([...wire.matchAll(tokenPattern)].map(match => match[1]), ['PHONE', 'IDENTITY', 'BANK'])
    } finally { projected.dispose() }
  }
})

test('keeps coarse cities in real XLSX and XLS uploads and their tool results without suppressing detailed addresses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-coarse-cities-'))
  const uninstall = installClientPrivacy(dir, () => {})
  const { createRequire } = await import('node:module')
  const { documentMediaType } = await import('../../../src/shared/document-formats')
  const xlsx = createRequire(import.meta.url)('xlsx') as typeof import('xlsx')
  const book = xlsx.utils.book_new(), detail = '合成柳岸路81号'
  xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet([['所在城市', '详细地址'], ['杭州', detail], ['上海', '']]), 'Cities')
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => ['杭州', detail].flatMap(value =>
    [...text.matchAll(new RegExp(value, 'gu'))].map(match => [match.index!, match.index! + value.length, 'address'] as ModelSpan)))
  try {
    await setClientPrivacySettings({ enabled: true, types: ['address'], nerEnabled: true })
    for (const format of ['xlsx', 'xls'] as const) {
      const bytes = new Uint8Array(xlsx.write(book, { type: 'buffer', bookType: format }))
      const mediaType = documentMediaType(format)!
      const extraction = await extractAttachment(mediaType, bytes)
      const aliases = createAttachmentAliasRegistry()
      const privacy = createConversationAttachmentPrivacy(new AbortController().signal, clientPrivacySettings, async text => (await scan([text]))[0], aliases)
      const file = { attachmentId: format, sha256: format, displayName: `fixture.${format}`, mediaType, byteLength: bytes.length,
        extractionStatus: extraction.status, extractedText: extraction.text, privacyFields: extraction.privacyFields, privacyScanRanges: extraction.privacyScanRanges }
      const draft = await privacy.draft(file)
      assert.match(draft.text ?? '', /杭州[\s\S]*上海/u)
      assert.match(draft.text ?? '', /\[\[SEP_ADDRESS_/u)
      assert.doesNotMatch(draft.text ?? '', /合成柳岸路81号/u)
      const inline = `【已授权附件内容】\n${await privacy.inlineContext([file])}`
      const prepare = createClientPrivacySession(`city-${format}`, scan)
      const inlineRequest = { input: [{ role: 'user', content: [{ type: 'input_text', text: '独立文字：杭州' }, { type: 'input_text', text: inline }] }] }
      const inlinePlan = await prepare(inlineRequest, undefined, 'responses', undefined, aliases.lookup, undefined, undefined, undefined,
        { inlineAttachmentContext: inline, turnContext: inline })
      try {
        const wire = (inlinePlan.payload as typeof inlineRequest).input[0].content
        assert.match(wire[0].text, /\[\[SEP_ADDRESS_/u, 'the same text outside the city cell is still eligible for address NER')
        assert.match(wire[1].text, /杭州[\s\S]*上海/u)
      } finally { inlinePlan.restore?.dispose() }
      const query = { operation: 'xlsx_read_range', sheet: 'Cities', range: 'A2:B3' } as const
      const { privacyFields, privacyScanBlocks, ...page } = await queryXlsx(bytes, query, format)
      const io = JSON.stringify(page)
      const request = { input: [{ type: 'function_call', call_id: 'cities', name: 'xlsx_file', arguments: JSON.stringify({ path: `fixture.${format}`, ...query }) },
        { type: 'function_call_output', call_id: 'cities', output: io }] }
      const plan = await prepare(request, undefined, 'responses', undefined, undefined, t => t === io ? privacyFields : undefined,
        undefined, t => t === io ? privacyScanBlocks : undefined)
      try {
        const result = (plan.payload as typeof request).input[1].output!
        assert.match(result, /杭州[\s\S]*上海/u)
        assert.match(result, /\[\[SEP_ADDRESS_/u)
        assert.doesNotMatch(result, /合成柳岸路81号/u)
      } finally { plan.restore?.dispose() }
    }
  } finally { uninstall(); await rm(dir, { recursive: true, force: true }) }
})

test('shares source-anchored scan context across CSV attachments and paged results without exporting extra cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-sheet-context-'))
  installClientPrivacy(dir, () => {})
  const name = '林小禾', privateNeighbor = '本机上下文勿出站'
  const bytes = Buffer.from(['联系人,业务备注', ...Array.from({ length: 35 }, (_, i) => `${i === 32 ? name : '甲乙'},${i === 32 ? privateNeighbor : '记录'}`)].join('\n'))
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => {
    const at = text.indexOf(name)
    return at >= 0 && text.includes('联系人') && text.includes(privateNeighbor) ? [[at, at + name.length, 'person']] : []
  })
  try {
    await setClientPrivacySettings({ types: ['person'], nerEnabled: true })
    const extraction = await extractAttachment('text/csv', bytes)
    assert.equal(extraction.status, 'ready')
    const signal = new AbortController().signal
    const attachment = createConversationAttachmentPrivacy(signal, clientPrivacySettings,
      async text => (await scan([text]))[0])
    const draft = await attachment.draft({ attachmentId: 'fixture', sha256: 'fixture', displayName: 'test.csv', mediaType: 'text/csv',
      byteLength: bytes.length, extractionStatus: extraction.status, extractedText: extraction.text,
      privacyFields: extraction.privacyFields, privacyScanRanges: extraction.privacyScanRanges })
    assert.ok(draft.text && !draft.text.includes(name))
    const prepare = createClientPrivacySession('sheet-context', scan)
    for (const range of ['A34:A34', 'A32:A36']) {
      const query = { operation: 'xlsx_read_range', sheet: 'Sheet1', range } as const
      const { privacyFields, privacyScanBlocks, ...result } = await queryXlsx(bytes, query, 'csv')
      assert.ok(privacyScanBlocks?.some(block => block.text.includes(name) && block.text.includes('联系人')))
      const output = JSON.stringify(result)
      for (const protocol of ['responses', 'chat/completions', 'messages'] as const) {
        const args = { path: 'test.csv', ...query }, id = 'call_sheet'
        const messages = protocol === 'responses' ? { input: [{ type: 'function_call', name: 'xlsx_file', call_id: id, arguments: JSON.stringify(args) }, { type: 'function_call_output', call_id: id, output }] }
          : protocol === 'chat/completions' ? { messages: [{ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'xlsx_file', arguments: JSON.stringify(args) } }] }, { role: 'tool', tool_call_id: id, content: output }] }
            : { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id, name: 'xlsx_file', input: args }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: output }] }] }] }
        const plan = await prepare(messages, undefined, protocol, undefined, undefined, text => text === output ? privacyFields : undefined,
          undefined, (text, call) => text === output && call === id ? privacyScanBlocks : undefined)
        try {
          const wire = JSON.stringify(plan.payload)
          assert.ok(!wire.includes(name) && !wire.includes(privateNeighbor) && !wire.includes('privacyScanBlocks'))
          const aliases = [...new Set([...wire.matchAll(tokenPattern)].filter(match => match[1] === 'PERSON').map(match => match[0]))]
          assert.ok(aliases.length)
          // 小样本列也会按比例推断：同列的「甲乙」一并替换，还原必须回到各单元格原值。
          for (const alias of aliases) assert.ok(['林小禾', '甲乙'].includes(plan.restore?.restoreText(alias) ?? ''))
          assert.ok(aliases.some(alias => plan.restore?.restoreText(alias) === name))
        } finally { plan.restore?.dispose() }
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('uses the configured column threshold across attachment, paged workbook, JSON and single-column tool text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-column-mode-'))
  const uninstall = installClientPrivacy(dir, () => {})
  const signal = new AbortController().signal
  const names = '林小禾 沈云舟 白沐 许知遥 周沐辰 顾安宁 陈洛 江宁 袁小雨 夏朝阳 赵子昂 梁书言 程一诺 韩见秋 唐清 和雨 苏行 宁夕'.split(' ')
  const direct = names.slice(0, 3)
  const small = [...names.slice(0, 7), '宁']
  const later = small.slice(direct.length)
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => direct.flatMap(name => {
    const at = text.indexOf(name)
    return at < 0 ? [] : [[at, at + name.length, 'person']]
  }))
  const bytes = Buffer.from(['经办,事项', ...small.map(name => `${name},采购`)].join('\n'))
  const extract = await extractAttachment('text/csv', bytes)
  const file = { attachmentId: 'fixture', sha256: 'fixture', displayName: 'fixture.csv', mediaType: 'text/csv', byteLength: bytes.length,
    extractionStatus: extract.status, extractedText: extract.text, privacyFields: extract.privacyFields, privacyScanRanges: extract.privacyScanRanges }
  const sheets = await queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Sheet1', range: 'A5:A9' }, 'csv')
  const { privacyFields, privacyScanBlocks, ...page } = sheets
  const id = 'column_test'
  const run = async (output: string, native = false) => {
    const request = { input: [{ type: 'function_call', call_id: id, name: 'fixture_reader', arguments: '{}' }, { type: 'function_call_output', call_id: id, output }] }
    const prepared = await createClientPrivacySession(id, scan)(request, signal, 'responses', undefined, undefined,
      native ? () => privacyFields : undefined, undefined, native ? () => privacyScanBlocks : undefined)
    try {
      const value = (prepared.payload as typeof request).input[1].output!
      assert.equal(prepared.restore?.restoreText(value) ?? value, output)
      return value
    } finally { prepared.restore?.dispose() }
  }
  const wrap = (values: string[]) => ['Results:', '经办', '-----', ...values, `Total rows: ${values.length}`].join('\n')
  try {
    assert.equal((await clientPrivacySettings()).columnThreshold, 0.35)
    await setClientPrivacySettings({ types: ['person'], nerEnabled: true })
    for (const threshold of [0.35, 0.65, 1] as const) {
      await setClientPrivacySettings({ columnThreshold: threshold })
      assert.equal((await clientPrivacySettings()).columnThreshold, threshold)
      const privacy = createConversationAttachmentPrivacy(signal, clientPrivacySettings, async text => (await scan([text]))[0])
      const draft = await privacy.draft(file)
      assert.ok('text' in draft && draft.text)
      const fromPage = await run(JSON.stringify(page), true)
      for (const name of direct) assert.ok(!fromPage.includes(name))
      for (const output of [draft.text, fromPage, await run(wrap(small)),
        await run(JSON.stringify({ columns: ['经办'], rows: small.map(name => [name]) })),
        await run(JSON.stringify({ rows: small.map(name => ({ 经办: name })) }))]) {
        for (const name of later) assert.equal(output.includes(name), threshold !== 0.35)
      }
      assert.ok(!draft.text.includes(names[0])) // Disabling supplementation keeps direct NER hits.
    }
    await setClientPrivacySettings({ columnThreshold: 0.35 })
    const mixed = await run(wrap([...small.slice(0, -1), '某某有限公司']))
    assert.ok(mixed.includes('某某有限公司') && mixed.includes(later[0]) && !mixed.includes(names[0]))
    const belowThreshold = await run(wrap([...small, names[8], ...Array<string>(20).fill(names[0])]))
    assert.ok(belowThreshold.includes(later[0]) && !belowThreshold.includes(names[0])) // 3 of 9 distinct values.
    const tiny = await run(wrap([names[0], later[0]]))
    assert.ok(!tiny.includes(names[0]) && !tiny.includes(later[0])) // 1 of 2 is enough at 35%.
    await setClientPrivacySettings({ columnThreshold: 0.65 })
    assert.ok(!(await run(wrap([...direct, later[0]]))).includes(later[0])) // 3 of 4 is enough at 65%.
    await setClientPrivacySettings({ nerEnabled: false })
    assert.equal(await run(wrap(names)), wrap(names))
  } finally { uninstall(); await rm(dir, { recursive: true, force: true }) }
})

test('uses shared row context for bank-like records across workbooks, JSON and wrapped text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-record-context-'))
  const restoreSettings = installClientPrivacy(dir, () => {})
  const bank = '0012345678901234567', sameDigits = '13900006789', name = '林小禾'
  const fields = ['经办', '对方账号', '交易流水号', '摘要']
  const row = [name, bank, sameDigits, '采购']
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => {
    if (!text.includes('经办: ') || !text.includes('摘要: 采购')) return []
    return [[text.indexOf(name), text.indexOf(name) + name.length, 'person'],
      [text.indexOf(sameDigits), text.indexOf(sameDigits) + sameDigits.length, 'phone']]
  })
  const bytes = Buffer.from([fields.join('\t'), row.join('\t')].join('\n'))
  const wrapped = `Results:\r\n${fields.join('\t')}\r\n--------\r\n${row.join('\t')}\r\nTotal rows: 1\r\n`
  const single = `Results:\n对方账号\n--------\n${bank}\nTotal rows: 1\n`
  const req = (output: string) => ({ input: [{ type: 'function_call', name: 'arbitrary_reader', call_id: 'record_test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'record_test', output }] })
  try {
    await setClientPrivacySettings({ types: ['bank', 'person', 'phone'], nerEnabled: false })
    const prepare = createClientPrivacySession('record-context', scan)
    const singlePlan = await prepare(req(single))
    try {
      const text = (singlePlan.payload as ReturnType<typeof req>).input[1].output!
      assert.ok(!text.includes(bank) && text.includes('Total rows: 1'))
      assert.equal(singlePlan.restore?.restoreText(text), single)
    } finally { singlePlan.restore?.dispose() }
    await setClientPrivacySettings({ nerEnabled: true })
    const extraction = await extractAttachment('text/tab-separated-values', bytes)
    assert.equal(extraction.status, 'ready')
    const attachment = createConversationAttachmentPrivacy(new AbortController().signal, clientPrivacySettings, async text => (await scan([text]))[0])
    const draft = await attachment.draft({ attachmentId: 'record', sha256: 'record', displayName: 'record.tsv', mediaType: 'text/tab-separated-values',
      byteLength: bytes.length, extractionStatus: extraction.status, extractedText: extraction.text, privacyFields: extraction.privacyFields, privacyScanRanges: extraction.privacyScanRanges })
    const verify = (text: string) => {
      assert.ok(!text.includes(bank) && !text.includes(name))
      assert.ok(text.includes(sameDigits) && text.includes('采购'))
      assert.deepEqual([...text.matchAll(tokenPattern)].map(match => match[1]).sort(), ['BANK', 'PERSON'])
    }
    verify(draft.text!)
    for (const output of [wrapped, JSON.stringify({ columns: fields, rows: [row] }), JSON.stringify({ data: [Object.fromEntries(fields.map((field, i) => [field, row[i]]))] })]) {
      const plan = await prepare(req(output))
      try { verify((plan.payload as ReturnType<typeof req>).input[1].output!) } finally { plan.restore?.dispose() }
    }
    const { privacyFields, privacyScanBlocks, ...result } = await queryXlsx(bytes, { operation: 'xlsx_read_range', sheet: 'Sheet1', range: 'A2:D2' }, 'tsv')
    const output = JSON.stringify(result), args = { path: 'record.tsv', operation: 'xlsx_read_range', sheet: 'Sheet1', range: 'A2:D2' }
    const request = req(output)
    request.input[0] = { type: 'function_call', name: 'xlsx_file', call_id: 'record_test', arguments: JSON.stringify(args) }
    const tool = await prepare(request, undefined, 'responses', undefined, undefined, () => privacyFields, undefined, () => privacyScanBlocks)
    try { verify((tool.payload as ReturnType<typeof req>).input[1].output!) } finally { tool.restore?.dispose() }
  } finally { restoreSettings(); await rm(dir, { recursive: true, force: true }) }
})

test('never applies whole-table NER hits that cross a cell boundary or land in a business column', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-tsv-cells-'))
  const restoreSettings = installClientPrivacy(dir, () => {})
  const address = '浙江省杭州市西湖区文三路100号3幢501室'
  const output = ['Results:', '', '订单号\t收货地址\t金额', '------', `DD202612200001\t${address}\t7128.5`, '', 'Total rows: 1'].join('\n')
  // Whole-table forms (with tabs) get detections that bridge the tab into 金额 and split a number.
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => {
    if (text.includes('\t')) {
      const detail = text.indexOf('文三路')
      const tabEnd = text.indexOf('7128.5') + '7128.5'.length
      const digit = text.indexOf('7128.5') + 1
      const hits: ModelSpan[] = []
      if (detail >= 0 && tabEnd > detail) hits.push([detail, tabEnd, 'address'])
      if (digit > 0) hits.push([digit, digit + 3, 'address'])
      return hits
    }
    const at = text.indexOf(address)
    return at >= 0 ? [[at, at + address.length, 'address']] : []
  })
  const req = (text: string) => ({ input: [{ type: 'function_call', name: 'database_execute', call_id: 'db_cells', arguments: JSON.stringify({ args: ['query', 'SELECT 1'] }) },
    { type: 'function_call_output', call_id: 'db_cells', output: text }] })
  try {
    await setClientPrivacySettings({ types: ['address'], nerEnabled: true })
    const plan = await createClientPrivacySession('tsv-cells', scan)(req(output))
    try {
      const wire = (plan.payload as ReturnType<typeof req>).input[1].output!
      const row = wire.split('\n').find(line => line.startsWith('DD202612200001'))!
      assert.equal(row.split('\t').length, 3)
      assert.ok(row.endsWith('\t7128.5'))
      assert.ok(!wire.includes('文三路100号3幢501室'))
      assert.deepEqual([...wire.matchAll(tokenPattern)].map(match => match[1]), ['ADDRESS'])
      assert.equal(plan.restore?.restoreText(wire), output)
    } finally { plan.restore?.dispose() }
  } finally { restoreSettings(); await rm(dir, { recursive: true, force: true }) }
})

test('projects database TSV cell hits back into the exact wire text across protocols', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-db-tsv-'))
  const uninstall = installClientPrivacy(dir, () => {})
  const args = { args: ['query', 'SELECT * FROM fixture'] }
  const marker = '林小禾', phone = '13900001234'
  const long = '备'.repeat(850) + '😀' + marker + '尾'
  const row = (a: string, b: string, note: string) => `${a}\t${b}\t${phone}\t0012.50\t${note}\t${phone}`
  const wrap = (header: string, rows: string[], count = rows.length) => ['Results:', '', header, '-------', ...rows, '', `Total rows: ${count}`].join('\r\n')
  const source = wrap('经办\t经办\t订单号\t金额\t备注\t手机号', [row(marker, '采购部', long), row('甲乙', '仓库', '备注"含引号'), row('丙丁', '', '普通')])
  const scanInputs: string[] = []
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text => {
    scanInputs.push(text)
    if (!/^(?:经办|备注): /u.test(text)) return []
    const at = text.indexOf(marker)
    return at < 0 ? [] : [[at, at + marker.length, 'person']]
  })
  const responses = (output: string) => ({ input: [{ type: 'function_call', call_id: 'db', name: 'database_execute', arguments: JSON.stringify(args) },
    { type: 'function_call_output', call_id: 'db', output }] })
  const chat = (content: string) => ({ messages: [{ role: 'assistant', tool_calls: [{ id: 'db', function: { name: 'database_execute', arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: 'db', content }] })
  const messages = (text: string) => ({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'db', name: 'database_execute', input: args }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'db', content: [{ type: 'text', text }] }] }] })
  try {
    await setClientPrivacySettings({ enabled: true, nerEnabled: true, types: ['person', 'phone'], columnThreshold: 0.35 })
    for (const [protocol, request, read] of [
      ['responses', responses, value => (value as ReturnType<typeof responses>).input[1].output!],
      ['chat/completions', chat, value => (value as ReturnType<typeof chat>).messages.find(message => message.role === 'tool')!.content!],
      ['messages', messages, value => ((value as { messages: Array<{ content: Array<{ content?: Array<{ text: string }> }> }> }).messages[1].content[0].content!)[0].text],
    ] as const satisfies readonly (readonly ['responses' | 'chat/completions' | 'messages', (text: string) => unknown, (value: unknown) => string])[]) {
      const payload = request(source)
      const plan = await createClientPrivacySession(`db-${protocol}`, scan)(payload, undefined, protocol)
      try {
        const wire = read(plan.payload)
        assert.equal(read(payload), source)
        assert.equal(typeof wire, 'string', protocol)
        assert.equal(plan.restore?.restoreText(wire) === source, true, protocol)
        assert.equal(plan.coverageIncomplete, false, protocol)
        assert.doesNotMatch(wire, /林小禾|经办: |备注: /u)
        const rows = wire.split('\r\n').slice(4, 7).map(line => line.split('\t'))
        assert.deepEqual(rows.map(r => r.slice(1, 4)), [['采购部', phone, '0012.50'], ['仓库', phone, '0012.50'], ['', phone, '0012.50']])
        assert.match(rows[0][0], /\[\[SEP_PERSON_/u)
        assert.match(rows[0][4], /😀\[\[SEP_PERSON_/u)
        assert.equal(rows[1][4], '备注"含引号')
        assert.ok(rows.every(r => /^\[\[SEP_PHONE_/.test(r[5])))
      } finally { plan.restore?.dispose() }
    }
    assert.ok(scanInputs.filter(text => text.startsWith('备注: ') && text.includes('备')).length >= 4)
    assert.ok(scanInputs.some(text => text.startsWith('备注: ') && text.includes('😀' + marker)))
    assert.ok(!scanInputs.some(text => text.includes('\t') || text.startsWith('Results:')))

    const malformed = wrap('备注\t金额', [`手机号：${phone}\t附加制表符\t0012.50`, '额外换行'], 1)
    const degraded = await createClientPrivacySession('db-malformed', async texts => texts.map(() => []))(responses(malformed))
    try {
      const wire = (degraded.payload as ReturnType<typeof responses>).input[1].output!
      assert.equal(degraded.coverageIncomplete, true)
      assert.doesNotMatch(wire, /13900001234/u)
      assert.equal(degraded.restore?.restoreText(wire), malformed)
    } finally { degraded.restore?.dispose() }
    const stillRules = await createClientPrivacySession('db-rules-only', async () => undefined)(responses(source))
    try {
      const wire = (stillRules.payload as ReturnType<typeof responses>).input[1].output!
      assert.equal(stillRules.nerIncomplete, true)
      assert.match(wire, /\[\[SEP_PHONE_/u)
      assert.match(wire, /\t13900001234\t0012\.50\t/u)
      assert.equal(stillRules.restore?.restoreText(wire), source)
    } finally { stillRules.restore?.dispose() }
  } finally { uninstall(); await rm(dir, { recursive: true, force: true }) }
})

test('keeps confirmed administrative names without exempting bare names, markets or explicit name fields', () => {
  const names = ['宁波', '宁波市', '浙江', '吉林', '广西', '宁波', '宁波', '宁波', '宁波', '虚构', '合成柳岸路81号']
  const parts = ['收货地：宁波市', '地区：宁波市', '浙江省', '吉林市', '广西壮族自治区', '联系人：宁波市', '裸词：宁波',
    '宁波市场', '宁波省', '虚构市', '住址：宁波市合成柳岸路81号']
  const source = parts.join('；')
  let offset = 0
  const hits = parts.map((part, i): ModelSpan => {
    const start = offset + part.indexOf(names[i]); offset += part.length + 1
    return [start, start + names[i].length, i === parts.length - 1 ? 'address' : 'person']
  })
  assert.equal(redactKnowledgeText(source, hits, ['person', 'address']).markdown,
    '收货地：宁波市；地区：宁波市；浙江省；吉林市；广西壮族自治区；联系人：[姓名已隐藏]市；裸词：[姓名已隐藏]；[姓名已隐藏]市场；[姓名已隐藏]省；[姓名已隐藏]市；住址：宁波市[地址已隐藏]')
})

test('reuses rules and column inference for structured Python stdout without changing legacy output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sep-python-table-privacy-'))
  const uninstall = installClientPrivacy(dir, () => {})
  const parsed = { columns: ['经办', '姓名', '所在城市', '手机号', '订单号', '金额'],
    rows: [['林小禾', '宁波市', '宁波市', fixturePhone, fixturePhone, 12.5], ['甲乙', '王小雨', '杭州市', '13800000002', 'ORDER-002', 20]] }
  const envelope = (stdout: string) => ({ outcome: { state: 'completed' }, execution: { status: 'finished', exitCode: 0, truncated: false, stdout, stderr: '' },
    export: { status: 'not_requested', files: [] } })
  const request = (stdout: string) => ({ input: [
    { type: 'function_call', call_id: 'python-table', name: 'run_python', arguments: JSON.stringify({ code: 'print()' }) },
    { type: 'function_call_output', call_id: 'python-table', output: JSON.stringify(envelope(stdout)) },
  ] })
  const scan = async (texts: readonly string[]): Promise<ModelSpan[][]> => texts.map(text =>
    [...text.matchAll(/林小禾|宁波市|杭州市/gu)].map(hit => [hit.index!, hit.index! + hit[0].length, 'person']))
  try {
    await setClientPrivacySettings({ enabled: true, types: ['phone', 'person'], nerEnabled: true, columnThreshold: 0.35 })
    const prepare = createClientPrivacySession('python-table', scan)
    const original = request(JSON.stringify(parsed))
    const plan = await prepare(original)
    try {
      const wire = (plan.payload as typeof original).input[1].output!
      const masked = JSON.parse(JSON.parse(wire).execution.stdout) as typeof parsed
      assert.deepEqual(masked.columns, parsed.columns)
      assert.match(String(masked.rows[0][0]), /\[\[SEP_PERSON_/u)
      assert.match(String(masked.rows[1][0]), /\[\[SEP_PERSON_/u)
      assert.match(String(masked.rows[0][1]), /\[\[SEP_PERSON_/u)
      assert.deepEqual(masked.rows.map(row => row[2]), ['宁波市', '杭州市'])
      for (const row of masked.rows) assert.match(String(row[3]), /\[\[SEP_PHONE_/u)
      assert.deepEqual(masked.rows.map(row => row.slice(4)), parsed.rows.map(row => row.slice(4)))
      assert.equal(plan.restore?.restoreText(wire), original.input[1].output)
    } finally { plan.restore?.dispose() }
    const legacy = request(`手机号  订单号\n${fixturePhone}  ORDER-001`)
    const unchanged = await prepare(legacy)
    try { assert.deepEqual(unchanged.payload, legacy) } finally { unchanged.restore?.dispose() }
  } finally { uninstall(); await rm(dir, { recursive: true, force: true }) }
})

test('uses the original text for NER and merges rule-only, NER-only and duplicate matches across entrances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-original-'))
  installClientPrivacy(dir, () => {})
  const types = ['phone', 'person', 'credential'] as const
  const name = '李小禾', key = 'fixture_secret_123456'
  const source = `复述一遍5 ${name}要配置接口，API 密钥是 ${key}；手机号：${fixturePhone}`
  const span = (value: string, kind: ModelSpan[2]): ModelSpan => [source.indexOf(value), source.indexOf(value) + value.length, kind]
  const hits = [span(name, 'person'), span(fixturePhone, 'phone')]
  const request = { input: [user(source), { type: 'function_call_output', call_id: 'fixture', output: source }] }
  const before = JSON.stringify(request)
  try {
    await setClientPrivacySettings({ types: [...types], nerEnabled: true })
    const run = createClientPrivacySession('original', async texts => {
      assert.deepEqual(texts, [source])
      return [hits]
    })
    const result = await run(request)
    try {
      const wire = (result.payload as typeof request).input
      const chat = (wire[0] as ReturnType<typeof user>).content[0].text
      const tool = (wire[1] as { output: string }).output
      assert.equal(chat, tool)
      assert.deepEqual([...chat.matchAll(tokenPattern)].map(match => match[1]), ['PERSON', 'CREDENTIAL', 'PHONE'])
      const mask = (text: string) => text.replace(tokenPattern, (_, kind) => `[${kind}]`)
      assert.equal(mask(chat), redactKnowledgeText(source, hits, types, kind => `[${kind.toUpperCase()}]`).markdown)
      assert.equal(JSON.stringify(request), before)
    } finally { result.restore?.dispose() }
    const degraded = await createClientPrivacySession('unavailable', async () => undefined)(request)
    try {
      assert.equal(degraded.nerIncomplete, true)
      const wire = JSON.stringify(degraded.payload)
      assert.ok(wire.includes(name) && !wire.includes(key) && !wire.includes(fixturePhone))
    } finally { degraded.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a candidate recognizer shares rule overlap resolution and preserves its original offsets', () => {
  const code = 'CUST-00042'
  const input = `客户内部标记：${code}；手机号：${fixturePhone}。`
  const body = JSON.stringify({ input })
  const projected = prepareGatewayPrivacyBody(body, undefined, undefined, text => {
    assert.equal(text, input)
    const start = text.indexOf(code), phone = text.indexOf(fixturePhone)
    return [
      { kind: 'account', start, end: start + code.length, source: 'custom', score: 0.6 },
      { kind: 'person', start: phone, end: phone + fixturePhone.length, source: 'ner' },
      { kind: 'email', start: -1, end: 2, source: 'column' },
    ]
  })
  try {
    assert.equal(projected.fallback, false)
    const text = JSON.parse(projected.body).input
    assert.deepEqual([...text.matchAll(tokenPattern)].map(match => match[1]), ['ACCOUNT', 'PHONE'])
    assert.equal(projected.restoreText(text), input)
  } finally { projected.dispose() }
})

test('merges paragraph and full-context NER hits in original coordinates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-context-'))
  installClientPrivacy(dir, () => {})
  const first = '复述一遍：5 赵敏要配置接口。'
  const second = '下一条记录：请联系林小禾。'
  const text = `${first}\r\n \r\n${second}`
  const batches: string[] = []
  const run = createClientPrivacySession('paragraphs', async texts => texts.map(part => {
    batches.push(part)
    const name = part === first ? '赵敏' : part === text ? '林小禾' : ''
    const start = part.indexOf(name)
    return name ? [[start, start + name.length, 'person']] : []
  }))
  try {
    await setClientPrivacySettings({ types: ['person'] })
    const result = await run({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] }, undefined, 'chat/completions')
    try {
      assert.deepEqual(batches, [text, first, second])
      const wire = JSON.stringify(result.payload)
      assert.doesNotMatch(wire, /赵敏|林小禾/u)
      assert.equal([...wire.matchAll(tokenPattern)].length, 2)
      assert.equal(result.nerIncomplete, false)
    } finally { result.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('automatically masks by default, deduplicates notices, and preserves saved settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-settings-'))
  const notices: ClientPrivacyNotice[] = []
  const notify = (notice: ClientPrivacyNotice) => { notices.push(notice) }
  installClientPrivacy(dir, notify)
  try {
    assert.equal((await clientPrivacySettings()).enabled, true)
    const prepare = createClientPrivacySession('first-test')
    const masked = await prepare(payload)
    const wire = JSON.stringify(masked.payload)
    const alias = wire.match(pattern)?.[0]
    assert.ok(alias && !wire.includes(fixturePhone) && wire.includes('A-001'))
    assert.equal(masked.restore?.restoreText(alias), fixturePhone)
    const instructions = (masked.payload as typeof payload).instructions
    assert.ok(instructions.startsWith(payload.instructions + '\n\n'))
    assert.match(instructions, /本机隐私保护.*占位符.*映射只在客户端/u)
    const typeLegend = instructions.split('\n').find(line => line.startsWith('类型对照：'))
    assert.equal(typeLegend, '类型对照：BANK=金融账号；IDENTITY=身份证号；PHONE=手机号；ADDRESS=详细住址；EMAIL=邮箱；ACCOUNT=个人账号；IP_ADDRESS=个人 IP；URL=私人链接；CREDENTIAL=凭证；PRIVATE_DATE=个人日期时间；PERSON=姓名。')
    assert.match(instructions, /后面的标识不代表原值，不要按其字符或数字外观推断类型/u)
    assert.match(instructions, /遵守原工具的参数结构和用户授权/u)
    assert.match(instructions, /凭证也可在用户已授权的本机工具调用前恢复/u)
    assert.ok(!instructions.includes(alias) && !instructions.includes(fixturePhone))
    const clean = { instructions: '保留现有指令', input: [user('收到，谢谢')] }
    assert.equal((await prepare(clean)).payload, clean)
    assert.equal(notices.length, 0)
    await masked.onDispatch?.()
    await masked.onDispatch?.()
    masked.restore?.dispose()
    const reused = await prepare(payload)
    assert.equal(JSON.stringify(reused.payload), wire)
    await reused.onDispatch?.()
    assert.deepEqual(notices, [{ kind: 'masked', count: 1, categories: ['手机号'] }])
    reused.restore?.dispose()
    await setClientPrivacySettings({ enabled: false })
    installClientPrivacy(dir, notify)
    const disabled = await prepare(payload)
    assert.equal(disabled.payload, payload)
    assert.equal(disabled.omitTrace, true)
    assert.equal(disabled.onDispatch, undefined)
    await writeFile(join(dir, 'client-privacy.json'), JSON.stringify({ enabled: false, ask: false }))
    const migrated = await clientPrivacySettings()
    assert.equal(migrated.enabled, false)
    assert.equal(Object.hasOwn(migrated, 'notify'), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('reuses dispatched aliases across concurrent conversations and vault reopening, but not across accounts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-aliases-'))
  const cipher = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
  const firstOwner = { enterpriseId: 'org', memberId: 'member', revision: 1 }
  let owner = firstOwner
  const install = () => installClientPrivacy(dir, () => {}, () => owner, cipher)
  install()
  const email = 'alias-fixture@example.test'
  const withEmail = { ...payload, input: [...payload.input, user(`联系邮箱：${email}`)] }
  try {
    const [first, concurrent] = await Promise.all([
      createClientPrivacySession('conversation-a')(withEmail), createClientPrivacySession('conversation-b')(withEmail),
    ])
    assert.deepEqual(await listClientPrivacyMappings(), [])
    const wire = JSON.stringify(first.payload)
    const alias = wire.match(pattern)?.[0]
    const emailAlias = wire.match(/\[\[SEP_EMAIL_[a-f0-9]{16}_[a-f0-9]{12}\]\]/)?.[0]
    assert.ok(alias && emailAlias && !wire.includes(fixturePhone) && !wire.includes(email))
    assert.equal(JSON.stringify(concurrent.payload), wire)
    await first.onDispatch?.()
    await concurrent.onDispatch?.()
    first.restore?.dispose()
    concurrent.restore?.dispose()
    assert.deepEqual(await revealClientPrivacyMapping(alias), { original: fixturePhone })
    assert.deepEqual(await revealClientPrivacyMapping(emailAlias), { original: email })
    const list = await listClientPrivacyMappings()
    assert.equal(list.length, 2)
    assert.ok(!JSON.stringify(list).includes(fixturePhone))
    install()
    const reopened = await createClientPrivacySession('conversation-after-reopen')(withEmail)
    assert.equal(JSON.stringify(reopened.payload), wire)
    reopened.restore?.dispose()
    for (const changed of [{ ...firstOwner, memberId: 'other-member', revision: 2 }, { ...firstOwner, enterpriseId: 'other-org', revision: 3 }]) {
      owner = changed
      assert.deepEqual(await listClientPrivacyMappings(), [])
      assert.deepEqual(await revealClientPrivacyMapping(alias), { revealStatus: 'missing' })
      const independent = await createClientPrivacySession('different-account')(withEmail)
      assert.notEqual(JSON.stringify(independent.payload).match(pattern)?.[0], alias)
      independent.restore?.dispose()
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('enrols dispatched credentials for local display without returning them to the renderer and restores them for tool arguments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-credential-mappings-'))
  const cipher = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
  const firstOwner = { enterpriseId: 'org', memberId: 'member', revision: 1 }
  let owner = firstOwner
  const install = () => installClientPrivacy(dir, () => {}, () => owner, cipher)
  install()
  const fixtures = ['Fixture-ApiKey.42!', 'fixture.jwt-shaped.example']
  const request = { input: [user(`API 密钥是 ${fixtures[0]}，访问令牌是 ${fixtures[1]}。`)] }
  const prepare = (id: string) => createClientPrivacySession(id)(request)
  try {
    const first = await prepare('credential-first')
    const wire = JSON.stringify(first.payload)
    const aliases = wire.match(/\[\[SEP_CREDENTIAL_[a-f0-9]{16}_[a-f0-9]{12}\]\]/g) ?? []
    assert.equal(aliases.length, 2)
    assert.deepEqual(await listClientPrivacyMappings(), [])
    for (const [i, alias] of aliases.entries()) {
      assert.ok(!wire.includes(fixtures[i]))
      assert.equal(first.restore?.restoreText(alias), alias, 'model-visible assistant prose must not reveal credentials')
      assert.equal(first.restore?.restoreField(i === 0 ? 'apiKey' : 'accessToken', alias), fixtures[i], 'authorized credential fields may restore locally')
      const credentialTool = { type: 'function_call', name: 'store_secret', call_id: 'call-secret',
        arguments: JSON.stringify({ password: alias, note: alias }) }
      const credentialPlan = prepareGatewayPrivacyBody(JSON.stringify({ input: [credentialTool] }), undefined, undefined, undefined, undefined,
        candidate => aliases.includes(candidate) ? fixtures[aliases.indexOf(candidate)] : undefined)
      try {
        const args = JSON.parse((JSON.parse(credentialPlan.body).input[0] as { arguments: string }).arguments)
        assert.equal(args.password, alias, 'model request retains the credential placeholder')
        assert.equal(args.note, alias)
        assert.equal(credentialPlan.restoreField('password', args.password), fixtures[i], 'authorized local tool arguments can restore')
        assert.equal(credentialPlan.restoreField('note', args.note), fixtures[i], 'explicit text parameters can use credentials')
      } finally { credentialPlan.dispose() }
    }
    const tool = { type: 'function_call', name: 'store_secret', call_id: 'call-secret',
      arguments: JSON.stringify({ password: aliases[0], note: aliases[0] }) }
    const restoredTool = prepareGatewayPrivacyBody(JSON.stringify({ input: [tool] }), undefined, undefined, undefined, undefined,
      candidate => aliases.includes(candidate) ? fixtures[aliases.indexOf(candidate)] : undefined)
    try {
      const args = JSON.parse((JSON.parse(restoredTool.body).input[0] as { arguments: string }).arguments)
      assert.equal(args.password, aliases[0], 'model payload remains masked')
      assert.equal(restoredTool.restoreField('password', args.password), fixtures[0], 'local execution may restore the credential')
      assert.equal(args.note, aliases[0])
    } finally { restoredTool.dispose() }
    await first.onDispatch?.()
    assert.deepEqual(new Set((await listClientPrivacyMappings()).map(row => `${row.category}:${row.alias}`)), new Set(aliases.map(alias => `凭证:${alias}`)))
    first.restore?.dispose()
    await assert.rejects(revealClientPrivacyMapping(aliases[0]), /原生窗口/)
    install()
    const reopened = await prepare('credential-reopened')
    assert.equal(JSON.stringify(reopened.payload), wire)
    const displayed: string[] = []
    const show = async (original: string, current: () => boolean) => { assert.ok(current()); displayed.push(original) }
    for (const alias of aliases) assert.deepEqual(await revealClientPrivacyMapping(alias, show), { revealStatus: 'shown-locally' })
    assert.deepEqual(displayed, fixtures)
    owner = { ...owner, revision: 2, memberId: 'other' }
    assert.deepEqual(await revealClientPrivacyMapping(aliases[1], show), { revealStatus: 'missing' })
    assert.deepEqual(displayed, fixtures)
    owner = { ...firstOwner, revision: 3 }
    await deleteClientPrivacyMapping(aliases[0])
    await reopened.onDispatch?.()
    reopened.restore?.dispose()
    const sentAgain = await prepare('credential-after-delete')
    assert.equal(JSON.stringify(sentAgain.payload), wire)
    await sentAgain.onDispatch?.()
    sentAgain.restore?.dispose()
    assert.deepEqual(await revealClientPrivacyMapping(aliases[0], show), { revealStatus: 'missing' })
    assert.equal((await listClientPrivacyMappings()).length, 1)
    installClientPrivacy(dir, () => {}, () => owner, { ...cipher, available: () => false })
    assert.deepEqual(await revealClientPrivacyMapping(aliases[1], show), { revealStatus: 'storage-unavailable' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('master switch gates tool and conversation masking on the model-facing copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-input-only-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const name = '合成小林'
  const toolPhone = '13900005678'
  const call = { type: 'function_call', call_id: 'fixture', name: 'dingtalk_execute',
    arguments: JSON.stringify({ args: ['contact', 'user', 'search-mobile', '--mobile', toolPhone] }) }
  const result = { type: 'function_call_output', call_id: 'fixture', output: `手机号：${toolPhone}；姓名：${name}；工具结果` }
  const structured = { type: 'function_call_output', call_id: 'other', output: JSON.stringify({ phone: Number(toolPhone) }) }
  const scanned: string[] = []
  try {
    const prepare = createClientPrivacySession('input-only', async texts => {
      scanned.push(...texts)
      return texts.map(text => {
        const offset = text.indexOf(name)
        return offset < 0 ? [] : [[offset, offset + name.length, 'person']]
      })
    })
    const request = { input: [...payload.input, user(`联系人叫${name}。`), call, result, structured] }
    const mixed = await prepare(request)
    try {
      const wire = mixed.payload as typeof request
      const chat = JSON.stringify(wire.input.slice(0, 2))
      const alias = chat.match(pattern)?.[0]
      assert.ok(alias && !chat.includes(fixturePhone) && !chat.includes(name))
      assert.equal(mixed.restore?.restoreField('phone', alias), fixturePhone)
      assert.equal(mixed.restore?.restoreField('orderId', alias), fixturePhone)
      const tool = JSON.stringify(wire.input.slice(2))
      assert.match(tool, pattern)
      assert.doesNotMatch(tool, new RegExp(`${toolPhone}|${name}`))
      assert.ok(scanned.some(text => text.includes('工具结果')))
      assert.ok(scanned.some(text => text.includes(toolPhone) && text.includes('工具结果')))
      assert.ok(call.arguments.includes(toolPhone) && result.output.includes(name) && structured.output.includes(toolPhone))
      const count = scanned.length
      await setClientPrivacySettings({ enabled: false })
      await setClientPrivacySettings({ nerEnabled: false })
      assert.equal((await clientPrivacySettings()).nerEnabled, true)
      assert.equal((await prepare(request)).payload, request)
      assert.equal(scanned.length, count)
      await setClientPrivacySettings({ enabled: true })
      const resumed = await prepare(request)
      try { assert.deepEqual(resumed.payload, mixed.payload) } finally { resumed.restore?.dispose() }
    } finally { mixed.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('runs NER on tool result text in all supported protocols without scanning tool arguments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-tool-protocols-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const name = '合成小林', content = `查询结果：${name}`, argumentOnly = 'argument-only-marker'
  const examples = [
    ['responses', { input: [{ type: 'function_call', call_id: 'c', name: 'fixture', arguments: JSON.stringify({ orderId: argumentOnly }) },
      { type: 'function_call_output', call_id: 'c', output: content }] }],
    ['chat/completions', { messages: [{ role: 'tool', tool_call_id: 'c', content }] }],
    ['messages', { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'fixture', input: { orderId: argumentOnly } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: [{ type: 'text', text: content }] }] }] }],
  ] as const
  try {
    for (const [protocol, request] of examples) {
      const prepare = createClientPrivacySession(protocol, async texts => {
        assert.deepEqual(texts, [content])
        const start = content.indexOf(name)
        return [[[start, start + name.length, 'person']]]
      })
      const result = await prepare(request, undefined, protocol)
      try {
        const wire = JSON.stringify(result.payload)
        assert.match(wire, /\[\[SEP_PERSON_/)
        assert.ok(!wire.includes(name) && JSON.stringify(request).includes(name))
        if (protocol !== 'chat/completions') assert.ok(wire.includes(argumentOnly))
      } finally { result.restore?.dispose() }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('recognizes fixed success receipts across protocols but never exempts unmatched results', () => {
  const safe = 'No matches found';
  const fixtures = [
    { input: [{ type: 'function_call', call_id: 'c', name: 'grep' }, { type: 'function_call_output', call_id: 'c', output: safe },
      { type: 'function_call_output', call_id: 'missing', output: safe }] },
    { messages: [{ role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'grep' } }] },
      { role: 'tool', tool_call_id: 'c', content: safe }, { role: 'tool', tool_call_id: 'missing', content: safe }] },
    { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'grep' }] }, { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c', content: [{ type: 'text', text: safe }] },
      { type: 'tool_result', tool_use_id: 'missing', content: [{ type: 'text', text: safe }] },
    ] }] },
  ];
  for (const body of fixtures) {
    const visited: string[] = [];
    visitClientPrivacyText(body, text => { visited.push(text); return text });
    assert.deepEqual(visited, [safe]);
  }
})

test('applies selected types to both rules and NER, including when a conversation is reused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-type-scope-'))
  const name = '陆小禾', date = '2000-02-29'
  const text = `手机号：${fixturePhone}；联系人叫${name}；出生日期：${date}；收货地址：${region}${detail}`
  const input = { input: [user(text)] }
  const wire = async (run: ReturnType<typeof createClientPrivacySession>) => {
    const result = await run(input)
    try { return JSON.stringify(result.payload) } finally { result.restore?.dispose() }
  }
  const install = () => installClientPrivacy(dir, () => {})
  install()
  try {
    await writeFile(join(dir, 'client-privacy.json'), JSON.stringify({ enabled: true, nerEnabled: true }))
    assert.deepEqual((await clientPrivacySettings()).types, ['bank', 'identity', 'phone', 'address', 'email', 'account', 'ip_address', 'url', 'credential', 'person'])
    const run = createClientPrivacySession('scope-fixture', async texts => texts.map(text => {
      const i = text.indexOf(name)
      return i < 0 ? [] : [[i, i + name.length, 'person']]
    }))
    const defaults = await wire(run)
    assert.match(defaults, pattern)
    assert.match(defaults, addressPattern)
    assert.ok(!defaults.includes(name) && defaults.includes(date))
    assert.ok(!defaults.includes(detail))
    await setClientPrivacySettings({ types: ['phone'] })
    const phoneOnly = await wire(run)
    assert.match(phoneOnly, pattern)
    assert.ok(phoneOnly.includes(name) && phoneOnly.includes(detail))
    await setClientPrivacySettings({ types: ['person', 'address'] })
    install()
    const changed = await wire(run)
    assert.ok(changed.includes(fixturePhone) && changed.includes(region))
    assert.ok(!changed.includes(name) && !changed.includes(detail))
    assert.match(changed, addressPattern)
    await setClientPrivacySettings({ nerEnabled: false })
    assert.ok((await wire(run)).includes(name))
    await setClientPrivacySettings({ types: [] })
    assert.equal(await wire(run), JSON.stringify(input))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('NER defaults on and disabling it preserves rules, existing preferences and history-independent notices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-ner-toggle-'))
  const notify = () => {}
  installClientPrivacy(dir, notify)
  try {
    await writeFile(join(dir, 'client-privacy.json'), JSON.stringify({ enabled: true, rotationMb: 2, types: nameEnabledTypes }))
    assert.equal((await clientPrivacySettings()).nerEnabled, true)
    const name = '王小明'
    const request = { input: [{ role: 'user', content: [{ type: 'input_text', text: `这位客户名叫${name}，手机号：${fixturePhone}；订单号 A-001。` }] }] }
    let calls = 0
    const prepare = createClientPrivacySession('ner-toggle', async texts => {
      calls++
      return texts.map(text => { const offset = text.indexOf(name); return offset < 0 ? [] : [[offset, offset + name.length, 'person']] })
    })
    const first = await prepare(request)
    assert.ok(!JSON.stringify(first.payload).includes(name))
    first.restore?.dispose()
    await setClientPrivacySettings({ nerEnabled: false })
    installClientPrivacy(dir, notify)
    assert.equal((await clientPrivacySettings()).nerEnabled, false)
    const rulesOnly = await prepare(request)
    assert.ok(JSON.stringify(rulesOnly.payload).includes(name))
    assert.doesNotMatch(JSON.stringify(rulesOnly.payload), new RegExp(fixturePhone))
    assert.match(JSON.stringify(rulesOnly.payload), /A-001/)
    assert.equal(calls, 1)
    rulesOnly.restore?.dispose()
    await setClientPrivacySettings({ enabled: false })
    await setClientPrivacySettings({ enabled: true })
    assert.equal((await clientPrivacySettings()).nerEnabled, false)
    await setClientPrivacySettings({ nerEnabled: true })
    const restored = await prepare(request)
    assert.ok(!JSON.stringify(restored.payload).includes(name))
    restored.restore?.dispose()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const bundledNerDir = process.env['SEP_TEST_BUNDLED_NER_DIR']
test('real Chat Completions HTTP request masks names in a multi-paragraph interactive prompt', { skip: !bundledNerDir, timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-chat-http-'))
  const name = '赵敏', key = 'fixture_secret_123456', access = 'fixture_token_456789'
  const text = `复述一遍：5 ${name}要配置接口，API 密钥是 ${key}，访问令牌是 ${access}\n\n${'业务记录：本周已核对设备与预算。'.repeat(72)}\n\n请复述第 5 条。`
  const received: { path?: string; body: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      received.push({ path: req.url, body })
      const alias = [...body.matchAll(tokenPattern)].find(match => match[1] === 'PERSON')?.[0] ?? 'missing-person-alias'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: alias }, null], [{}, 'stop']] as const) {
        res.write(`data: ${JSON.stringify({ id: 'fixture-chat', object: 'chat.completion.chunk', created: 1,
          model: 'deepseek-v4-flash', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    })
  })
  configureClientPrivacyModel(bundledNerDir!, true)
  installClientPrivacy(dir, () => {})
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await setClientPrivacySettings({ types: ['person', 'credential'], nerEnabled: true })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const updates: Partial<ConversationPrivacyStatus>[] = []
    const session = await new PiCodingAgentAdapter().createSession({ runId: 'privacy-chat-http', modelId: 'deepseek-v4-flash',
      reportConversationPrivacy: update => updates.push(update),
      gatewayProtocols: ['chat/completions'], gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
      workspaceDir: dir, agentDir: join(dir, 'agent'), sessionDir: join(dir, 'sessions'), getAccessToken: async () => 'fixture-token',
      authorizeTool: async () => false, disableTools: true, disableSkills: true, mcpServers: [], conversationProgress: true })
    try {
      await session.prompt(text, { turnContext: '【本轮输入事实】这是本机集成测试。' })
      assert.equal(received.length, 1)
      assert.match(received[0].path ?? '', /\/chat\/completions$/)
      const wire = received[0].body
      assert.ok(![name, key, access].some(value => wire.includes(value)))
      const alias = [...wire.matchAll(tokenPattern)].find(match => match[1] === 'PERSON')?.[0]
      assert.ok(alias)
      assert.equal(session.getSettledResponse?.().text, alias)
      assert.deepEqual(updates, [{ masked: true }])
    } finally { await session.dispose() }
  } finally {
    configureClientPrivacyModel(join(dir, 'absent'), false)
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
test('bundled NER masks a synthetic name and restores it without external runtime configuration', { skip: !bundledNerDir }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-bundled-ner-'))
  configureClientPrivacyModel(bundledNerDir!, true)
  installClientPrivacy(dir, () => {})
  try {
    await setClientPrivacySettings({ types: nameEnabledTypes })
    assert.equal(privacyNerStatus(), 'standby')
    const name = '王小明'
    const prepare = createClientPrivacySession('native-ner')
    const request = { input: [user(`📦这位客户名叫${name}，请联系他。订单号 A-001。`)] }
    const checked = await prepare(request)
    try {
      const wire = JSON.stringify(checked.payload)
      const alias = wire.match(/\[\[SEP_PERSON_[a-f0-9_]+\]\]/)?.[0]
      assert.ok(alias)
      assert.ok(!wire.includes(name) && wire.includes('A-001'))
      assert.equal(checked.restore?.restoreText(alias), name)
      assert.equal(privacyNerStatus(), 'ready')
    } finally { checked.restore?.dispose() }
    await setClientPrivacySettings({ nerEnabled: false })
    const rulesOnly = await prepare(request)
    assert.equal(rulesOnly.payload, request)
    rulesOnly.restore?.dispose()
  } finally {
    configureClientPrivacyModel(join(dir, 'absent'), false)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a warm local NER worker serves simultaneous requests in turn and skips cancelled waiters', { skip: !bundledNerDir && process.env['SEP_TEST_CSEP_PRIVACY_MODEL'] !== '1', timeout: 25000 }, async () => {
  if (bundledNerDir) configureClientPrivacyModel(bundledNerDir, true)
  const intro = '你好，我是林小禾。'
  const alert = '周宁的账号 fixture_work 在 192.0.2.27 登录时被拦截。'
  try {
    const scope = 'a'.repeat(64)
    assert.ok(await scanClientPrivacy([intro], scope))
    const signal = new AbortController()
    const first = scanClientPrivacy([intro], scope)
    const cancelled = scanClientPrivacy([intro], scope, signal.signal)
    const second = scanClientPrivacy([alert], scope)
    signal.abort()
    const [a, b, c] = await Promise.all([first, cancelled, second])
    assert.ok(a?.[0]?.some(([, , kind]) => kind === 'person'))
    assert.equal(b, undefined)
    assert.ok(c?.[0]?.some(([start, end, kind]) => kind === 'person' && alert.slice(start, end) === '周宁'))
  } finally {
    if (bundledNerDir) configureClientPrivacyModel(join(bundledNerDir, 'absent'), false)
    else stopClientPrivacyModel()
  }
})

test('real NER scans beyond 10000 UTF-16 units and detects a contact at the end', { skip: !bundledNerDir && process.env['SEP_TEST_CSEP_PRIVACY_MODEL'] !== '1', timeout: 90000 }, async () => {
  if (bundledNerDir) configureClientPrivacyModel(bundledNerDir, true)
  const name = '王小明', phrase = `这位客户名叫${name}，请联系他。`
  // Exceeds both the former 10,000-unit text rejection and 64-window request budget.
  const filler = Array.from({ length: 1600 }, (_, i) => `Fixture row ${i} is OK. `).join('')
  const text = filler + '. ' + phrase
  const scope = '7'.repeat(64)
  try {
    assert.ok(text.length > 10_000)
    const hits = await scanClientPrivacy([text], scope)
    assert.ok(hits?.[0]?.some(([a, b, kind]) => kind === 'person' && text.slice(a, b) === name))
  } finally {
    stopClientPrivacyModel()
    if (bundledNerDir) configureClientPrivacyModel(join(bundledNerDir, 'absent'), false)
  }
})

test('skips only explicitly trusted static system paragraphs and scans adjacent dynamic text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-static-prompt-'))
  installClientPrivacy(dir, () => {})
  const fixed = `${'Static application policy. '.repeat(100)}手机号：13900001111。`
  const dynamic = '联系邮箱 fixture@example.com。'
  const template = `${fixed}\n\n${dynamic}`
  const run = createClientPrivacySession('static-prompt', async texts => texts.map(() => []))
  try {
    for (const protocol of ['responses', 'messages', 'chat/completions'] as const) {
      const input = user(dynamic)
      const payload = protocol === 'responses' ? { instructions: template, input: [input] }
        : protocol === 'messages' ? { system: [{ type: 'text', text: template }], messages: [input] }
          : { messages: [{ role: 'system', content: template }, input] }
      const result = await run(payload, undefined, protocol, [fixed])
      try {
        const wire = JSON.stringify(result.payload)
        assert.ok(wire.includes(fixed))
        assert.doesNotMatch(wire, /fixture@example\.com/u)
        assert.equal([...wire.matchAll(tokenPattern)].filter(match => match[1] === 'EMAIL').length, 2)
      } finally { result.restore?.dispose() }
    }
    const withoutTrust = await run({ instructions: template, input: [user('请核对。')] })
    try { assert.doesNotMatch(JSON.stringify(withoutTrust.payload), /13900001111|fixture@example\.com/u) }
    finally { withoutTrust.restore?.dispose() }
    const bare = await run({ input: [user('示例邮箱 fixture@example.com。')] })
    try { assert.match(JSON.stringify(bare.payload), /fixture@example\.com/u) }
    finally { bare.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('prioritizes cold user history and scans all tool results beyond the former window quota', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-cold-history-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const name = '林小禾', tail = '周小林', earlier = `我是${name}，请帮我核对。`, latest = '请复述我的资料。'
  const tool = Array.from({ length: 70 }, (_, i) => ({ type: 'function_call_output', call_id: `fixture-${i}`, output: i === 69 ? `Synthetic tool result ${i}: 联系${tail}。` : `Synthetic tool result ${i}` }))
  const payload = { input: [user(earlier), ...tool, user(latest)] }
  const batches: string[][] = []
  const run = createClientPrivacySession('cold-history', async texts => {
    batches.push([...texts])
    return texts.map(text => [name, tail].flatMap((value): [number, number, 'person'][] => {
      const i = text.indexOf(value)
      return i < 0 ? [] : [[i, i + value.length, 'person']]
    }))
  })
  try {
    const result = await run(payload)
    try {
      assert.deepEqual(batches[0].slice(0, 2), [latest, earlier])
      assert.equal(batches.flat().length, 72)
      assert.equal(result.nerIncomplete, false)
      assert.doesNotMatch(JSON.stringify(result.payload), /林小禾|周小林/u)
      assert.match(JSON.stringify(result.payload), /SEP_PERSON/u)
    } finally { result.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('segments long tool text and merges overlapping detections', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-long-tool-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const person = '林小禾', note = 'x'.repeat(9920) + person + '📦'.repeat(320) + '尾部周小林。'
  const output = JSON.stringify({ note, orderId: 'ORDER-001' })
  const payload = { input: [{ type: 'function_call_output', call_id: 'long', output }] }
  const batches: string[][] = []
  const run = createClientPrivacySession('long-tool', async texts => {
    batches.push([...texts])
    return texts.map(text => [person, '周小林'].flatMap((name): [number, number, 'person'][] => {
      assert.ok(text.length <= 10_000)
      assert.doesNotMatch(text, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u)
      const i = text.indexOf(name)
      return i < 0 ? [] : [[i, i + name.length, 'person']]
    }))
  })
  try {
    let previous: unknown
    for (let i = 0; i < 2; i++) {
      const result = await run(payload)
      try {
        const entry = (result.payload as typeof payload).input[0]
        const projected = JSON.parse(entry.output)
        assert.equal(result.nerIncomplete, false)
        assert.equal(projected.orderId, 'ORDER-001')
        assert.equal([...projected.note.matchAll(tokenPattern)].length, 2)
        assert.equal(result.restore?.restoreText(projected.note), note)
        if (i === 0) previous = result.payload
        else assert.deepEqual(result.payload, previous)
      } finally { result.restore?.dispose() }
    }
    assert.ok(batches.length >= 1)
    assert.ok(batches.flat().every(text => text.length <= 10_000)) // Outer IPC item bound; worker applies token windows.
    assert.ok(batches.flat().some(text => text.includes(person)))
    assert.equal(payload.input[0].output, output)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('matches knowledge NER for a bulk multi-record message without changing reply restoration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-bulk-records-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const names = ['甲姓', '乙名', '丙名', '丁名', '戊名', '己名', '庚名', '辛名', '壬名', '癸名', '子名', '丑名']
  const lines = names.map((name, index) => `记录${name}，联系电话1380000000${index}，订单A-${String(index).padStart(3, '0')}。`)
  const source = lines.join('\n')
  const scanned: string[][] = []
  try {
    const prepare = createClientPrivacySession('bulk-records', async texts => {
      scanned.push([...texts])
      return texts.map(text => names.flatMap((name): [number, number, 'person'][] => {
        const start = text.indexOf(name)
        return start < 0 ? [] : [[start, start + name.length, 'person']]
      }))
    })
    const result = await prepare({ input: [user(source)] })
    try {
      const wire = JSON.stringify(result.payload)
      assert.equal(result.nerIncomplete, false)
      assert.ok(!names.some(name => wire.includes(name)))
      assert.equal([...wire.matchAll(/SEP_PERSON_/g)].length, names.length)
      assert.ok(scanned[0]!.every(text => text.length <= 10_000))
    } finally { result.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('scans a later mixed-format turn in the same conversation without changing code', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-fenced-turn-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const first = '客户姓名是林小禾。'
  const fenced = '```ts\nconst fixture = "示例姓名"\n```'
  const second = `[客户资料] 联系人周宁。\n${fenced}\n请把结果发给陈小夏。`
  const names = ['林小禾', '周宁', '陈小夏']
  const scans: string[][] = []
  try {
    const run = createClientPrivacySession('fenced-turn', async texts => {
      scans.push([...texts])
      return texts.map(text => names.flatMap((name): [number, number, 'person'][] => {
        const start = text.indexOf(name)
        return start < 0 ? [] : [[start, start + name.length, 'person']]
      }))
    })
    const start = await run({ instructions: '旧提示词', input: [user(first)] })
    const originalAlias = JSON.stringify(start.payload).match(tokenPattern)?.[0]
    try { assert.ok(originalAlias) } finally { start.restore?.dispose() }
    const out = await run({ instructions: '调整后的提示词', input: [user(first), user(second)] })
    try {
      const wire = JSON.stringify(out.payload)
      assert.ok(wire.includes(originalAlias!))
      assert.doesNotMatch(wire, /林小禾|周宁|陈小夏/u)
      assert.ok(wire.includes(JSON.stringify(fenced).slice(1, -1)))
      assert.equal(out.nerIncomplete, false)
      assert.equal(scans[1][0].length, second.length)
      assert.ok(scans[1].every(text => !text.includes('示例姓名') && text !== first))
    } finally { out.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('masks free-text tool arguments on the outbound copy across all three protocols', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-tool-arguments-'))
  const name = '林小禾'
  const args = { customerName: '周小林', note: `请联系${name}。`, orderId: 'ORDER-001', path: '/fixture/陈小夏.txt', sql: 'SELECT 1' }
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: nameEnabledTypes })
  try {
    for (const protocol of ['responses', 'messages', 'chat/completions'] as const) {
      const prepare = createClientPrivacySession(`tool-args-${protocol}`, async texts => texts.map(text => {
        assert.ok(!text.includes('陈小夏') && !text.includes('SELECT'))
        const start = text.indexOf(name)
        return start < 0 ? [] : [[start, start + name.length, 'person']]
      }))
      const input = protocol === 'responses' ? { input: [{ type: 'function_call', name: 'fixture_tool', call_id: 'call-a', arguments: JSON.stringify(args) }] }
        : protocol === 'messages' ? { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call-a', name: 'fixture_tool', input: args }] }] }
        : { messages: [{ role: 'assistant', tool_calls: [{ id: 'call-a', type: 'function', function: { name: 'fixture_tool', arguments: JSON.stringify(args) } }] }] }
      const before = JSON.stringify(input)
      const result = await prepare(input, undefined, protocol)
      try {
        const wire = JSON.stringify(result.payload)
        assert.doesNotMatch(wire, /林小禾|周小林/u)
        assert.match(wire, /SEP_PERSON/u)
        for (const key of ['ORDER-001', 'call-a', 'fixture_tool', args.path, args.sql]) assert.ok(wire.includes(key))
        assert.equal(JSON.stringify(input), before)
      } finally { result.restore?.dispose() }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('serial follow-up scans new text while retaining the first-turn alias across model protocols', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-serial-follow-up-'))
  const intro = '你好，我是林小禾。'
  const alert = '周宁的账号 fixture_work 在 192.0.2.27 登录时被拦截。'
  const notices: ClientPrivacyNotice[] = []
  installClientPrivacy(dir, notice => notices.push(notice))
  await setClientPrivacySettings({ types: nameEnabledTypes })
  try {
    for (const protocol of ['responses', 'messages', 'chat/completions'] as const) {
      const batches: string[][] = []
      const prepare = createClientPrivacySession(`serial-${protocol}`, async texts => {
        batches.push([...texts])
        return texts.map(text => ['林小禾', '周宁'].flatMap((name): [number, number, 'person'][] => {
          const start = text.indexOf(name)
          return start < 0 ? [] : [[start, start + name.length, 'person']]
        }))
      })
      const history = (items: unknown[]) => protocol === 'responses' ? { input: items } : { messages: items }
      const message = (text: string) => protocol === 'responses' ? user(text) : { role: 'user', content: text }
      const first = await prepare(history([message(intro)]), undefined, protocol)
      const firstAlias = JSON.stringify(first.payload).match(/\[\[SEP_PERSON_[a-f0-9_]+\]\]/)?.[0]
      assert.ok(firstAlias)
      first.onDispatch?.()
      first.restore?.dispose()
      const second = await prepare(history([message(intro), { role: 'assistant', content: '需要我帮你核对什么？' }, message(alert)]), undefined, protocol)
      try {
        const wire = JSON.stringify(second.payload)
        assert.ok(wire.includes(firstAlias))
        assert.doesNotMatch(wire, /林小禾|周宁/u)
        assert.equal([...wire.matchAll(tokenPattern)].filter(match => match[1] === 'PERSON').length, 2)
        assert.ok(batches[1]?.includes(alert))
        assert.ok(!batches[1]?.includes(intro))
        second.onDispatch?.()
        assert.deepEqual(notices.at(-1), { kind: 'masked', count: 1, categories: ['姓名'] })
      } finally { second.restore?.dispose() }
    }
    assert.equal(notices.length, 6)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('only exempts paired data-free receipts and scans new tools, unexpected receipts and errors by default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-tool-allowlist-'))
  const owner = { enterpriseId: 'org', memberId: 'member', revision: 1 }
  const cipher = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
  installClientPrivacy(dir, () => {}, () => owner, cipher)
  await setClientPrivacySettings({ types: nameEnabledTypes })
  const name = '周小禾'
  const receipt = 'No matching files.'
  const fixed = '{ "moved":true, "atStart":false, "atEnd":false }'
  const source = `{"phone":"${fixturePhone}","orderNumber":62220000000000001,"note":"来访者是${name}"}`
  const call = (id: string, name: string) => ({ type: 'function_call', call_id: id, name, arguments: '{}' })
  const out = (id: string, output: string) => ({ type: 'function_call_output', call_id: id, output })
  const request = { input: [call('find', 'find'), out('find', receipt),
    call('scroll', 'mcp__playwright__browser_scroll'), out('scroll', fixed),
    call('future', 'future_connector_tool'), out('future', source),
    call('future-receipt', 'future_connector_tool'), out('future-receipt', 'No matches found'),
    call('duplicate', 'grep'), call('duplicate', 'grep'), out('duplicate', 'No matching lines in the files searched.'),
    call('unexpected', 'find'), out('unexpected', `仍在处理${name}`),
    call('error', 'ls'), { ...out('error', `错误：${name}`), status: 'incomplete' }] }
  const before = JSON.stringify(request)
  const scanned: string[] = []
  const prepare = createClientPrivacySession('tool-allowlist', async texts => texts.map(text => {
    scanned.push(text)
    const at = text.indexOf(name)
    return at < 0 ? [] : [[at, at + name.length, 'person']]
  }))
  try {
    const plan = await prepare(request)
    try {
      const result = (plan.payload as typeof request).input
      assert.equal(JSON.stringify(request), before)
      assert.deepEqual(result[1], request.input[1])
      assert.deepEqual(result[3], request.input[3])
      assert.ok(!scanned.includes(receipt))
      assert.ok(!scanned.includes(fixed))
      assert.ok(scanned.includes('No matches found'))
      assert.ok(scanned.includes('No matching lines in the files searched.'))
      const wire = JSON.stringify(result)
      assert.doesNotMatch(wire, /周小禾|13900001234/u)
      assert.match(wire, /62220000000000001/u)
      const matches = [...wire.matchAll(tokenPattern)]
      const person = matches.find(match => match[1] === 'PERSON')?.[0]
      assert.ok(person)
      assert.equal(matches.filter(match => match[0] === person).length, 3)
      assert.equal(plan.restore?.restoreField('recipientName', person), name)
      assert.equal(plan.restore?.restoreField('orderId', person), name)
      plan.onDispatch?.()
      assert.deepEqual(await revealClientPrivacyMapping(person), { original: name })
    } finally { plan.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('accepts non-address model spans and reuses them across turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-smart-'))
  const notices: ClientPrivacyNotice[] = []
  const batches: string[][] = []
  const phone = `📦请打给我${fixturePhone}。`
  const order = `订单号：${fixturePhone}`
  const shipping = `请上门维修${region}${detail}，谢谢。`
  const publicSite = `仓库位于${region}${detail}，谢谢。`
  const amount = '实付：6222000000000000元'
  const fixture = (texts: readonly string[]): ModelSpans => texts.map(t => {
    const a = t.indexOf(fixturePhone), b = t.indexOf(region), c = t.indexOf('6222000000000000')
    return a >= 0 ? [[a, a + fixturePhone.length, 'phone']] : b >= 0 ? [[b, b + region.length + detail.length, 'address']]
      : c >= 0 ? [[c, c + 16, 'bank']] : []
  })
  installClientPrivacy(dir, notice => { notices.push(notice) })
  await setClientPrivacySettings({ types: nameEnabledTypes })
  try {
    const plainPayload = { instructions: phone, input: [user(phone), user(order), user(shipping), user(publicSite), user(amount),
      { type: 'function_call', arguments: JSON.stringify({ note: phone }) },
      { type: 'function_call_output', output: JSON.stringify({ note: phone }) }] }
    const baseline = prepareGatewayPrivacyBody(JSON.stringify(plainPayload))
    assert.equal(baseline.masked.phone + baseline.masked.address, 0)
    baseline.dispose()
    const prepare = createClientPrivacySession('smart', async texts => { batches.push([...texts]); return fixture(texts) })
    const first = await prepare(plainPayload)
    const body = first.payload as typeof plainPayload
    const getText = (i: number) => (body.input[i] as ReturnType<typeof user>).content[0].text
    const phoneAlias = getText(0).match(pattern)?.[0]
    assert.ok(phoneAlias && !getText(0).includes(fixturePhone))
    assert.equal(first.restore?.restoreField('phone', phoneAlias), fixturePhone)
    assert.equal(first.restore?.restoreField('orderId', phoneAlias), fixturePhone)
    assert.equal(getText(1), `订单号：${phoneAlias}`)
    assert.equal(getText(2), shipping)
    assert.equal(getText(3), publicSite)
    assert.match(getText(4), /^实付：\[\[SEP_BANK_[a-f0-9_]+\]\]元$/u)
    assert.equal(first.restore?.restoreText(getText(4)), amount)
    // Existing caller instructions are not scanned by NER; the transport adds only the static notice.
    assert.ok(body.instructions.startsWith(`${phone}\n\n【本机隐私保护】`))
    assert.deepEqual(body.input[5], { type: 'function_call', arguments: JSON.stringify({ note: phone.replace(fixturePhone, phoneAlias) }) })
    assert.deepEqual(plainPayload.input[5], { type: 'function_call', arguments: JSON.stringify({ note: phone }) })
    assert.deepEqual(body.input[6], { type: 'function_call_output', output: JSON.stringify({ note: phone.replace(fixturePhone, phoneAlias) }) })
    assert.deepEqual(plainPayload.input[6], { type: 'function_call_output', output: JSON.stringify({ note: phone }) })
    assert.equal(notices.length, 0)
    first.onDispatch?.()
    assert.equal(notices[0]?.count, 2) // The same phone alias is counted once; addresses do not count.
    first.restore?.dispose()
    const second = await prepare({ ...plainPayload, input: [...plainPayload.input, user('收到，谢谢')] })
    assert.deepEqual(batches[1], ['收到，谢谢'])
    assert.ok(JSON.stringify(second.payload).includes(phoneAlias))
    second.onDispatch?.()
    assert.equal(notices.length, 1)
    second.restore?.dispose()
    const degraded = await createClientPrivacySession('unavailable', async () => undefined)(payload)
    assert.match(JSON.stringify(degraded.payload), pattern)
    degraded.restore?.dispose()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const user = (text: string) => ({ role: 'user', content: [{ type: 'input_text', text }] })
const contact = `她留的号是 ${fixturePhone}，到货前跟我说一声。`
const detail = '合成柳岸路 81 号 2 栋'
const region = '浙江省杭州市西湖区'
const addressPattern = /\[\[SEP_ADDRESS_[a-f0-9]{16}_[a-f0-9]{12}\]\]/

const extraFixtures = [
  ['email', '联系邮箱', 'contactEmail', 'alice+fixture@example.test'],
  ['account', '登录账号', 'loginAccount', 'fixture_user.17'],
  ['ip_address', '个人设备 IP', 'personalDeviceIp', '::ffff:192.0.2.17'],
  ['url', '私人分享链接', 'privateShareLink', 'https://example.test/share?ref=fixture'],
  ['credential', '接口密钥', 'apiKey', 'Fixture-Only.abc!'],
  ['private_date', '出生日期', 'dateOfBirth', '2000-02-29'],
  ['person', '收件人姓名', 'recipientName', '林小禾'],
] as const

for (const [kind, label, field, value] of extraFixtures) {
  test(`masks ${kind} in prose and typed tool results without losing business context`, () => {
    const original = { input: [user(`${label}：${value}；订单号：A-001`), {
      type: 'function_call_output', call_id: 'call_fixture', output: JSON.stringify({ [field]: value, orderId: 'A-001' }),
    }] }
    const result = prepareGatewayPrivacyBody(JSON.stringify(original))
    try {
      assert.equal(result.masked[kind], 2)
      assert.ok(!result.body.includes(value))
      const aliases = [...result.body.matchAll(tokenPattern)]
      assert.equal(aliases.length, 2)
      assert.ok(aliases.every(match => match[1] === kind.toUpperCase()))
      const alias = aliases[0][0]
      assert.equal(result.restoreText(alias), kind === 'credential' ? alias : value)
      assert.equal(result.restoreField(field, alias), value)
      assert.equal(result.restoreField('orderId', alias), value)
      assert.equal(JSON.parse(JSON.parse(result.body).input[1].output).orderId, 'A-001')
    } finally { result.dispose() }
  })
}

test('masks cookie and authorization values consistently in chat, tool text, and document previews', () => {
  const cookie = 'sid=fixture-session; prefs=fixture-settings';
  const setCookie = 'sid=fixture-response; Path=/; HttpOnly; Secure';
  const authorization = 'Bearer fixture-auth-token';
  const secret = 'fixture credential with spaces';
  const pem = '-----BEGIN PRIVATE KEY-----\nfixture-only-key-data\n-----END PRIVATE KEY-----';
  const text = `Cookie: ${cookie}\nSet-Cookie: ${setCookie}\nAuthorization: ${authorization}\nclient_secret: "${secret}"\n${pem}\n订单号：ORD-001`;
  const body = { input: [user(text), { type: 'function_call_output', call_id: 'fixture', output: text }] };
  const plan = prepareGatewayPrivacyBody(JSON.stringify(body));
  try {
    const result = JSON.parse(plan.body).input;
    const masked = result[0].content[0].text;
    assert.equal(masked, result[1].output);
    assert.equal([...masked.matchAll(tokenPattern)].length, 5);
    assert.equal(plan.masked.credential, 10);
    assert.match(masked, /订单号：ORD-001/);
    for (const raw of [cookie, setCookie, authorization, secret, pem]) assert.ok(!plan.body.includes(raw));
    const alias = masked.match(tokenPattern)![0];
    assert.equal(plan.auditValue(alias), cookie);
    assert.equal(plan.restoreText(alias), alias);
    assert.equal(plan.restoreField('Cookie', alias), cookie);
    const draft = redactKnowledgeText(text, [], ['credential']);
    assert.equal(draft.replacements, 5);
    assert.equal(draft.markdown, masked.replace(tokenPattern, '[凭证已隐藏]'));
    assert.equal(redactKnowledgeText(text, [], ['phone']).markdown, text);
  } finally { plan.dispose(); }
});

test('restores every tool argument field and nested string arrays for local execution', () => {
  const plan = prepareGatewayPrivacyBody(JSON.stringify({ messages: [{ role: 'user', content: `手机号：${fixturePhone}` }] }))
  try {
    const alias = JSON.stringify(JSON.parse(plan.body)).match(pattern)?.[0]
    assert.ok(alias && plan.auditValue(alias) === fixturePhone)
    const response = {
      role: 'assistant',
      content: [{
        type: 'tool_use', id: 'call', name: 'fixture',
        input: {
          Cookie: alias, Authorization: alias, apiKey: alias, path: alias,
          args: [alias, 'literal'], nested: [{ target: alias }],
        },
      }],
    } as { role: 'assistant'; content: Array<{ type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }> }
    restoreGatewayCompletion(plan, response, true)
    assert.deepEqual(response.content[0].input, {
      Cookie: fixturePhone, Authorization: fixturePhone, apiKey: fixturePhone, path: fixturePhone,
      args: [fixturePhone, 'literal'], nested: [{ target: fixturePhone }],
    })
  } finally { plan.dispose() }
});

test('restores placeholders inside long tool argument values instead of passing them through', () => {
  const plan = prepareGatewayPrivacyBody(JSON.stringify({ messages: [{ role: 'user', content: `手机号：${fixturePhone}` }] }))
  try {
    const alias = JSON.stringify(JSON.parse(plan.body)).match(pattern)?.[0]
    assert.ok(alias)
    const content = `${'长'.repeat(12000)}${alias}${'尾'.repeat(4000)}`
    const make = () => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'write', arguments: JSON.stringify({ content }) } }] } }] })
    const response = make()
    restoreGatewayCompletion(plan, response)
    const argumentsText = response.choices[0].message.tool_calls[0].function.arguments
    assert.ok(!argumentsText.includes('SEP_PHONE'))
    assert.equal(JSON.parse(argumentsText).content, `${'长'.repeat(12000)}${fixturePhone}${'尾'.repeat(4000)}`)
    assert.equal(plan.restoration.limited, 0)
    // Values above the safety ceiling still pass through untouched.
    const huge = JSON.stringify({ content: `${'x'.repeat(1 << 20)}${alias}` })
    const guarded = { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'write', arguments: huge } }] } }] }
    restoreGatewayCompletion(plan, guarded)
    assert.equal(guarded.choices[0].message.tool_calls[0].function.arguments, huge)
    assert.equal(plan.restoration.limited, 1)
  } finally { plan.dispose() }
});

test('masks structured cookie and credential values while preserving their fields and metadata', () => {
  const input = {
    headers: { Cookie: 'sid=fixture-header; test=second-value', Authorization: 'Basic fixture-encoded', 'content-type': 'application/json' },
    responseHeaders: [{ name: 'Set-Cookie', value: 'sid=fixture-tuple' }, ['X-CSRF-Token', 'fixture-csrf'], ['Content-Type', 'text/plain']],
    cookies: [{ name: 'sid', value: 'fixture-object', domain: 'example.test', secure: true }],
    requestCookie: { sid: 'fixture-map' },
    password: 'fixture password with spaces',
    clientSecret: 'fixture-client-secret',
    idToken: 'fixture-id-token',
    sessionId: 123456,
    orderId: 'ORD-001',
  };
  const source = JSON.stringify(input);
  const plan = prepareGatewayPrivacyBody(JSON.stringify({ input: [{ type: 'function_call_output', output: source }] }));
  try {
    const projected = JSON.parse(JSON.parse(plan.body).input[0].output);
    const tokens = [...plan.body.matchAll(tokenPattern)];
    assert.equal(tokens.length, 10);
    assert.ok(tokens.every(token => token[1] === 'CREDENTIAL'));
    assert.equal(projected.headers['content-type'], input.headers['content-type']);
    assert.deepEqual(projected.responseHeaders[2], input.responseHeaders[2]);
    assert.deepEqual({ ...projected.cookies[0], value: '' }, { ...input.cookies[0], value: '' });
    assert.equal(projected.orderId, input.orderId);
    assert.doesNotMatch(plan.body, /fixture-(?:header|encoded|tuple|csrf|object|map|client-secret|id-token)|fixture password|123456/);
    assert.equal(plan.auditValue(projected.sessionId), '123456');
    assert.equal(plan.restoreField('clientSecret', projected.clientSecret), 'fixture-client-secret');
  } finally { plan.dispose(); }
});

test('masks and restores long cookies without depending on the historical mapping limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-cookie-limit-'));
  installClientPrivacy(dir, () => {});
  try {
    const prepare = createClientPrivacySession('cookie-limit', async texts => texts.map(() => []));
    const value = `sid=${'x'.repeat(5000)}`;
    for (const output of [`Cookie: ${value}`, JSON.stringify({ cookie: value }), `{"cookie":"${value}",`]) {
      const result = await prepare({ input: [{ type: 'function_call_output', output }] });
      try {
        const wire = JSON.stringify(result.payload);
        const alias = [...wire.matchAll(tokenPattern)].find(match => match[1] === 'CREDENTIAL')?.[0];
        assert.ok(alias && !wire.includes(value));
        assert.equal(result.restore?.restoreField('Cookie', alias), value);
      } finally { result.restore?.dispose(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('keeps ordinary links, business accounts, dates, invalid forms and public identifiers', () => {
  const keep = [
    '公开文档：https://example.test/help?email=docs@example.test',
    '公司邮箱：hello@example.test', '模板邮箱：sample@example.test', '订单账号：biz_005',
    '服务器IP：192.0.2.17', '版本号：2.4.6.8', '个人IP：999.0.2.17', '出生日期：2001-02-29',
    '计划上线：2000-02-29', '项目名称：林小禾', 'API密钥：placeholder', '邮箱：invalid..email@example.test',
    '业务账号：fixture_user.17', '不是登录密码：Fixture-Only.abc!',
  ]
  const request = JSON.stringify({ input: keep.map(user), tools: [{ description: 'API 密钥：Fixture-Only.abc!' }],
    metadata: { loginAccount: 'fixture_user.17' } })
  const result = prepareGatewayPrivacyBody(request)
  try { assert.equal(result.body, request) } finally { result.dispose() }
})

test('preserves business prose and public or unrelated addresses; masks only detailed address parts', () => {
  for (const text of [fixturePhone, `订单编号：${fixturePhone}`, `她留的号是 ${fixturePhone} 元`,
    `她留的号是 ${fixturePhone}，是工单编号`, `她留的号不是 ${fixturePhone}`, '请查合成柳岸路81号',
    '仓库门店地址：合成柳岸路81号', '合成柳岸路81号仓库', '合成柳岸路81号的订单', '浙江省杭州市西湖区']) {
    const body = JSON.stringify({ input: [user(text)] })
    const result = prepareGatewayPrivacyBody(body)
    try { assert.equal(result.body, body) } finally { result.dispose() }
  }
  const split = { role: 'user', content: [{ type: 'input_text', text: region + '合成柳岸路' }, { type: 'input_text', text: ' 81 号 2 栋。' }] }
  const mixed = { role: 'user', content: [{ type: 'input_text', text: '这是公开门店的地址：' }, { type: 'input_image', image_url: 'https://example.test/p.png' }, { type: 'input_text', text: detail }] }
  const address = region + detail + '。'
  const body = JSON.stringify({ input: [split, mixed, { type: 'function_call_output', output: address }] })
  const result = prepareGatewayPrivacyBody(body)
  try {
    assert.equal(result.masked.address, 2)
    const items = JSON.parse(result.body).input
    const masked = items[0].content.map((block: { text: string }) => block.text).join('')
    assert.equal(masked, `${region}${masked.match(addressPattern)?.[0]}。`)
    assert.equal(result.restoreText(masked), region + detail + '。')
    assert.deepEqual(items[1], mixed)
    assert.equal(items[2].output, masked)
    assert.equal(redactKnowledgeText(address, [], ['address']).markdown, `${region}[地址已隐藏]。`)
  } finally { result.dispose() }
})

test('replaces spaced door and building numbers in a labeled address while preserving the order reference', () => {
  const before = `收货地址：${region}${detail}；订单号：A-001`
  const result = prepareGatewayPrivacyBody(JSON.stringify({ input: [user(before)] }))
  try {
    const text = JSON.parse(result.body).input[0].content[0].text as string
    assert.match(text, addressPattern)
    assert.equal(text.replace(addressPattern, ''), `收货地址：${region}；订单号：A-001`)
    assert.ok(text.includes(region) && text.endsWith('；订单号：A-001'))
    assert.equal(result.restoreText(text), before)
  } finally { result.dispose() }
})

test('keeps addresses in user text, assistant history, and tool results even when NER tags them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-address-spans-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: ['phone'] })
  const details = ['合成柳岸路81号云岬大厦9层', '镜湖支路 6 号，北辰 A 座 17F', '虚构里弄二期西翼，房号 B07']
  const samples = [`${region}${details[0]}`, `收货地址：${region}${details[0]}，订单号：A-001`,
    `📦收件地址：${region}${details[1]}；金额：500元`, `我的住址是：\n${region}${details[2]}。`, region]
  const payload = { input: [...samples.map(user),
    { type: 'function_call_output', output: `收货地址：${region}${details[0]}；订单号：T-001` },
    { role: 'assistant', content: `收货地址：${region}${details[0]}；订单号：H-001` },
    { type: 'function_call_output', output: JSON.stringify({ shippingAddress: `${region}${details[0]}`, orderId: 'ORDER-RAW' }) }] }
  const batches: string[][] = []
  try {
    const prepare = createClientPrivacySession('address-spans', async texts => {
      batches.push([...texts])
      return texts.map(text => {
        const i = text.indexOf(region)
        if (i < 0) return []
        const d = details.find(x => text.includes(x))
        return [[i, i + region.length + (d?.length ?? 0), 'address']]
      })
    })
    const first = await prepare(payload)
    assert.equal(first.payload, payload)
    assert.equal(first.restore, undefined)
    assert.ok(batches[0].includes(samples[1]))
    const next = await prepare(payload)
    assert.equal(next.payload, payload)
    assert.equal(batches.length, 1)
    const degraded = await createClientPrivacySession('address-degraded', async () => undefined)(payload)
    assert.equal(degraded.payload, payload)
    assert.equal(degraded.restore, undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('keeps delivery and public addresses while still masking the adjacent phone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-workplace-delivery-'))
  installClientPrivacy(dir, () => {})
  await setClientPrivacySettings({ types: ['phone'] })
  const address = '合成柳岸路81号云岬大厦9层'
  const delivery = ['测试收件人以后寄件到公司：', '请寄到我的公司：', '请配送至单位：\n', '这次送货到办公室：']
  const publicSite = ['公司地址：', '办公地址：', '导航到公司：', '不要寄件到公司：', '查询寄件到公司：']
  // The mocked NER returns only address spans; use the deterministic phone label here.
  const tail = `，手机号：${fixturePhone}；订单号：A-001`
  const samples = [...delivery, ...publicSite].map(lead => lead + region + address + tail)
  try {
    const prepare = createClientPrivacySession('workplace-delivery', async texts => texts.map(text => {
      const start = text.indexOf(region)
      return start < 0 ? [] : [[start, start + region.length + address.length, 'address']]
    }))
    const result = await prepare({ input: samples.map(user) })
    try {
      const wire = result.payload as { input: ReturnType<typeof user>[] }
      wire.input.forEach((message, i) => {
        const text = message.content[0].text
        assert.doesNotMatch(text, addressPattern, `case ${i}`)
        assert.ok(text.includes(address), `case ${i}`)
        assert.ok(text.includes(region) && text.endsWith('；订单号：A-001'))
        assert.match(text, pattern)
        assert.ok(!text.includes(fixturePhone))
        assert.equal(result.restore?.restoreText(text), samples[i])
      })
    } finally { result.restore?.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('conversation state survives Pi recreation and notifies only newly replaced items', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-multi-turn-'))
  const notices: ClientPrivacyNotice[] = []
  installClientPrivacy(dir, notice => { notices.push(notice) })
  await setClientPrivacySettings({ types: ['phone'] })
  let sessions = 0
  const makeShared = () => new SharedPiSession({ async createSession(config) {
    sessions++
    assert.ok(config.prepareClientPrivacy)
    return { sessionFile: join(dir, 'conversation.jsonl'), async abort() {}, async dispose() {}, subscribe: () => () => {},
      prepare: config.prepareClientPrivacy } as unknown as Awaited<ReturnType<PiCodingAgentAdapter['createSession']>>
  } })
  const config = { runId: 'r', modelId: 'fixture', gatewayUrl: 'http://127.0.0.1/api/gateway/v1', workspaceDir: dir,
    agentDir: dir, sessionDir: dir, getAccessToken: async () => 'fixture', authorizeTool: async () => false }
  const shared = makeShared(), other = makeShared()
  const open = async (owner: SharedPiSession) => (await owner.open(config) as unknown as { prepare: ReturnType<typeof createClientPrivacySession> }).prepare
  try {
    const first = await (await open(shared))({ input: [user(contact)] })
    const alias = JSON.stringify(first.payload).match(pattern)?.[0]
    assert.ok(alias)
    first.onDispatch?.()
    assert.deepEqual(notices, [{ kind: 'masked', count: 1, categories: ['手机号'] }])
    first.restore?.dispose()
    await shared.reset()
    const next = await open(shared)
    assert.equal(sessions, 2)
    const secondPayload = { input: [user(contact), user(region + detail)] }
    const second = await next(secondPayload)
    const wire = JSON.stringify(second.payload)
    assert.doesNotMatch(wire, addressPattern)
    assert.ok(wire.includes(alias) && wire.includes(region + detail) && !wire.includes(fixturePhone))
    assert.ok((second.restore?.incremental.hits ?? 0) > 0)
    second.onDispatch?.()
    assert.equal(notices.length, 1)
    second.restore?.dispose()
    const followUp = await next({ input: [...secondPayload.input, user('收到，谢谢')] })
    followUp.onDispatch?.()
    assert.equal(notices.length, 1)
    followUp.restore?.dispose()
    const independent = await (await open(other))({ input: [user(contact)] })
    independent.onDispatch?.()
    assert.equal(notices.length, 2)
    assert.notEqual(JSON.stringify(independent.payload).match(pattern)?.[0], alias)
    independent.restore?.dispose()
  } finally {
    await Promise.all([shared.dispose(), other.dispose()])
    await rm(dir, { recursive: true, force: true })
  }
})

test('restores typed tool arguments in every field before local execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-tool-reply-'))
  installClientPrivacy(dir, async () => 'mask')
  try {
    const tools = [{ type: 'function', name: 'fixture_lookup', parameters: {
      type: 'object', properties: { phone: { type: 'string' }, orderId: { type: 'string' } },
      required: ['phone', 'orderId'], additionalProperties: false,
    } }]
    const prepared = await createClientPrivacySession('tool-reply')({ ...payload, tools })
    const wire = prepared.payload as typeof payload & { tools: typeof tools }
    assert.deepEqual(wire.tools, tools)
    assert.match(wire.instructions, /遵守原工具的参数结构和用户授权/u)
    const alias = JSON.stringify(wire.input).match(pattern)?.[0]
    assert.ok(alias && prepared.restore)
    const frame = (type: string, data: object) => `data: ${JSON.stringify({ type, ...data })}\n\n`
    const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'fixture_lookup', arguments: '' }
    const args = JSON.stringify({ phone: alias, orderId: alias })
    const body = frame('response.output_item.added', { output_index: 0, item }) +
      frame('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: args.slice(0, 27) }) +
      frame('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: args.slice(27) }) +
      frame('response.output_item.done', { output_index: 0, item: { ...item, arguments: args } }) +
      frame('response.completed', { response: { status: 'completed', output: [{ ...item, arguments: args }] } })
    const guarded = await guardGatewayResponse(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), {
      privacy: prepared.restore, keepPrivacyAliases: true, sdkOverflow: () => false, onFailure: () => assert.fail('unexpected response error'),
    })
    const events = (await guarded.text()).split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6)))
    const deltas = events.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta).join('')
    const expected = { phone: fixturePhone, orderId: fixturePhone }
    assert.deepEqual(JSON.parse(deltas), expected)
    assert.deepEqual(JSON.parse(events.find(e => e.type === 'response.output_item.done').item.arguments), expected)
    assert.deepEqual(JSON.parse(events.find(e => e.type === 'response.completed').response.output[0].arguments), expected)
    assert.equal(prepared.restore.auditValue(alias), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('keepPrivacyAliases preserves aliases in streamed assistant text for session history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-interactive-stream-'))
  installClientPrivacy(dir, () => {})
  try {
    const prepared = await createClientPrivacySession('interactive-stream')(payload)
    const alias = JSON.stringify(prepared.payload).match(pattern)?.[0]
    assert.ok(alias && prepared.restore)
    const frame = (type: string, data: object) => `data: ${JSON.stringify({ type, ...data })}\n\n`
    const item = { type: 'message', id: 'msg_fixture', role: 'assistant', content: [{ type: 'output_text', text: alias }] }
    const body = frame('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: alias.slice(0, 15) }) +
      frame('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: alias.slice(15) }) +
      frame('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: alias }) +
      frame('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }) +
      frame('response.output_item.done', { output_index: 0, item }) +
      frame('response.completed', { response: { status: 'completed', output: [item], output_text: alias } })
    const guarded = await guardGatewayResponse(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), {
      privacy: prepared.restore, keepPrivacyAliases: true,
      sdkOverflow: () => false, onFailure: () => assert.fail('unexpected response error'),
    })
    const text = await guarded.text()
    const frames = text.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6)))
    assert.equal(frames.filter(event => event.type === 'response.output_text.delta').map(event => event.delta).join(''), alias)
    assert.equal(frames.find(event => event.type === 'response.output_text.done')?.text, alias)
    assert.equal(frames.find(event => event.type === 'response.content_part.done')?.part.text, alias)
    assert.equal(frames.find(event => event.type === 'response.output_item.done')?.item.content[0].text, alias)
    const completed = frames.find(event => event.type === 'response.completed')?.response
    assert.equal(completed.output[0].content[0].text, alias)
    assert.equal(completed.output_text, alias)
    assert.ok(!text.includes(fixturePhone))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('interactive reply keeps the alias on screen and in assistant history, but locally reveals the original on demand', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-chat-reveal-'))
  const owner = { enterpriseId: 'fixture-org', memberId: 'fixture-member', revision: 1 }
  const cipher = { available: () => true, encrypt: (text: string) => Buffer.from(text), decrypt: (value: Buffer) => value.toString() }
  installClientPrivacy(dir, () => {}, () => owner, cipher)
  const requests: Array<{ input: Array<{ role?: string; content?: unknown }> }> = []
  const aliases: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const wire = Buffer.concat(chunks).toString('utf8')
      requests.push(JSON.parse(wire))
      const alias = wire.match(pattern)?.[0] ?? 'missing-alias'
      aliases.push(alias)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      writeResponseDelta(res, { content: '收到：' + alias.slice(0, 13) })
      writeResponseDelta(res, { content: alias.slice(13) }, 'stop')
      endResponse(res, 10, 2)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const open = (resumeSessionFile?: string) => new PiCodingAgentAdapter().createSession({
    runId: 'privacy-chat-reveal', modelId: 'fixture', gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
    workspaceDir: dir, agentDir: join(dir, 'agent'), sessionDir: join(dir, 'sessions'), resumeSessionFile,
    getAccessToken: async () => 'fixture-token', authorizeTool: async () => false, disableTools: true, mcpServers: [], conversationProgress: true,
  })
  let session: Awaited<ReturnType<typeof open>> | undefined
  try {
    await setClientPrivacySettings({ nerEnabled: false })
    session = await open()
    await session.prompt(`请复述联系电话：${fixturePhone}`)
    const alias = aliases[0]!
    assert.match(alias, pattern)
    const savedImmediately = (await listClientPrivacyMappings()).map(row => row.alias)
    assert.ok(savedImmediately.includes(alias), 'mapping must be durable before the reply can be revealed')
    assert.deepEqual(await revealClientPrivacyMapping(alias), { original: fixturePhone })
    assert.equal(session.getSettledResponse?.().text, `收到：${alias}`)
    assert.deepEqual(await revealClientPrivacyMapping(alias), { original: fixturePhone })
    const sessionFile = session.sessionFile!
    const savedAssistant = (await readFile(sessionFile, 'utf8')).split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).filter(entry => entry.message?.role === 'assistant')
    assert.ok(JSON.stringify(savedAssistant).includes(alias))
    assert.ok(!JSON.stringify(savedAssistant).includes(fixturePhone))
    await session.dispose()
    session = undefined
    session = await open(sessionFile)
    await session.prompt('再复述一遍')
    const history = JSON.stringify(requests[1]?.input.filter(message => message.role === 'assistant'))
    assert.ok(history.includes(alias))
    assert.ok(!JSON.stringify(requests).includes(fixturePhone))
    assert.equal(session.getSettledResponse?.().text, `收到：${alias}`)
  } finally {
    await session?.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('Pi SDK masks phone but keeps the address in consecutive outbound requests', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csep-privacy-transport-'))
  const sent: string[] = []
  const notices: ClientPrivacyNotice[] = []
  installClientPrivacy(dir, notice => { notices.push(notice) })
  await setClientPrivacySettings({ types: ['phone', 'ip_address'] })
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const wire = Buffer.concat(chunks).toString('utf8')
      sent.push(wire)
      const alias = (sent.length === 3 ? wire.match(/\[\[SEP_IP_ADDRESS_[a-f0-9]{16}_[a-f0-9]{12}\]\]/)?.[0] : undefined) ?? wire.match(pattern)?.[0] ?? 'missing-alias'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      writeResponseDelta(res, { content: '收到：' + alias.slice(0, 13) })
      writeResponseDelta(res, { content: alias.slice(13) }, 'stop')
      endResponse(res, 10, 2)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const trace: Array<{ kind: string; text: string }> = []
  const realModel = process.env['SEP_TEST_CSEP_PRIVACY_MODEL'] === '1'
  const modelIp = '192.0.2.27'
  const open = () => new PiCodingAgentAdapter().createSession({ runId: 'privacy-local-fixture', modelId: 'fixture',
    gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`, workspaceDir: dir,
    agentDir: join(dir, 'agent'), sessionDir: join(dir, 'sessions'), getAccessToken: async () => 'fixture-token',
    authorizeTool: async () => false, disableTools: true, mcpServers: [], modelTrace: async e => { trace.push(e) } })
  try {
    const session = await open()
    try {
      const first = realModel ? `📦请打给我${fixturePhone}` : contact
      if (realModel) {
        const plan = prepareGatewayPrivacyBody(JSON.stringify({ input: [user(first)] }))
        try { assert.equal(plan.masked.phone, 0) } finally { plan.dispose() }
      }
      await session.prompt(first, { turnContext: `【本轮附件摘录】备用联系电话：${fixturePhone}` })
      assert.match(sent[0], /【本轮附件摘录】/)
      assert.equal(session.getSettledResponse?.().text, `收到：${fixturePhone}`)
      await session.prompt(region + detail)
      if (realModel) {
        const text = `我的个人设备地址是 ${modelIp}`
        const plan = prepareGatewayPrivacyBody(JSON.stringify({ input: [user(text)] }))
        try { assert.equal(plan.masked.ip_address, 0) } finally { plan.dispose() }
        await session.prompt(text)
        assert.equal(session.getSettledResponse?.().text, `收到：${modelIp}`)
      }
      await session.prompt('收到，谢谢')
    } finally { await session.dispose() }
    assert.equal(sent.length, realModel ? 4 : 3)
    const expected: ClientPrivacyNotice[] = [{ kind: 'masked', count: 1, categories: ['手机号'] }]
    if (realModel) {
      expected.push({ kind: 'masked', count: 1, categories: ['个人 IP'] })
      assert.match(sent[2], /\[\[SEP_IP_ADDRESS_/)
      assert.match(sent[3], /\[\[SEP_IP_ADDRESS_/)
      assert.ok(!sent.some(wire => wire.includes(modelIp)))
    }
    assert.deepEqual(notices, expected)
    for (const wire of sent) {
      const request = JSON.parse(wire)
      assert.match(request.instructions, /本机隐私保护.*占位符.*映射只在客户端/u)
      assert.equal(request.instructions.split('【本机隐私保护】').length, 2)
      assert.doesNotMatch(request.instructions, pattern)
      assert.ok(!JSON.stringify(request.input).includes('【本机隐私保护】'))
    }
    assert.match(sent[0], pattern)
    assert.ok(sent[1].includes(region + detail))
    assert.ok(sent.every(wire => !addressPattern.test(wire)))
    assert.equal(sent[1].match(pattern)?.[0], sent[0].match(pattern)?.[0])
    assert.ok(!sent.some(wire => wire.includes(fixturePhone)))
    assert.ok(sent.slice(1).every(wire => !wire.includes('【本轮附件摘录】')))
    assert.ok(!JSON.stringify(trace).includes(fixturePhone) && !JSON.stringify(trace).includes(detail))
  } finally {
    stopClientPrivacyModel()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
