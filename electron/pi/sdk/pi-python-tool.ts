import { createHash } from 'node:crypto'
import { realpath, lstat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PiDefineTool } from './pi-coding-agent-adapter'
import { Type, type Static } from 'typebox'
import { z } from 'zod'
import { RUN_POWERSHELL_TOOL, RUN_PYTHON_TOOL } from '../../../src/shared/python-tool'
import type { ScriptExportIssue, ToolDisplayOutcome } from '../../../src/shared/arrangement-tool-progress'
import { NATIVE_EXECUTION_FIXTURE_OPERATIONS, type NativeExecutionFixture } from '../../domain/native-execution-fixture'
import { redactText } from '../../common/redact'
import { scriptExportIssue, scriptFailureMessage } from '../../common/tool-failure-message'
import { logger } from '../../common/logger'
import { boundOriginal, canRequestManagedFileWrite, externalFileCandidate, isManagedReadException, managedFilePath, managedPythonOutputPath, managedReadPath, managedWriteTarget } from '../../../pi-extension/guard'
import { prepareOfficeInputBytes } from '../../runtime/original-document-formats'
import { PYTHON_CODE_LIMIT, PYTHON_FILE_LIMIT, PYTHON_TIMEOUT_SECONDS, pythonGuestFilename, readPythonFile, runPython } from '../../runtime/python-runtime'
import type { PythonResult } from '../../runtime/python-runtime'
import { openPythonExport, pythonExportFailure, pythonExportSessionKey, type PythonExportResult } from '../../data/python-export-store'
import { pythonDirectory, pythonErrno, pythonFileIdentity, pythonPathKey, pythonRelativePath, pythonTreeBytes, PythonFileError } from '../../data/python-file-tree'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { isManagedTextPath, managedTextMaxBytes } from '../../common/managed-text-files'
import { canReplaceOriginalDocument, prepareOriginalDocument } from './pi-original-document'
import { allowsScheduledNativeScripts } from '../../runtime/file-tool-policy'
import { prepareScriptInputDirectory, type SkillDirectoryAlias } from './pi-scheduled-skill-read'
import type { ScriptInputDirectory } from '../../data/python-file-tree'
import type { ConversationScriptExecution } from '../../runtime/conversation-script-runtime'
import { boundedScriptTimeout, DEFAULT_SCRIPT_JOB_TIMEOUT_MS, MAX_SCRIPT_JOB_TIMEOUT_MS, validScriptJobTimeout } from '../../runtime/script-run-limits'
import type { ScriptJobPublication } from '../../runtime/scoped-script-jobs'

interface ScriptToolDetails {
  isError: boolean
  notExecuted?: true
  toolOutcome?: ToolDisplayOutcome
  scriptExportIssue?: ScriptExportIssue
  failureMessage?: string
}

const purposeLimit = 240
const log = logger.child('script-tool')
const running = new Set<string>()
const maxInputs = 16
const filePath = z.string().min(1).max(1024)
const guestName = z.string().refine(pythonGuestFilename)
const fileInput = z.object({ path: filePath, name: guestName }).strict()
const inputSchema = z.object({
  resultMode: z.enum(['stdout', 'export']),
  purpose: z.string().trim().min(1).max(purposeLimit).refine(purpose =>
    Array.from(purpose).every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)),
  code: z.string().min(1).max(PYTHON_CODE_LIMIT).refine(code => !code.includes('\0') && Buffer.byteLength(code) <= PYTHON_CODE_LIMIT).optional(),
  inputs: z.array(fileInput.extend({ mode: z.enum(['raw', 'office-compat']).optional() })).max(maxInputs).optional(),
  inputDirs: z.array(fileInput).max(maxInputs).optional(),
  output: fileInput.optional(),
  outputDir: filePath.optional(),
  replaceOriginal: fileInput.optional(),
  resumeExport: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  run_in_background: z.boolean().optional(),
  timeoutMs: z.number().refine(validScriptJobTimeout).optional(),
  summarize_after: z.boolean().optional(),
}).strict()

// Pi prepares arguments before validating its model-facing schema. This also supports older direct callers.
function prepareScriptArguments(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const args = raw as Record<string, unknown>
  if (args.resultMode !== undefined) return raw
  const { output, outputDir, replaceOriginal, resumeExport } = args
  return { ...args, resultMode: [output, outputDir, replaceOriginal, resumeExport].some(value => value !== undefined) ? 'export' : 'stdout' }
}

