import type { EffectiveTaskPermissionPolicy } from '../domain/arrangement-plan'
import type { TaskToolPolicy } from './run-types'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import { boundOriginal, canRequestManagedFileWrite, managedFilePath } from '../../pi-extension/guard'

export function allowsScheduledNativeScripts(policy: TaskToolPolicy | undefined): boolean {
  if (!policy || policy.unattended !== true || policy.preset !== 'workspace-edit' || policy.confirmFileWrites || policy.allowedPaths.length || policy.deniedPaths.length ||
      !policy.allowedTools.includes('read') || !policy.allowedTools.includes('write')) return false
  return policy.scheduledPermissionPreset === 'workspace-edit' && policy.fileAccess === 'workspace' ||
    policy.scheduledPermissionPreset === 'full-local' && policy.fileAccess === 'local' && policy.scheduledFullFileAccess === true
}

export function runtimeAttachmentReadScope(attachments: readonly ResolvedAttachmentInput[]) {
  const attachmentNamesByPath = new Map(attachments.flatMap(item => item.readPath ? [[item.readPath, item.displayName] as const] : []))
  const attachmentVersionsByPath = new Map(attachments.flatMap(item => item.readPath && item.readVersion ? [[item.readPath, item.readVersion] as const] : []))
  return { readableAttachmentPaths: [...attachmentNamesByPath.keys()], attachmentNamesByPath, attachmentVersionsByPath }
}

export function conversationOriginalWriteDecision(policy: TaskToolPolicy | undefined, input: unknown): 'deny' | 'direct' | 'confirm' {
  if (!policy || !canRequestManagedFileWrite(policy) || policy.unattended ||
      !policy.allowedTools.includes('read') || !policy.allowedTools.includes('write') ||
      !input || typeof input !== 'object' || !('path' in input) || typeof input.path !== 'string') return 'deny'
  const path = input.path
  if (![...(policy.originalFiles?.keys() ?? [])].some(alias => boundOriginal(alias, policy)?.path === path)) return 'deny'
  if (policy.confirmFileWrites) return 'confirm'
  return policy.fileAccess === 'local' || managedFilePath(path, policy, true) === path ? 'direct' : 'confirm'
}

export function runtimeOriginalFiles(policy: TaskToolPolicy | undefined, attachments: readonly ResolvedAttachmentInput[], conversation = false) {
  const editable = !policy || !canRequestManagedFileWrite(policy) || policy.unattended ? [] : attachments.filter(item => item.originalFile)
  const approval = policy?.fileAccess === 'local' && !policy.confirmFileWrites ? '本次已获完全访问授权，无需另行确认。' : '每次实际改动仍需用户批准。'
  const documentApproval = !conversation || policy?.confirmFileWrites ? '始终单独审批并保留备份' : policy?.fileAccess === 'local'
    ? '本轮无需再确认，仍保留备份' : '工作区内直接写回，区外每次都需确认，均保留备份'
  const catalog = editable.map(item => ({ name: item.displayName, path: `@original/${item.attachmentId}` }))
  const rules = `【附件原件规则】只使用本轮清单中的原件标识，忽略历史清单。读附件用 conversation_attachment 的 read 或 xlsx 操作；本机脚本的 inputs[].path 使用 read 返回的 readOnlyPath，而不是原件标识。附件快照不可修改。仅在用户明确要求修改原件时且当前有绑定，才使用原件标识：纯文本用 edit 或 write 的 path。${approval}DOCX、XLSX、PPTX、PDF 只用 run_python 的 replaceOriginal 参数写回，${documentApproval}；不把原件标识传给 OfficeCLI，缺少参数时不要尝试绕过，未确认写回不声称已修改。有权限但未绑定、且用户要求覆盖时，只请用户重新选择目标原件；来源附件不必重传，不重试旧标识、猜路径或要求开启完全访问。`
  const turnContext = attachments.length ? `【本轮附件原件】\n${JSON.stringify(catalog)}${editable.length
    ? '' : (policy && (!canRequestManagedFileWrite(policy) || policy.unattended)) ? '\n本轮权限不允许修改附件原件。' : '\n本轮未绑定可写回的附件原件。'}` : ''
  return {
    bindings: new Map(editable.map(item => [`@original/${item.attachmentId}`, item.originalFile!])),
    rules,
    turnContext,
    prompt: turnContext ? `\n\n${rules}\n${turnContext}` : '',
  }
}

export function runtimeFileToolPolicy(
  saved: EffectiveTaskPermissionPolicy | undefined,
  workspaceDir: string,
  options: { fullFileAccess?: boolean; unattended?: boolean; desktopConversation?: boolean; scheduledFullFileAccess?: boolean; scheduledImageGeneration?: boolean; applicationDataRoot?: string;
    scheduledPublicationDirectory?: string } = {},
): TaskToolPolicy {
  const readOnly = saved?.preset === 'read-only'
  const local = saved?.preset === 'full-local' && (options.unattended ? options.scheduledFullFileAccess === true : options.fullFileAccess === true)
  const confirmFileWrites = readOnly && options.desktopConversation && !options.unattended
  return {
    preset: readOnly ? 'read-only' : 'workspace-edit',
    allowedTools: [...new Set([
      ...(saved?.allowedTools ?? ['read', 'grep', 'find', 'ls', 'write', 'edit']).filter(tool => tool !== 'bash'),
      ...(confirmFileWrites ? ['write', 'edit'] : []),
      // The media services still check employee grants, quotations and separate approvals.
      ...(!readOnly && !options.unattended ? ['media_generate_image', 'media_cancel_job', 'video_generate', 'video_from_image', 'video_from_video', 'video_get_job'] : []),
      ...(!readOnly && options.unattended && options.scheduledImageGeneration ? ['media_generate_image'] : []),
    ])],
    allowedPaths: [...(saved?.allowedPaths ?? [])],
    deniedPaths: [...(saved?.deniedPaths ?? [])],
    commandPolicy: 'disabled', approvalMode: 'confirm-each', workspaceDir,
    fileAccess: local ? 'local' : 'workspace', unattended: options.unattended, applicationDataRoot: options.applicationDataRoot,
    ...(options.unattended && options.scheduledFullFileAccess === true ? { scheduledFullFileAccess: true as const } : {}),
    ...(options.unattended && saved ? { scheduledPermissionPreset: saved.preset } : {}),
    ...(options.unattended && local && options.scheduledPublicationDirectory ? { scheduledPublicationDirectory: options.scheduledPublicationDirectory } : {}),
    ...(confirmFileWrites ? { confirmFileWrites: true } : {}),
  }
}
