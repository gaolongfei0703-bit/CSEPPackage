import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { resolveScheduledOutcome, resolveWorkOutcome, SCHEDULED_EXTERNAL_UNVERIFIED_CODE, SCHEDULED_OUTCOME_UNVERIFIED_CODE, WORK_OUTCOME_LABELS } from './work-outcome'
import { RUNTIME_FAILURE_MESSAGES } from './runtime-feedback'

describe('unified 5-state work outcome resolution', () => {
  it('classifies scheduled runs into completed, partial, needs-verification, and failed with concrete details', () => {
    const fileExecution = {
      status: 'completed' as const,
      nodes: [{
        nodeId: 'employee-work',
        status: 'completed' as const,
        finalFiles: [{ id: 'report', path: '销售日报.md', format: 'md', size: 120, sha256: 'a'.repeat(64), nodeRunId: 'n1', validatedAt: 1 }],
      }],
    }

    // 1. Report generated + DingTalk send unverified => needs-verification ("销售日报.md 已生成，钉钉发送待核实...")
    const unverifiedDingtalk = resolveScheduledOutcome({
      run: {
        status: 'failed',
        error: { code: SCHEDULED_OUTCOME_UNVERIFIED_CODE, action: 'fail', outcomeUncertain: true, message: '缺少目标或回执核验' },
        operations: [
          { key: '1'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +dm', status: 'succeeded' },
          { key: '2'.repeat(64), tool: 'scheduled_external_work', status: 'not-executed', reason: 'not-attempted' },
        ],
      },
      execution: fileExecution,
    })
    assert.equal(unverifiedDingtalk?.state, 'needs-verification')
    assert.equal(unverifiedDingtalk?.label, WORK_OUTCOME_LABELS['needs-verification'])
    assert.match(unverifiedDingtalk?.detail ?? '', /销售日报\.md 已生成，钉钉发送待核实/)

    // 2a. Completed run with platform-submitted receipt stays completed (consistent with main)
    const submittedOnly = resolveScheduledOutcome({
      run: {
        status: 'completed',
        error: { code: 'SCHEDULED_OPERATION_SUBMITTED', action: 'warn', message: '平台已受理' },
        operations: [
          { key: '3'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +messages-send', status: 'succeeded', delivery: { action: 'chat +messages-send', target: '财务群', confirmation: 'submitted' } },
        ],
      },
      execution: fileExecution,
    })
    assert.equal(submittedOnly?.state, 'completed')

    const wechatSubmitted = resolveScheduledOutcome({
      run: {
        status: 'completed',
        error: { code: 'SCHEDULED_WECHAT_SUBMITTED', action: 'warn', message: '平台已受理' },
        operations: [
          { key: '7'.repeat(64), tool: 'wechat_send', target: 'bound-wechat', status: 'succeeded' },
        ],
      },
      execution: fileExecution,
    })
    assert.equal(wechatSubmitted?.state, 'completed')

    // 2b. Unconfirmed async send (status === 'unknown') => needs-verification
    const unknownAsyncSend = resolveScheduledOutcome({
      run: {
        status: 'failed',
        error: { code: 'SCHEDULED_OPERATION_UNKNOWN', action: 'fail', outcomeUncertain: true, message: '发送结果尚未核实' },
        operations: [
          { key: '8'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat message send', status: 'unknown', reason: 'receipt-unverified' },
        ],
      },
      execution: fileExecution,
    })
    assert.equal(unknownAsyncSend?.state, 'needs-verification')
    assert.match(unknownAsyncSend?.detail ?? '', /销售日报\.md 已生成，钉钉发送待核实/)

    // 3. Report generated + external send failed => partial
    const partialScheduled = resolveScheduledOutcome({
      run: {
        status: 'failed',
        error: { code: 'SCHEDULED_OPERATION_FAILED', action: 'fail', message: '钉钉发送失败' },
        operations: [
          { key: '4'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat +dm', status: 'failed', reason: 'authentication-required' },
        ],
      },
      execution: fileExecution,
    })
    assert.equal(partialScheduled?.state, 'partial')
    assert.match(partialScheduled?.detail ?? '', /销售日报\.md 已生成，钉钉发送未完成/)

    // 4a. Local-only completed with targetless external warning => stays completed (no false alarm)
    const localWarning = resolveScheduledOutcome({
      run: {
        status: 'completed',
        error: { code: SCHEDULED_EXTERNAL_UNVERIFIED_CODE, action: 'warn', message: '已完成计划内的本地成果' },
        operations: [{ key: '5'.repeat(64), tool: 'scheduled_external_work', status: 'not-executed', reason: 'not-attempted' }],
      },
      execution: fileExecution,
    })
    assert.equal(localWarning?.state, 'completed')

    // 4b. Completed with named unverified external target => needs-verification with exact target
    const namedUnverified = resolveScheduledOutcome({
      run: {
        status: 'completed',
        error: { code: SCHEDULED_EXTERNAL_UNVERIFIED_CODE, action: 'warn', message: '模型提示存在未核实的外部项' },
        operations: [{ key: '6'.repeat(64), tool: 'scheduled_external_work', target: '钉钉群通知', status: 'not-executed', reason: 'not-attempted' }],
      },
      execution: fileExecution,
    })
    assert.equal(namedUnverified?.state, 'needs-verification')
    assert.match(namedUnverified?.detail ?? '', /销售日报\.md 已生成，钉钉群通知待核实/)

    // 5. Clean completion => completed
    const clean = resolveScheduledOutcome({
      run: { status: 'completed', error: null, operations: [] },
      execution: fileExecution,
    })
    assert.equal(clean?.state, 'completed')

    // 6. Hard failure with no artifacts => failed
    const hardFailed = resolveScheduledOutcome({
      run: { status: 'failed', error: { code: 'MODEL_TIMEOUT', action: 'fail', message: '模型超时' }, operations: [] },
    })
    assert.equal(hardFailed?.state, 'failed')
    assert.equal(hardFailed?.detail, '模型超时')

    // 7. Workspace unverified scratch files (e.g., meta/*.b64) must not inflate accepted final deliverable count
    const withScratchFiles = resolveScheduledOutcome({
      run: {
        status: 'failed',
        error: { code: SCHEDULED_OUTCOME_UNVERIFIED_CODE, action: 'fail', outcomeUncertain: true, message: '未核实附件' },
        operations: [{ key: '9'.repeat(64), tool: 'dingtalk_execute', dingTalkAction: 'chat message send', status: 'succeeded' }],
      },
      execution: fileExecution,
      deliverables: [
        { name: '销售日报.md', category: 'final' },
        ...Array.from({ length: 30 }, (_, index) => ({ name: `cols_${index}.b64`, category: 'unverified' as const })),
      ],
    })
    assert.equal(withScratchFiles?.state, 'needs-verification')
    assert.match(withScratchFiles?.detail ?? '', /^销售日报\.md 已生成，钉钉发送待核实/)
    assert.doesNotMatch(withScratchFiles?.detail ?? '', /31 个文件/)
  })

  it('distinguishes all 5 states for ordinary conversations and arrangements', () => {
    // Save error preserved even when status is completed or failed
    const saveErr = resolveWorkOutcome({
      kind: 'conversation',
      status: 'failed',
      outcomeSummary: {
        state: 'save-error',
        label: '成果已生成，状态保存异常',
        detail: '本轮已生成 1 个文件，但最终状态保存异常',
        hasArtifacts: true,
        persistenceIssue: true,
      },
      deliverables: [{ name: '方案.docx' }],
    })
    assert.equal(saveErr?.state, 'save-error')
    assert.equal(saveErr?.label, '成果已生成，状态保存异常')

    // Conversation failed after producing a file => partial
    const partialConv = resolveWorkOutcome({
      kind: 'conversation',
      status: 'failed',
      stopReason: '后续步骤失败',
      deliverables: [{ name: '报表.xlsx' }],
    })
    assert.equal(partialConv?.state, 'partial')
    assert.match(partialConv?.detail ?? '', /报表\.xlsx 已生成/)

    // Arrangement with uncertain side effect => needs-verification
    const unverifiedConv = resolveWorkOutcome({
      kind: 'conversation',
      status: 'failed',
      stopReason: RUNTIME_FAILURE_MESSAGES.SIDE_EFFECT_UNCONFIRMED,
      deliverables: [{ name: '汇总.pdf' }],
    })
    assert.equal(unverifiedConv?.state, 'needs-verification')
    assert.match(unverifiedConv?.detail ?? '', /汇总\.pdf 已生成，外部结果待核实/)

    // Arrangement with 2 of 3 steps done => partial
    const partialFlow = resolveWorkOutcome({
      kind: 'flow',
      status: 'failed',
      steps: [{ state: 'done' }, { state: 'done' }, { state: 'failed' }],
      deliverables: [{ name: '分析报告.md', category: 'final' }],
    })
    assert.equal(partialFlow?.state, 'partial')
    assert.equal(partialFlow?.completedSteps, 2)
    assert.equal(partialFlow?.totalSteps, 3)
    assert.match(partialFlow?.detail ?? '', /已完成 2\/3 个步骤/)
  })
})