const within = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}
const denied = () => new PythonFileError('PATH_DENIED', 'File access denied by task policy or the path changed.')
const isSuccess = (result: { status: string; exitCode: number | null }) => result.status === 'finished' && result.exitCode === 0
const wasiFailureHint: Record<NonNullable<PythonResult['wasiFailure']>, string> = {
  ZIP_COMPRESSION_UNAVAILABLE: 'WASI Python has no zlib. Write new ZIP or Office containers with zipfile.ZIP_STORED. For compressed DOCX, XLSX or PPTX inputs, use inputs mode office-compat. For other compressed inputs use a dedicated authorized tool. Reuse any source data already saved.',
  MODULE_UNAVAILABLE: 'Use the bundled standard library or an available dedicated tool. Reuse any source data already saved.',
  EXECUTION_BUDGET_EXCEEDED: 'The script exhausted its WASI execution budget. Reuse any source data already saved, pass it as a declared input file, and process it in smaller batches or use an available dedicated tool. Do not repeat the same script unchanged.',
}

export function pythonToolAllowed(config: Pick<PiAgentSessionConfig, 'disableTools' | 'disablePython'>): boolean {
  return !config.disableTools && !config.disablePython
}

export function scriptToolSummary(input: unknown): { purpose?: string } {
  if (!input || typeof input !== 'object' || !('purpose' in input) || typeof input.purpose !== 'string') return {}
  return { purpose: redactText(input.purpose.slice(0, purposeLimit)) }
}

export function pythonFixtureTool(defineTool: PiDefineTool, execute: NativeExecutionFixture) {
  const inputSchema = z.object({ operation: z.enum(NATIVE_EXECUTION_FIXTURE_OPERATIONS) }).strict()
  return defineTool({
    name: RUN_PYTHON_TOOL,
    label: 'Python fixture',
    description: 'Synthetic conversation test. Run a fixed fixture operation, not Python code.',
    parameters: Type.Object({ operation: Type.Union(NATIVE_EXECUTION_FIXTURE_OPERATIONS.map(value => Type.Literal(value))) }, { additionalProperties: false }),
    async execute(_callId, params, signal) {
      await execute(inputSchema.parse(params).operation, signal)
      return { content: [{ type: 'text', text: 'Native execution fixture completed.' }], details: { status: 'completed' } }
    },
  })
}

export function pythonTool(defineTool: PiDefineTool, config: PiAgentSessionConfig, executable: string, execute: ConversationScriptExecution = runPython, skillAlias?: SkillDirectoryAlias,
  tableInputs?: ReadonlyMap<string, Buffer>) {
  return scriptFileTool(defineTool, config, executable, execute, RUN_PYTHON_TOOL, skillAlias, tableInputs)
}

export function powerShellToolAllowed(config: PiAgentSessionConfig): boolean {
  const policy = config.toolPolicy
  return !!config.executePowerShell && !config.disableTools && !config.nativeExecutionFixture && !!policy?.fileAccess &&
    (!policy.unattended || !!config.scriptLifetime && allowsScheduledNativeScripts(policy)) && !policy.allowedPaths.length && !policy.deniedPaths.length &&
    (policy.fileAccess !== 'local' || policy.preset !== 'read-only' && !policy.confirmFileWrites &&
      policy.allowedTools.includes('read') && policy.allowedTools.includes('write'))
}

export function powerShellTool(defineTool: PiDefineTool, config: PiAgentSessionConfig, execute: NonNullable<PiAgentSessionConfig['executePowerShell']>, skillAlias?: SkillDirectoryAlias) {
  return scriptFileTool(defineTool, config, '', execute, RUN_POWERSHELL_TOOL, skillAlias)
}

function scriptFileTool(defineTool: PiDefineTool, config: PiAgentSessionConfig, executable: string, execute: ConversationScriptExecution,
  toolName: typeof RUN_PYTHON_TOOL | typeof RUN_POWERSHELL_TOOL, skillAlias?: SkillDirectoryAlias, tableInputs?: ReadonlyMap<string, Buffer>) {
  const isPython = toolName === RUN_PYTHON_TOOL
  const isWasi = isPython && execute === runPython
  const language = isPython ? 'Python' : 'PowerShell'
  const policy = config.toolPolicy
  const canRead = !!policy?.fileAccess && policy.allowedTools.includes('read')
  const canWrite = canRequestManagedFileWrite(policy)
  const canReplace = isPython && canReplaceOriginalDocument(config)
  const jobs = execute.prepareJob && config.scriptJobs
  const attachedTimeout = config.scriptTimeout
  const limitations = !isWasi
    ? policy?.fileAccess === 'local'
      ? 'This turn has full local file access: use ordinary file APIs with absolute paths to read or change files the desktop account can access, only as requested. Direct changes are immediate and are not automatically registered as deliverables or rolled back on cancellation. Use declared outputs for managed delivery. Do not spawn subprocesses or install packages.'
      : 'Use only the authorized input copies and declared outputs for task files. Do not spawn subprocesses or install packages.'
    : 'Isolated WASI Python with the bundled standard library. No network, subprocesses or package installation. zlib, openpyxl and other third-party packages are unavailable. Use zipfile.ZIP_STORED to write ZIP containers, including XLSX, DOCX and PPTX. For sizeable structured data, save it separately and pass it as an input file instead of embedding the records in code. Offline processing has an execution budget. Prefer an available dedicated document tool for supported document operations.'
  const ownedOutputs = new Map<string, string>()
  const pathFields = { path: Type.String(), name: Type.String() }
  const parameters = Type.Object({
    resultMode: canWrite ? Type.Union([Type.Literal('stdout'), Type.Literal('export')], {
      description: 'Use stdout for a check or calculation that only prints results. Use export only when this call must deliver files.',
    }) : Type.Literal('stdout'),
    purpose: Type.String({ minLength: 1, maxLength: purposeLimit }),
    code: canWrite ? Type.Optional(Type.String({ minLength: 1, maxLength: PYTHON_CODE_LIMIT })) : Type.String({ minLength: 1, maxLength: PYTHON_CODE_LIMIT }),
    ...(canRead ? {
      inputs: Type.Optional(Type.Array(Type.Object({ ...pathFields, ...(isPython ? { mode: Type.Optional(Type.Union([Type.Literal('raw'), Type.Literal('office-compat')])) } : {}) }, { additionalProperties: false }), { maxItems: maxInputs })),
      inputDirs: Type.Optional(Type.Array(Type.Object(pathFields, { additionalProperties: false }), { maxItems: maxInputs })),
    } : {}),
    ...(canWrite ? {
      output: Type.Optional(Type.Object({
        name: Type.String({ description: 'Exact filename written by the script under outputs/, including its extension. Do not include outputs/.' }),
        path: Type.String({ description: 'Destination where the host saves the declared file; not the script path.' }),
      }, { additionalProperties: false, description: 'Deliver one named file to output.path. It already includes the destination directory. Omit outputDir and replaceOriginal.' })),
      outputDir: Type.Optional(Type.String({ description: 'Deliver all files under outputs/ into this workspace-relative directory. Omit output and replaceOriginal.' })),
      resumeExport: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
    } : {}),
    ...(canReplace ? { replaceOriginal: Type.Optional(Type.Object({ name: Type.String(), path: Type.String() }, { additionalProperties: false })) } : {}),
    ...(jobs ? { run_in_background: Type.Optional(Type.Boolean()) } : {}),
    ...(jobs || attachedTimeout ? { timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SCRIPT_JOB_TIMEOUT_MS })) } : {}),
    ...(jobs && config.summarizeScriptJob ? { summarize_after: Type.Optional(Type.Boolean({ description: 'Request a later read-only model turn only when the user needs a written interpretation or conclusion, not for displaying submitted files or a deterministic status.' })) } : {}),
  }, { additionalProperties: false })
  return defineTool<typeof parameters, ScriptToolDetails>({
    name: toolName,
    label: `运行 ${language}`,
    executionMode: 'sequential',
    description: `Run ${language} in a temporary workspace using ${isPython ? 'the bundled runtime' : 'Windows PowerShell'}. Use ordinary file APIs and use scratch/ for intermediate files. ${limitations} Use the outcome to report whether this call completed.` +
      ` Choose resultMode for each call. For checks or calculations that only return text, use stdout with ${isPython ? 'print()' : 'Write-Output'}. Omit output, outputDir, replaceOriginal and resumeExport even when an earlier call exported files. To report a failed check as a failed call, exit with a nonzero code.` +
      (isPython ? ' For read-only spreadsheet inspection or spot checks, prefer the dedicated attachment spreadsheet operations or xlsx_file when available. If Python is needed and the model needs tabular results, print one compact JSON object with columns (string labels) and rows (arrays in the same order), with no surrounding log text. Include only required rows and columns; keep identifiers as strings to preserve leading zeros and exact digits. Avoid aligned text or DataFrame repr for tabular stdout. This does not apply to file exports or non-tabular output.' : '') +
      (canWrite ? ' Use resultMode export for delivery and recovery. For new delivery, choose one of output, outputDir, or replaceOriginal when available.' : '') +
      (canRead ? ' Import permitted files with inputs and permitted workspace directories with inputDirs as editable {path,name} copies under inputs/<name>. Directories preserve bytes. Changes to imported copies are not written back.' +
        (skillAlias && !config.disableSkills ? ' Use inputDirs with an advertised @skill/<name> alias to copy an approved package, or append a package-root-relative subdirectory. Do not pass the parent skill cache or ask the user to re-upload approved files.' : '') +
        (isPython ? ' Use inputs mode raw for original bytes. Legacy Office inputs or mode office-compat use uncompressed ZIP copies.' : ' PowerShell imports files as original bytes.') : ' This run cannot import host files.') +
      (canWrite ? ` Use this instead of write for new UTF-8 files larger than 128 KiB. Generate the content in ${language} or use an authorized input rather than embedding a large payload in code. This does not grant permission to overwrite existing files.` : '') +
      (canWrite ? ` For directory export, outputDir is an allowed workspace-relative directory ("." for the workspace root). Put all final files under outputs/. Nested regular files are saved as bytes and existing files are not overwritten. For single-file export, output.name must exactly match the filename under outputs/, including its extension. output.path includes the destination directory. Example: write outputs/report.txt and use output {"name":"report.txt","path":"results/report.txt"}. For a recoverable export failure, use resumeExport with the returned receipt and the same destination, without code. Do not rerun ${language} to repair registration.` : ` This run cannot save results to host files; use ${isPython ? 'print()' : 'Write-Output'} to return results.`) +
      (jobs ? ' For a long-running script, set run_in_background to return a job ID. A running script may also move to the background after two minutes. Only new files in the authorized workspace can be published by a background job. Use job_output to inspect the existing job. A job ID is not a successful result; do not rerun a submitted job or poll in a loop.' : '') +
      (attachedTimeout ? ' Script execution stays attached to this step. The default is 30 minutes. Set timeoutMs only when needed (maximum 2 hours). A scheduled run can shorten this limit. Check the result before continuing; do not automatically repeat a timed-out script with side effects.' : '') +
      (policy?.confirmFileWrites ? ' Each file saved to the host needs a fresh user approval, including in the workspace.' : '') +
      (canReplace ? ' Only when the user explicitly asks to modify the original DOCX, XLSX, PPTX or PDF, declare replaceOriginal {path: "@original/<attachmentId>", name: "document.<same-extension>"} instead of output. Read inputs/<name> and write the edited document to outputs/<name>. Office inputs are stored ZIP copies: use zipfile with ZIP_STORED and format-aware XML changes, preserving unmodified parts. Do not save extracted text as a document. State the precise intended changes in purpose. The host validates the result, applies the current write approval policy and keeps a backup.' : ''),
    parameters,
    prepareArguments: raw => prepareScriptArguments(raw) as Static<typeof parameters>,
    async execute(id, raw, toolSignal) {
      if (!(isPython ? pythonToolAllowed(config) : powerShellToolAllowed(config))) throw new Error(`${language} is not available under this task policy.`)
      const lifetime = config.scriptLifetime
      const signal = lifetime ? toolSignal ? AbortSignal.any([lifetime.signal, toolSignal]) : lifetime.signal : toolSignal
      const checkLifetime = () => {
        if (!lifetime) return
        lifetime.assertCurrent()
        signal?.throwIfAborted()
      }
      checkLifetime()
      signal?.throwIfAborted()
      const parsed = inputSchema.safeParse(prepareScriptArguments(raw))
      if (!parsed.success) {
        if (parsed.error.issues.some(issue => issue.path[0] === 'timeoutMs')) throw new Error('脚本执行时限必须是 1 毫秒到 2 小时之间的整数。')
        throw new Error(`Provide a single-line purpose, valid file declarations, and up to 64 KiB of ${language} source.`)
      }
      const { resultMode, purpose, code, inputs = [], inputDirs = [], output, outputDir, replaceOriginal, resumeExport, run_in_background, timeoutMs, summarize_after } = parsed.data
      const deliveryFields = [output && 'output', outputDir && 'outputDir', replaceOriginal && 'replaceOriginal'].filter(Boolean)
      if (resultMode === 'stdout' && (deliveryFields.length || resumeExport)) {
        return rejectedScriptCall('标准输出模式不能包含文件交付参数。')
      }
      if (resultMode === 'export' && deliveryFields.length === 0) {
        return rejectedScriptCall('缺少文件交付参数。单文件请填写 output，批量文件请填写 outputDir。')
      }
      if (deliveryFields.length > 1) {
        return rejectedScriptCall(`不能同时填写 ${deliveryFields.join('、')}。单文件用 output 指定完整保存路径，批量文件用 outputDir 指定保存目录。`)
      }
      if (!isPython && (replaceOriginal || output?.path.startsWith('@original/') || inputs.some(file => file.mode !== undefined))) {
        throw new Error('Python-specific file declarations are not supported by PowerShell.')
      }
      if (((inputs.length || inputDirs.length) && !canRead) || ((output || outputDir || resumeExport) && !canWrite)) throw denied()
      if (replaceOriginal && !canReplace) {
        if (!canRead || !canWrite || policy?.unattended) throw new Error('File access denied by task policy.')
        throw new Error('No original document is bound for replacement in this turn. Reselect or drop the target original in this conversation.')
      }
      if (inputs.some(file => file.path.startsWith('@original/') && file.path.slice('@original/'.length) !== replaceOriginal?.path.slice('@original/'.length)))
        throw new Error('An original attachment can be read only under its existing local file permission.')
      if (resumeExport ? !output && !outputDir || code || inputs.length || inputDirs.length : !code) throw new Error(`Provide ${language} code, or a resume receipt and its destination without code.`)
      const inputNames = [...inputs, ...inputDirs].map(file => file.name).concat(replaceOriginal ? [replaceOriginal.name] : [])
      if (new Set(inputNames.map(pythonPathKey)).size !== inputNames.length) throw new Error('Input names must be unique.')
      signal?.throwIfAborted()
      const cwd = await realpath(config.workspaceDir)
      const requestedFile = output && !output.path.startsWith('@original/') && managedWriteTarget(output.path, policy!)
      const candidate = requestedFile ? resolve(cwd, requestedFile) : undefined
      const publication = jobs && config.scriptPublication &&
        (outputDir || candidate && within(cwd, candidate) && !await lstat(candidate).then(() => true, error => {
          if (!pythonErrno(error, 'ENOENT')) throw error
          return false
        })) ? config.scriptPublication : undefined
      const managed = jobs && !replaceOriginal && !resumeExport && (!(output || outputDir) || publication) ? jobs : undefined
      if (!managed && run_in_background) throw new Error('This script cannot be handed to a background job under the current runtime or file policy.')
      if (timeoutMs !== undefined && !managed && (!attachedTimeout || resumeExport)) throw new Error('This call does not support a custom script timeout.')
      if (summarize_after && (!managed || !config.summarizeScriptJob)) throw new Error('Automatic result analysis is not available for this job.')
      const deadline = (managed || attachedTimeout) && !resumeExport ? timeoutMs ?? DEFAULT_SCRIPT_JOB_TIMEOUT_MS : undefined
      const executionTimeout = () => deadline === undefined ? undefined : boundedScriptTimeout(deadline, attachedTimeout?.remainingScheduledTime)
      const lockKey = process.platform === 'win32' ? cwd.toLowerCase() : cwd
      if (running.has(lockKey)) throw new Error('Another script call is already pending or running in this workspace.')
      running.add(lockKey)
      try {
        signal?.throwIfAborted()
        const targetDescription = outputDir ?? (output && (boundOriginal(output.path, policy!)?.path ?? managedWriteTarget(output.path, policy!)))
        if (!policy?.unattended && !await config.authorizeTool({ toolName, input: { purpose: redactText(purpose),
          timeoutSeconds: (executionTimeout() ?? PYTHON_TIMEOUT_SECONDS * 1_000) / 1_000,
          ...(inputs.length || inputDirs.length ? { inputScope: [...inputs, ...inputDirs].map(item => redactText(item.path)) } : {}),
          ...(targetDescription ? { outputScope: redactText(resolve(cwd, targetDescription)) } : {}),
          ...(resumeExport ? { resumeExport: true } : {}),
        } })) {
          throw new Error(`${language} execution was not approved.`)
        }
        signal?.throwIfAborted()
        if (await realpath(config.workspaceDir) !== cwd) throw new Error('The task workspace changed before execution.')
        const exporter = output || outputDir ? await prepareExport(config, cwd, id, output, outputDir, resumeExport, ownedOutputs, toolName, signal) : undefined
        if (exporter) {
          const prior = await exporter.store.resume()
          checkLifetime()
          if (prior || resumeExport) {
            const exported = prior ?? failedExport(new PythonFileError('OUTPUT_SAVE_FAILED', `Export receipt not found. ${language} was not rerun.`))
            return pythonResponse(undefined, exported, exporter.key)
          }
        }
        const files = new Map<string, Buffer>()
        const directories = new Map<string, ScriptInputDirectory>()
        const original = replaceOriginal && await prepareOriginalDocument(config, replaceOriginal.path, replaceOriginal.name, signal)
        if (original && replaceOriginal) files.set(replaceOriginal.name, original.bytes)
        let remaining = (original ? PYTHON_FILE_LIMIT : pythonTreeBytes) - (original?.bytes.length ?? 0)
        let compatibilityRemaining = PYTHON_FILE_LIMIT - (original?.bytes.length ?? 0)
        for (const dir of inputDirs) {
          checkLifetime()
          signal?.throwIfAborted()
          directories.set(dir.name, await prepareScriptInputDirectory(dir.path, policy!, skillAlias, !config.disableSkills))
        }
        for (const file of inputs) {
          if (file.path.startsWith('@browser-table/')) {
            const bytes = isPython && tableInputs?.get(file.path)
            if (!bytes || bytes.length > remaining || file.mode === 'office-compat') throw denied()
            files.set(file.name, Buffer.from(bytes))
            remaining -= bytes.length
            continue
          }
          const activePolicy = policy!
          const inputRef = file.path.startsWith('@attachment/')
          const inputPath = inputRef ? activePolicy.attachmentInputsByRef?.get(file.path)
            : file.path.startsWith('@original/') ? activePolicy.originalFiles?.get(file.path)?.path : file.path
          if (!inputPath || inputRef && !isManagedReadException(inputPath, activePolicy)) throw denied()
          let path = managedReadPath(inputPath, activePolicy, 'file')
          if (!path) {
            const candidate = externalFileCandidate(file.path, activePolicy)
            if (candidate && managedFilePath(candidate, { ...activePolicy, fileAccess: 'local' }) && (await lstat(candidate)).isFile() &&
              await config.authorizeTool({ toolName: 'file_select_original', input: { path: candidate } })) {
              path = managedFilePath(candidate, { ...activePolicy, fileAccess: 'local' })
            }
          }
          signal?.throwIfAborted()
          if (!path) throw new Error(`${language} input was denied by task policy.`)
          const extension = extname(activePolicy.attachmentNamesByPath?.get(path) ?? path).toLowerCase()
          const rawBytes = !isPython || file.mode === 'raw'
          const limit = rawBytes ? remaining : Math.min(remaining, compatibilityRemaining)
          const input = await readPythonFile(path, limit)
          const bytes = rawBytes ? input : prepareOfficeInputBytes(input, extension, limit)
          if (!rawBytes) compatibilityRemaining -= bytes.length
          remaining -= bytes.length
          files.set(file.name, bytes)
        }
        let exported: PythonExportResult = { status: exporter ? 'failed' : 'not_requested', files: [] }
        checkLifetime()
        if (managed) {
          const prepared = await execute.prepareJob!({ code: code!, signal, inputs: files, inputDirectories: directories,
            assertJobCurrent: managed.assertCurrent,
            ...(publication && exporter && { visitOutputs: jobOutputCollector(config, cwd, id, output, outputDir, toolName,
              managed.assertCurrent, publication, exporter.key) }),
          })
          let receipt: Awaited<ReturnType<typeof managed.submit>>
          try {
            checkLifetime()
            receipt = await managed.submit({ callId: id, runId: config.runId, engine: isPython ? 'python' : 'powershell',
              purpose, timeoutMs: deadline, background: run_in_background, turnSignal: signal,
              summarize: summarize_after ? config.summarizeScriptJob : undefined,
              assertEligible: managed.assertCurrent, ...prepared })
          } catch (error) { await prepared.discard(); throw error }
          const { job } = receipt
          if (receipt.type === 'background') return {
            content: [{ type: 'text' as const, text: JSON.stringify({ jobId: job.jobId, engine: job.engine,
              mode: 'background', status: job.state, timeoutMs: job.timeoutMs, outcome: submittedScriptJob }) }],
            details: { isError: false, toolOutcome: submittedScriptJob },
          }
          checkLifetime()
          if (!job.execution) throw new Error(job.state === 'unknown'
            ? 'Script termination is unverified. Check the existing job and do not rerun it.' : `Script job ${job.state}.`)
          return pythonResponse(job.execution, job.delivery?.result ?? exported, job.delivery?.receipt)
        }
        if (process.defaultApp) log.info('script backend selected', { tool: isPython ? RUN_PYTHON_TOOL : RUN_POWERSHELL_TOOL, backend: execute === runPython ? 'wasi' : 'native' })
        const { binaryFile, status, exitCode, stdout, stderr, truncated, wasiFailure } = await execute(executable, code!, signal, {
          inputs: files, inputDirectories: directories, binaryOutput: replaceOriginal?.name, timeoutMs: executionTimeout(),
          visitOutputs: exporter && (async root => {
            try { exported = await exporter.store.collect(root) }
            catch (error) { exported = failedExport(error, output?.name, language) }
          }),
        })
        checkLifetime()
        const execution = { status, exitCode, stdout, stderr, truncated, ...(isWasi && wasiFailure ? { wasiFailure } : {}) }
        if (original && replaceOriginal && isSuccess(execution)) {
          signal?.throwIfAborted()
          if (!binaryFile) return pythonResponse(execution, failedExport(
            new PythonFileError('NO_OUTPUT', `Python did not produce the replacement document outputs/${replaceOriginal.name}.`)))
          if (await realpath(config.workspaceDir) !== cwd) throw new Error('The task workspace changed before saving.')
          const replacement = await original.replace(binaryFile, purpose)
          const response = pythonResponse(execution, exported)
          response.content.push({ type: 'text', text: replacement })
          return response
        }
        if (policy?.unattended && !config.scheduledBackupDirectory && exported.error?.code === 'OUTPUT_CONFLICT') {
          await config.reportPolicyEvent?.('tool_call_blocked', { reason: 'scheduled-file-exists' })
        }
        return pythonResponse(execution, exported, exporter?.key)
      } catch (error) {
        if (error instanceof PythonFileError) {
          return pythonResponse(undefined, failedExport(error))
        }
        throw error
      } finally { running.delete(lockKey) }
    },
  })
}

function failedExport(error: unknown, outputName?: string, language = 'Python'): PythonExportResult {
  if (outputName && error instanceof PythonFileError && error.code === 'NO_OUTPUT') {
    error = new PythonFileError('NO_OUTPUT', `${language} did not produce outputs/${outputName}. Match output.name to the filename the script writes, including its extension. output.path is only the destination.`)
  }
  return { status: 'failed', files: [], error: pythonExportFailure(error) }
}

const submittedScriptJob = { state: 'submitted', message: '脚本任务已提交，执行和交付结果待确认。' } satisfies ToolDisplayOutcome

function rejectedScriptCall(message: string) {
  const outcome = { state: 'not-executed', message } satisfies ToolDisplayOutcome
  return { content: [{ type: 'text' as const, text: JSON.stringify({ outcome }) }], details: { isError: true, notExecuted: true as const, toolOutcome: outcome } }
}

export function scriptCallOutcome(execution: PythonResult | undefined, exported: PythonExportResult | undefined):
  { state: 'completed' } | ToolDisplayOutcome {
  if (execution && !isSuccess(execution)) return { state: 'failed', message: scriptFailureMessage(execution) ?? '脚本执行失败。' }
  if (exported?.status === 'partial') return { state: 'partial', message: '文件交付未全部完成。' }
  if (exported?.status === 'failed') return { state: 'failed', message: exported.error?.code === 'NO_OUTPUT'
    ? '文件交付失败，未生成声明的输出文件。' : '文件交付失败。' }
  return { state: 'completed' }
}

function pythonResponse(execution: PythonResult | undefined, exported: PythonExportResult, key?: string) {
  const executionFailed = execution !== undefined && !isSuccess(execution)
  const failureMessage = executionFailed ? scriptFailureMessage(execution) : undefined
  const exportIssue = scriptExportIssue(execution, exported)
  const outcome = scriptCallOutcome(execution, exported)
  const exportResult = executionFailed && exported.status !== 'not_requested'
    ? { status: 'not_attempted', files: [], message: 'Script execution did not complete successfully. The host did not attempt to publish any declared outputs.' }
    : exported
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ outcome, execution: execution ?? null, export: exportResult,
      ...(execution?.wasiFailure ? { recovery: wasiFailureHint[execution.wasiFailure] } : {}),
      ...(key && !executionFailed && (exported.status === 'partial' || exported.files.length > 0) ? { exportReceipt: key } : {}) }) }],
    details: { isError: outcome.state !== 'completed', ...(outcome.state !== 'completed' ? { toolOutcome: outcome } : {}),
      ...(exportIssue ? { scriptExportIssue: exportIssue } : {}),
      ...(failureMessage ? { failureMessage } : {}) },
  }
}

async function prepareExport(config: PiAgentSessionConfig, workspace: string, id: string, output: { name: string; path: string } | undefined,
  outputDir: string | undefined, receipt: string | undefined, ownedOutputs: Map<string, string>,
  toolName: typeof RUN_PYTHON_TOOL | typeof RUN_POWERSHELL_TOOL, signal?: AbortSignal,
  jobPublication?: { approveCreation: (path: string, bytes: number) => Promise<boolean> }) {
  const policy = config.toolPolicy!
  const assertCurrent = config.scriptLifetime?.assertCurrent
  const workspacePolicy = { ...policy, fileAccess: 'workspace' as const }
  const workspaceIdentity = pythonFileIdentity(await pythonDirectory(workspace))
  const binding = output?.path.startsWith('@original/') ? boundOriginal(output.path, policy) : undefined
  let requested: string | null
  if (output) {
    requested = binding?.path ?? managedWriteTarget(output.path, policy)
    if (!requested || requested.startsWith('@original/') || !managedPythonOutputPath(requested, { ...policy, fileAccess: 'local' })) throw denied()
  } else {
    const parts = outputDir === '.' ? [] : pythonRelativePath(outputDir!)
    if (!parts) throw denied()
    requested = join(workspace, ...parts)
  }
  const candidate = resolve(workspace, requested)
  const external = !within(workspace, candidate)
  if (jobPublication && (external || binding)) throw denied()
  const existingExternal = external ? await lstat(candidate).then(() => true, error => {
    if (!pythonErrno(error, 'ENOENT')) throw error
    return false
  }) : false
  if (external && (!output || policy.unattended || !(existingExternal || policy.allowExternalSaveAs || policy.fileAccess === 'local'))) throw denied()
  const activePolicy = external ? { ...policy, fileAccess: 'local' as const } : workspacePolicy
  const validateFile = (path: string) => {
    assertCurrent?.()
    if ((external ? path !== candidate : !within(workspace, path) || !pythonRelativePath(relative(workspace, path))) ||
      managedPythonOutputPath(path, activePolicy) !== path) throw denied()
  }
  const validateDirectory = async (path: string) => {
    assertCurrent?.()
    if (await realpath(config.workspaceDir) !== workspace || pythonFileIdentity(await pythonDirectory(workspace)) !== workspaceIdentity ||
      (external ? path !== dirname(candidate) : !within(workspace, path))) throw denied()
    let current = path
    while (true) {
      try { await pythonDirectory(current); return }
      catch (error) {
        if (external || !pythonErrno(error, 'ENOENT') || current === workspace || dirname(current) === current) throw error
        current = dirname(current)
      }
    }
  }
  if (output) validateFile(candidate)
  else if (managedPythonOutputPath(candidate, workspacePolicy) !== candidate) throw denied()
  await validateDirectory(output ? dirname(candidate) : candidate)
  if (external && !existingExternal && (binding || !policy.confirmFileWrites && policy.fileAccess !== 'local' &&
    !await config.authorizeTool({ toolName: 'file_save_as', input: { path: candidate } }))) throw denied()
  assertCurrent?.()
  signal?.throwIfAborted()
  const key = receipt ?? pythonExportSessionKey(config.resumeSessionFile ? dirname(config.resumeSessionFile) : config.sessionDir, id)
  const pythonStateDir = config.pythonExportStateDir ?? join(config.agentDir, 'python-exports')
  const stateDir = toolName === RUN_PYTHON_TOOL ? pythonStateDir : join(dirname(pythonStateDir), 'powershell-exports')
  const store = await openPythonExport({ workspace, stateDir, callId: key, target: candidate, signal, assertCurrent,
    scheduledBackupDirectory: policy.unattended ? config.scheduledBackupDirectory : undefined,
    single: output && { guestName: output.name, external }, validateDirectory, validateFile, register: config.registerWrittenFile,
    requireExisting: !!binding || external && existingExternal,
    requirePrivateStage: external && existingExternal && policy.fileAccess !== 'local',
    approveCreation: policy.confirmFileWrites ? async (path, newFileBytes) => {
      const approved = jobPublication ? await jobPublication.approveCreation(path, newFileBytes) :
        await config.authorizeTool({ toolName: external ? 'file_save_as' : 'file_edit_once', input: { path, before: null, newFileBytes } })
      if (!approved) throw denied()
      signal?.throwIfAborted()
    } : undefined,
    canReplaceExisting: (path, identity) => !jobPublication && isManagedTextPath(path) && (!policy.unattended || ownedOutputs.get(path) === identity) &&
      (!external || existingExternal) && (!binding || binding.identity === identity),
    approveReplacement: async (path, staged, previous, nextSha256) => {
      if (!managedFilePath(path, activePolicy, true)) throw denied()
      const restrictedExternal = external && !binding && policy.fileAccess !== 'local'
      const fixedTargetApproval = restrictedExternal && policy.allowFixedTargetScriptReplacement === true
      if (restrictedExternal && !fixedTargetApproval &&
        !await config.authorizeTool({ toolName: 'file_select_original', input: { path } })) throw denied()
      signal?.throwIfAborted()
      const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      const snapshot = async (file: string, hash: string) => {
        const bytes = await readPythonFile(file, managedTextMaxBytes)
        if (createHash('sha256').update(bytes).digest('hex') !== hash) throw denied()
        try { return decode.decode(bytes) } catch { throw new PythonFileError('OUTPUT_CONFLICT', 'Use a new path for binary Python output. The existing file was not overwritten.') }
      }
      const before = await snapshot(path, previous.sha256), after = await snapshot(staged, nextSha256)
      // Even identical bytes can replace the file on disk; a fixed external target still needs consent.
      if ((fixedTargetApproval || policy.confirmFileWrites || policy.fileAccess !== 'local' && ownedOutputs.get(path) !== previous.identity && before !== after) &&
        !await config.authorizeTool({ toolName: 'file_edit_once', input: { path, before, after },
          ...(!external && !binding && !policy.confirmFileWrites ? { registeredTool: true as const } : {}) })) throw denied()
    },
    onSaved: (path, identity) => { if (output) ownedOutputs.set(path, identity) },
  })
  return { key, store }
}

function jobOutputCollector(config: PiAgentSessionConfig, workspace: string, id: string, output: { name: string; path: string } | undefined,
  outputDir: string | undefined, toolName: typeof RUN_PYTHON_TOOL | typeof RUN_POWERSHELL_TOOL, assertCurrent: () => void,
  publication: ScriptJobPublication, key: string) {
  const { workspaceDir, agentDir, sessionDir, runId, modelId, gatewayUrl, pythonExportStateDir, toolPolicy } = config
  const detached: PiAgentSessionConfig = { workspaceDir, agentDir, sessionDir, runId, modelId, gatewayUrl, pythonExportStateDir,
    toolPolicy, getAccessToken: async () => '', authorizeTool: async () => false }
  return async (outputs: string, context: import('../../runtime/script-job-manager').ScriptJobExecutionContext) => {
    const signal = context.signal
    context.collecting('collecting')
    try {
      const result = await publication.publish(signal, context.isBackground(), async approveCreation => {
        const { store } = await prepareExport({ ...detached, scriptLifetime: { signal, assertCurrent },
          registerWrittenFile: path => publication.register(path, signal) }, workspace, id, output, outputDir,
        key, new Map(), toolName, signal, { approveCreation: async (path, bytes) => {
          context.collecting('awaiting-approval')
          try { return await approveCreation(path, bytes) }
          finally { context.collecting('collecting') }
        } })
        return store.collect(outputs)
      })
      context.delivered(result, result.files.length ? key : undefined)
    } catch (error) { context.delivered(failedExport(error, output?.name, toolName === RUN_PYTHON_TOOL ? 'Python' : 'PowerShell')) }
  }
}
