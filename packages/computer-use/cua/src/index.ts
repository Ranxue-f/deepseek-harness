/** Shared CUA tool execution, application consent, and object-runtime integration. */
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/types'
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import { NativeClient, NativeError, type NativeClientConfig, type NativeChannelFactory, type NativePrepareObserver } from './native-client.ts'
import { SystemInputControl } from './system-input.ts'
import { registerComputerUseSkill } from './skill.ts'
import { CuaHeldInputs } from './held-inputs.ts'
import { withHeldInputGuidance, withSystemInputGuidance } from './guidance.ts'
import { CuaPermissionStore } from './permission-store.ts'
import { ApplicationAuthorizationResult, installCuaAccess } from './access.ts'
import type { CuaApplicationGrant, CuaApplicationId, CuaSystemPermission } from './access-types.ts'
import type { CuaAppHandle, CuaCompanionLauncher, CuaOperation, CuaOperationInput, CuaOperationSubmitEvent, CuaStartupCapabilities } from './types.ts'
import { ApplicationIcon, AppResult, NativeScreenshotResult, Request, SystemInputRequest, ScreenshotResult } from './protocol.ts'
import { CuaConfigFields, type CuaScreenshotTargetConfig, type CuaStandaloneRunCodeConfig } from './config.ts'
import { fixedScreenshotTarget, installCuaTools } from './tool-registration.ts'
import { CuaCoordinates } from './coordinates.ts'
import { observeNativeWindows } from './native-observation.ts'
import { ToolArgsError, ToolContextUnavailableError, type ToolDefinition, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-computer-use'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'

export { CuaAccess } from './access.ts'
export type { CuaCompanionLauncher, CuaOperationInput, CuaOperationPrepareEvent, CuaOperationSubmitEvent, CuaStartupCapabilities } from './types.ts'
export type { CuaPrograms } from './tool-registration.ts'

// 平台提供方（macOS、Windows）会用 CuaConfigFields 扩展自己的配置，所以这里的字段是两层共用的部分。
// 超时和大小上限不是调优参数：原生 helper 是独立进程，请求丢失、返回过大或系统调用不返回时，
// 共享层必须能及时取消、拒绝或断开，而不能一直等下去。权限和程序设置则决定哪些能力进入模型上下文。
/** Native executable and per-operation resource bounds. */
export interface CuaConfig {
  /** Override the profile preference. Without either setting, explicit system input is blocked. */
  blockSystemInput?: boolean | undefined
  /** Ask once per live Session before explicitly requested system keyboard or mouse input. */
  requireSystemInputApproval: boolean
  /**
   * Preset receiving raw cua; every other Agent, with or without a preset, receives cua_run_code while its
   * program services are available. False registers raw cua globally.
   */
  agentPreset: string | false
  /**
   * While this provider runs and a skill registry is mounted, register the `computer-use` skill. Off by default. No
   * settings form shows the field; a Cordis configuration file sets it, and a change reloads the provider.
   */
  offerSkill: boolean
  /** Dedicated persistent program limits, independent of the profile's PTC runtime. */
  standaloneRunCode: CuaStandaloneRunCodeConfig
  /**
   * Fixed request-image target for screenshots. Omission resolves the target from the Agent's model
   * route and refuses capture when that route declares no image input.
   */
  screenshotTarget?: CuaScreenshotTargetConfig | undefined
  /** Legacy grants imported once into profile-scoped storage; later edits are ignored. */
  allowedApps: Array<Omit<CuaApplicationGrant, 'id'> & {
    /** Unbranded digest at the profile configuration boundary; admitted by the Config schema. */
    id: string
  }>
  /** Absolute executable inside the signed macOS helper .app; omission prepares the package-owned application. */
  helperPath?: string
  /** Maximum time in milliseconds for native component preparation. */
  buildTimeoutMs: number
  /** Deadline for one native operation, including capture and AX traversal. */
  timeoutMs: number
  /** Maximum time to connect to or start the shared native helper. */
  connectTimeoutMs: number
  /** Screenshot deadline including time queued behind other native operations. */
  screenshotTimeoutMs: number
  /** Deadline for each individual Accessibility system call. */
  axTimeoutMs: number
  /** Maximum bytes retained for one helper response frame. */
  maxResponseBytes: number
  /** Maximum matches when a search query is provided. */
  maxAppMatches: number
  /** Provider-specific clipboard byte limit for paste. */
  maxClipboardBytes: number
  /** Provider-specific paste wait budget in milliseconds. */
  pasteReadTimeoutMs: number
  /** Maximum UTF-8 bytes admitted for one helper request frame. */
  maxRequestBytes: number
  /** Duration in milliseconds of one same-window drag. */
  dragDurationMs: number
  /** Maximum explicitly requested mouse-button hold in milliseconds; zero allows immediate release only. */
  maxClickHoldMs: number
  /** Number of movement segments dispatched during a drag. */
  dragSteps: number
  /** Delay in milliseconds after each Unicode key-down or key-up event. */
  textEventIntervalMs: number
  /** Native connection cleanup, socket-write and launcher termination budget in milliseconds. */
  graceMs: number
  /** Default node limit when an accessibility read omits maxElements. */
  maxElements: number
  /** Default depth limit when an accessibility read omits maxDepth. */
  maxDepth: number
}

/** Validate shared configuration for native providers. */
export const CuaConfig = Schema.object(CuaConfigFields) satisfies Schema<Record<string, unknown>, CuaConfig>


// 工具也可能由不绑定 Agent 的调用方执行，但 CUA 的授权、连接和清理都以 Agent 为单位。
// 这种执行直接拒绝，避免出现没有归属、在回合结束后也无人负责的连接。
function executionAgent(execution: Readonly<ToolExecution>): Agent {
  if (!execution.agent) throw new ToolContextUnavailableError('dsh-cua requires an agent-owned execution')
  return execution.agent
}

/**
 * Describe one request issue for the model. A union that no accepted form matches lists each form's own
 * issues, so the model learns which field to add or remove, such as a missing `params.y`.
 * @param issue - one issue from parsing the request.
 * @param base - path of the value the issue belongs to.
 * @returns a single-line violation naming the field and the reason.
 */
function requestViolation(issue: z.core.$ZodIssue, base: readonly PropertyKey[] = []): string {
  // 请求按 method 分成多种参数形态，Zod 只会报告“都不匹配”。这里把每种形态的字段错误
  // 各自展开，模型才能看出是缺了 params.x，还是多传了只属于另一类操作的字段。
  const path = [...base, ...issue.path]
  const field = path.length > 0 ? path.map(String).join('.') : 'arguments'
  if (issue.code !== 'invalid_union' || issue.errors.length === 0) return `${field}: ${issue.message}`
  const forms = issue.errors.map(form => `(${form.map(nested => requestViolation(nested, path)).join('; ')})`)
  return `${field}: matches none of the accepted forms: ${forms.join(' or ')}`
}

/** Parse the tool request; refinements the parameter schema cannot express fail as argument errors. */
function parseRequest<T>(schema: z.ZodType<T>, args: unknown): T {
  // 解析失败属于模型传参错误，抛 ToolArgsError 而不是普通异常：
  // 工具注册表会把它作为参数问题反馈给模型，不会当成宿主或原生程序故障。
  const parsed = schema.safeParse(args)
  if (!parsed.success) throw new ToolArgsError(parsed.error.issues.map(issue => requestViolation(issue)))
  return parsed.data
}

/** Native cancellation after the caller cancelled keeps its diagnostic; the tool registry records it as `ABORTED`. */
/** The key or text that a keyboard operation is about to send, as the operation named it. */
function keyboardInput(method: CuaOperation['method'], params: CuaOperation['params']): CuaOperationInput | undefined {
  // 供 cua/operation-prepare 的事件监听者预览“即将发送什么输入”。这里只从已经通过校验的参数中
  // 取出键盘内容，不重新解释平台快捷键，也不把原生请求里的附加参数传给监听者。
  if ((method === 'typeText' || method === 'paste') && 'text' in params) return { type: 'text', text: params.text }
  if (method === 'pressKey' && 'key' in params) {
    return { type: 'key', key: params.key, modifiers: ('modifiers' in params ? params.modifiers : undefined) ?? [] }
  }
  if (method === 'sendKeyEvent' && 'key' in params && 'direction' in params) {
    return { type: 'key', key: params.key, modifiers: [], direction: params.direction }
  }
  return undefined
}

function callerCancelled(error: NativeError): Error {
  // helper 确认取消后返回的是协议错误；对上层调用方而言这是一次正常的 Abort。
  // 保留原错误作 cause 以便诊断，同时改成 AbortError，让工具层记录为取消而非失败。
  const cancelled = new Error(error.message, { cause: error })
  cancelled.name = 'AbortError'
  return cancelled
}

interface CuaExecution extends ToolExecution {
  agent: Agent
  nativeClient: NativeClient
  coordinates: CuaCoordinates
}

const nativeDiscoveryRows = z.array(z.record(z.string(), z.json()))
/** The reply of `activate` or `show`, with the window that the provider brought to the foreground or restored. */
const ReportedWindow = z.object({ windowId: z.string().min(1).nullish() }).catchall(z.json())
/** Operations that accept the system-input option and so report an input route. */
const routedInputMethods: ReadonlySet<string> = new Set(['mouseMove', 'toggleMouse', 'click', 'drag', 'pressKey', 'sendKeyEvent'])

type ScreenshotValue = z.infer<typeof ScreenshotResult> & { attachment: { [K in keyof ImageAttachmentRef]: ImageAttachmentRef[K] } }

/** Native values stay available to programs; only metadata and the stored image enter model content. */
function renderResult(args: unknown, value: JsonValue): ContentBlock[] {
  // 普通操作的结果原样序列化成文本。截图不同：base64 字节不能塞进模型文本，
  // 所以只把窗口、尺寸等元数据留作文本，像素数据通过附件引用变成真正的图片块。
  if ((args as CuaOperation).method !== 'screenshot') return [{ type: 'text', text: JSON.stringify(value) }]
  const { data: _data, mimeType: _mimeType, attachment, ...metadata } = value as ScreenshotValue
  return [{ type: 'text', text: JSON.stringify(metadata) }, { type: 'image', attachment }]
}

/** Resolve the attachment store and the request-image target before requesting a screenshot. */
async function screenshotStore(ctx: Context, execution: Readonly<CuaExecution>, configured: CuaScreenshotTargetConfig | undefined) {
  // 先确定图片交给谁，再去调用原生截图。附件存储必须存在；目标可以是配置写死的，
  // 也可以按当前模型的请求头解析。走模型路由时还要确认模型声明了图片输入，
  // 否则应在此失败，而不是截完图后才发现无法把图片放进下一次请求。
  const attachments = ctx.get('attachments')
  if (!attachments) throw new ToolContextUnavailableError('CUA screenshots require an attachment store')
  if (configured !== undefined) {
    return { attachments, target: (image: ImageAttachmentRef): ImageRequestTarget => fixedScreenshotTarget(configured, image) }
  }
  const agent = execution.agent
  const routed = agent.session.requestHeader()?.config
  const provider = routed?.provider ?? agent.options.provider
  const model = routed?.model ?? agent.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new ToolContextUnavailableError('CUA screenshot model route could not be resolved')
  }
  const info = await llm.resolveModelInfo(provider, model, execution.signal)
  execution.signal.throwIfAborted()
  if (!info.inputModalities?.includes('image')) {
    throw new NativeError('MODEL_DOES_NOT_SUPPORT_IMAGES', `CUA screenshots require model "${model}" to declare image input`)
  }
  return { attachments, target: (image: ImageAttachmentRef) => llm.imageRequestTarget(provider, model, image) }
}

/** Window read on a session's authorized native connection. */
export interface CuaWindowRead {
  agent: Agent
  client: NativeClient
  access: Pick<ReturnType<typeof installCuaAccess>, 'readCached'>
  appHandle: CuaAppHandle
  windowId: string
}

// 平台提供方交给共享层的全部东西都集中在这个接口里，共享层因此不需要判断当前是哪个操作系统。
// 启动能力（方法、键盘范围、坐标空间）在安装时固定，运行时的系统权限和锁屏状态才由 helper 回复；
// 两者分开，模型看到的清单不会因为一次查询失败而改变。
/** Prepared platform executable, transport, platform-specific instructions and startup capabilities. */
export interface CuaBackend {
  helperPath: string
  createChannel: NativeChannelFactory
  /**
   * Stop the provider's shared transport after every Agent and permission connection has closed.
   * @returns Transport shutdown completion.
   */
  disposeNative?(): Promise<void>
  /**
   * Select platform operation instructions for the exposed tool form.
   * @param kind Raw cua calls or standalone cua_run_code programs.
   * @param systemInput Whether explicit system input is available in this profile.
   * @returns Instructions before shared capability guidance and configured limits are added.
   */
  getGuidance(kind: 'raw' | 'standalone', systemInput: boolean): string
  capabilities: CuaStartupCapabilities
  /** Preserve discovery PIDs when getApp accepts a decimal PID as an exact process selector. */
  acceptsPidSelector?: boolean
  /** Opt in to connection-scoped getHeldInputs and releaseHeldInputs; omission preserves the provider's existing protocol. */
  heldInputState?: boolean
  /** Registers a window read. The returned receipt handler sees the native reply only after Host decoding succeeds. */
  windowRead?: (read: CuaWindowRead) => (reply: JsonValue) => void
  /**
   * Build native permission parameters for the selected action and Client language.
   * @param method Native permission action.
   * @param permission System privilege selected by the user.
   * @param locale Current Client language.
   * @returns Parameters accepted by the provider's native implementation.
   */
  permissionParameters: (method: 'requestPermission' | 'openPermissionSettings', permission: CuaSystemPermission, locale: string) => Record<string, JsonValue>
}

/**
 * Install authorized CUA calls and Agent-owned native connections, and the `computer-use` skill while `offerSkill` is on.
 * @param ctx - Provider context with computer-use, subprocess, tools, prompt, and Agent services.
 * @param config - Validated resource limits, live application grants, and the skill switch.
 * @param backend - Platform-owned executable, connection factory, and instructions.
 * @returns The native connection configuration, for provider-owned connections beyond the Agent's.
 */
export function installCua(ctx: Context, config: CuaConfig, backend: CuaBackend): NativeClientConfig {
  // 这是平台提供方调用的装配入口，不是 ui-cua 配置项。提供方负责准备 helper 和通信方式，
  // 这里负责把它们接入共享的权限、Agent 连接、工具和清理流程。
  const { helperPath } = backend
  const preference = ctx.get('cuaInputPreference')
  // 系统输入被禁止的取值顺序：提供方显式配置优先，其次是用户在设置页留下的偏好，
  // 两者都没有时默认禁止。默认选保守值，避免升级后突然允许助手接管键鼠。
  const blocked = () => config.blockSystemInput ?? preference?.blocked.get() ?? true
  // 这份配置会传给每一个 NativeClient（权限查询连接和每个 Agent 的操作连接），
  // 所以超时、帧大小和重试无关的清理预算都在这里统一决定。
  const native: NativeClientConfig = {
    helperPath, cwd: process.cwd(), timeoutMs: config.timeoutMs, axTimeoutMs: config.axTimeoutMs,
    connectTimeoutMs: config.connectTimeoutMs, screenshotTimeoutMs: config.screenshotTimeoutMs,
    maxRequestBytes: config.maxRequestBytes, maxResponseBytes: config.maxResponseBytes, graceMs: config.graceMs,
    textEventIntervalMs: config.textEventIntervalMs, maxClickHoldMs: config.maxClickHoldMs,
  }
  // 应用授权和连接选择由 access 统一保管，权限页查询与 Agent 执行看到的必须是同一份决定。
  // 只有声明支持显式系统输入的提供方才接收 blocked 开关；其他平台不能凭空多出一个拒绝选项。
  const access = installCuaAccess(ctx, {
    systemInputBlocked: backend.capabilities.systemInput ? blocked : undefined,
    systemInputEntry: config.blockSystemInput === undefined ? preference?.entry ?? ctx.fiber.entry
      : preference ? undefined : ctx.fiber.entry,
    native, createChannel: backend.createChannel,
    permissionParameters: backend.permissionParameters,
    store: new CuaPermissionStore(ctx, config.allowedApps.map(grant => ({ ...grant, id: grant.id as CuaApplicationId })), config.timeoutMs),
  })
  // 提供方整体是一个 Cordis 效果：插件卸载时，注册、工具和连接都要按相反顺序收回。
  ctx.effect(function* () {
    yield ctx.computerUse.register(brandString<ComputerUseProviderName>('dsh-cua'))
    // 先关 access：它持有的权限连接也依赖原生传输，必须赶在底层传输关闭前释放。
    // 即使 access 关闭失败，也仍要调用 disposeNative，否则 helper 进程可能留在后台。
    yield async () => {
      try { await access.dispose() } finally {
        try { await backend.disposeNative?.() }
        catch (error) { ctx.logger.error(new AggregateError([error], 'dsh-cua helper cleanup failed')) }
      }
    }
    // 系统输入开关会改变暴露的请求 schema、工具指引和授权行为，不能原地改一个布尔值。
    // 有可变的偏好且提供方支持系统输入时，把运行时挂成独立子插件：偏好变化就更新它，
    // 由 Cordis 卸载旧运行时、再按新值装配，工具注册随之替换。显式配置或平台不支持时只装一次。
    if (preference && config.blockSystemInput === undefined && backend.capabilities.systemInput) {
      const runtime = ctx.plugin((scope: Context, inputBlocked: boolean) => {
        installCuaRuntime(scope, config, backend, native, access, !inputBlocked)
      }, blocked())
      yield runtime.dispose
      yield preference.onChange(() => { void runtime.update(blocked(), true) })
    } else {
      yield installCuaRuntime(ctx, config, backend, native, access, backend.capabilities.systemInput === true && !blocked())
    }
  }, 'dsh-cua.provider')
  // skill 只依赖技能注册表，不依赖系统输入设置；放在运行时外面注册，
  // 开关变化重建运行时时不必连带卸载再加载 skill。没有 skills 服务的组合则直接跳过。
  // Providers also run without a skill registry; outside the runtime above, the skill survives system-input changes.
  if (config.offerSkill) ctx.inject(['skills'], registerComputerUseSkill)
  return native
}

function installCuaRuntime(ctx: Context, config: CuaConfig, backend: CuaBackend, native: NativeClientConfig,
  access: ReturnType<typeof installCuaAccess>, systemInput: boolean): () => void | Promise<void> {
  // 运行时每次装配都对应一个确定的 systemInput 值。它的选择同时影响：请求 schema 是否包含
  // useSystemInput、工具指引是否说明系统输入、是否创建会话级确认控制，以及原生参数怎样发出。
  // 两项可选能力按提供方声明创建：跟踪按住的键鼠，和逐会话批准显式系统输入。
  const heldInputs = backend.heldInputState ? new CuaHeldInputs(ctx) : undefined
  const systemInputControl = systemInput ? new SystemInputControl(ctx, config.requireSystemInputApproval) : undefined
  const requestSchema = systemInput ? SystemInputRequest : Request
  // 工具说明由三层拼成：平台提供方的方法说明、共享层对按住输入/系统输入的补充、
  // 以及配置里的读取和点击上限。一次算好后给工具注册使用，执行期间不会随配置变化。
  const formatGuidance = (text: string): string => {
    const inputGuidance = heldInputs ? withHeldInputGuidance(text) : text
    const instructions = systemInput ? withSystemInputGuidance(inputGuidance) : inputGuidance
    return `${instructions}\n\nAccessibility tree defaults: maxElements=${config.maxElements}, maxDepth=${config.maxDepth}.\n\nMaximum click holdMs: ${config.maxClickHoldMs} ms.`
  }
  const guidance = formatGuidance(backend.getGuidance('raw', systemInput))
  const programGuidance = formatGuidance(backend.getGuidance('standalone', systemInput))
  // 连接按 Agent 分开：每个 Agent 有独立的输入序列和取消范围，但共用同一个原生 helper 传输。
  // clients 还保存坐标换算状态，截图后的模型坐标要依赖它换回原生坐标。
  const clients = new Map<Agent, Pick<CuaExecution, 'nativeClient' | 'coordinates'>>()
  // lifetime 表示运行时是否还在接收操作；pending 让卸载时能等到所有已开始的操作结束。
  const lifetime = new AbortController()
  const pending = new Map<Promise<unknown>, Agent>()
  // 每个 Agent 的关闭过程只执行一次，close 和 effect 的 release 可以重复调用。
  // closedOwners 用弱引用记下已关闭的 Agent，旧操作再进来时即使地图已清理也要拒绝。
  const ownerCleanups = new Map<Agent, {
    close: () => Promise<void>
    release: () => Promise<void>
    signal: AbortSignal
  }>()
  const closedOwners = new WeakSet<Agent>()
  function retire(agent: Agent, client: NativeClient): void {
    // 清理可能来自更早的请求才结束的回调；只有它仍是当前连接时才删除，
    // 否则会把同一 Agent 后来新建的连接和授权状态一起抹掉。
    if (clients.get(agent)?.nativeClient !== client) return
    clients.delete(agent)
    access.forget(agent)
  }
  function ownerFor(agent: Agent) {
    // 已关闭或已从注册表移除的 Agent 不能再开新操作。比较对象本身而不只是 id，
    // 因为同 id 可能已经换成新创建的 Agent 实例。
    if (closedOwners.has(agent) || ctx.agents.get(agent.id) !== agent) throw new ToolContextUnavailableError('dsh-cua agent has been disposed')
    const existing = ownerCleanups.get(agent)
    if (existing) return existing
    const controller = new AbortController()
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => {
      // 关闭分三步：先标记并中止，让新操作和仍在等待的调用立刻失败；
      // 再释放该 Agent 的原生连接；最后等它已提交的操作全部落定，才删掉连接和授权选择。
      // 顺序反过来，清理期间到达的操作就可能继续使用已被拿走的授权或正在关闭的连接。
      closedOwners.add(agent)
      controller.abort()
      return closing ??= Promise.resolve().then(async () => {
        try {
          await clients.get(agent)?.nativeClient.dispose()
        } finally {
          await Promise.allSettled([...pending].filter(([, owner]) => owner === agent).map(([task]) => task))
          clients.delete(agent)
          access.forget(agent)
          ownerCleanups.delete(agent)
        }
      })
    }
    // 把 close 挂在 Agent 自己的上下文上：Agent 被销毁时 Cordis 会调用它。
    // release 同时被保存下来，供插件整体卸载时统一释放并等待。
    const release = agent.ctx.effect(() => close, 'dsh-cua.agent')
    const owner = { close, release, signal: controller.signal }
    ownerCleanups.set(agent, owner)
    return owner
  }
  // 这是整个运行时的外层效果。cua 工具在生成器末尾才注册，所以任何一条早于它的清理路径
  // 只需要处理连接和按住输入；卸载时则按注册逆序先撤工具，再执行下面的清理函数。
  return ctx.effect(function* () {
    if (heldInputs) yield* heldInputs.install()
    yield async () => {
      // 先让运行时拒绝新操作，再等已开始的操作自己结束。每个操作的取消信号包含 lifetime，
      // 因此这里不需要逐个去取消；等待它们退出是为了避免下面关闭连接时仍有人在使用。
      lifetime.abort()
      await Promise.allSettled(pending.keys())
      // 再逐个关闭 Agent 自己的连接并注销它们挂的 effect。close 和 release 分开等待：
      // close 会释放连接并等操作结束，release 负责撤销 Agent 上下文里的清理登记。
      // 所有失败汇总后只记日志，因为卸载过程本身不能因为这一处失败而跳过其余 Agent 的清理。
      const owners = [...ownerCleanups.values()]
      const results = await Promise.allSettled(owners.map(owner => owner.close()))
      const releases = await Promise.allSettled(owners.map(owner => owner.release()))
      const errors: unknown[] = []
      for (const result of [...results, ...releases]) if (result.status === 'rejected') errors.push(result.reason)
      if (errors.length > 0) ctx.logger.error(new AggregateError(errors, 'dsh-cua helper cleanup failed'))
    }
    /** Announce one operation and submit it to the native client; listener failures are only logged. */
    const submit = async (execution: Readonly<CuaExecution>, method: CuaOperation['method'], params: CuaOperation['params'],
      nativeParams: Record<string, JsonValue>, signal: AbortSignal, useSystemInput?: boolean): Promise<JsonValue> => {
      signal.throwIfAborted()
      const client = execution.nativeClient
      const sessionId = execution.agent.id
      // 带 appHandle 的操作此刻已经过授权，access 保存了放行时对应的应用记录。
      // 事件里报告这个应用而不是原始参数，监听者才能把“操作了哪个应用”与权限决定对上；
      // 不带句柄的发现类操作没有目标应用，因此 target 省略。
      const application = 'appHandle' in params ? access.selectedApplication(client, params.appHandle as CuaAppHandle) : undefined
      const windowId = 'windowId' in params ? params.windowId : undefined
      const finished = Promise.withResolvers<Awaited<CuaOperationSubmitEvent['finished']>>()
      let reported: Awaited<CuaOperationSubmitEvent['finished']> = {}
      const submitted: CuaOperationSubmitEvent = { sessionId, method, finished: finished.promise,
        ...application && { target: { appId: application.id, appName: application.name, ...windowId !== undefined && { windowId } } },
        ...useSystemInput !== undefined && { useSystemInput } }
      // submitted 在请求真正发给 helper 前发出，finished 则无论成功、失败还是取消都在 finally 中兑现。
      // 监听者只用于观察和展示（如操作动画），它抛错不能阻止用户本来的操作，所以只记警告。
      try { ctx.emit('cua/operation-submit', submitted) }
      catch (error) { ctx.logger.warn('cua/operation-submit listener failed: %s', error) }
      // prepare 和 submit 不同：它在 helper 做完所有原生预检查、即将执行前才触发，
      // 并且只有存在监听者时才向 helper 注册观察函数。没有监听者时请求帧与没有这项功能时完全相同，
      // 避免为一个可选展示功能改变协议或增加延迟。
      // The helper sends a prepare frame only to a request that passes an observer, so a Host without a listener of
      // cua/operation-prepare submits the request exactly as it would without the event.
      const observePrepare: NativePrepareObserver = async ({ pointer }) => {
        const input = pointer ? { type: 'pointer' as const, ...pointer } : keyboardInput(method, params)
        try {
          await ctx.parallel('cua/operation-prepare', { sessionId, method, ...windowId !== undefined && { windowId }, ...input && { input } })
        } catch (error) { ctx.logger.warn('cua/operation-prepare listener failed: %s', error) }
      }
      const observed = ctx.events.dispatch('parallel', ['cua/operation-prepare']).length ? observePrepare : undefined
      try {
        const result = await client.request(method, nativeParams, signal, execution.callId, observed)
        // activate/show 可能把某个窗口带到前台，但窗口 id 只对事件监听者有意义，不改变模型看到的普通结果。
        // 即使解析失败也照常返回原结果，展示层的附加信息不应让一次成功的前台切换变成错误。
        if (method !== 'activate' && method !== 'show') return result
        const reply = ReportedWindow.safeParse(result)
        if (!reply.success) return result
        const { windowId, ...action } = reply.data
        if (windowId) reported = { windowId }
        // The window of an activation is for the listeners of the event; the model reads the action result alone.
        return method === 'activate' ? action : result
      } finally { finished.resolve(reported) }
    }
    const callNative = async (request: CuaOperation, execution: Readonly<CuaExecution>, useSystemInput?: boolean,
      followsPress = false) => {
      // 把已经校验过的模型请求变成一次原生调用，并补上模型不该看见的实现细节：
      // 配置里的资源上限、坐标换算、必须串行化的系统剪贴板、授权确认、结果后处理等。
      // 这里不决定能否操作某个应用；带 appHandle 的请求在进入本函数前已由 access.run 完成授权。
      const { method, params: parsedParams } = request
      const params = execution.coordinates.parameters(request)
      const agent = execution.agent
      const signal = execution.signal
      signal.throwIfAborted()
      const client = execution.nativeClient
      // useSystemInput 只对少数接受该选项的方法有意义；其余方法即使传了 false 也要删掉，
      // 否则旧版 helper 会把未知字段当成参数错误。mouseMove 历史上允许显式 false，因此单独保留。
      // Earlier helpers accept an explicit false only for mouseMove.
      if (method !== 'mouseMove' && !useSystemInput) delete params.useSystemInput
      else if (useSystemInput !== undefined) params.useSystemInput = useSystemInput
      // 按下键或鼠标前先登记“谁按住了什么”。如果回合在松开前结束，运行时据此把仍按住的状态
      // 报告给下一次模型请求，并在清理时释放，避免按键卡在系统里。
      if (heldInputs && (method === 'sendKeyEvent' || method === 'toggleMouse') && params.direction === 'down') {
        const owner = await heldInputs.ready(agent)
        owner.track(client, ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null)
      }
      // 共享配置中的上限按操作类型补进原生参数：模型无需知道这些值，也不能通过传参绕过限制。
      // 分开处理是因为 findApps、paste、getState、drag 各自需要不同的一组上限或节奏参数。
      const nativeParams = method === 'findApps'
        ? { ...params, maxAppMatches: config.maxAppMatches }
        : method === 'paste'
          ? { ...params, maxClipboardBytes: config.maxClipboardBytes, pasteReadTimeoutMs: config.pasteReadTimeoutMs,
            maxElements: config.maxElements, maxDepth: config.maxDepth }
          : method === 'getState'
            ? { maxElements: config.maxElements, maxDepth: config.maxDepth, ...params }
            : method === 'drag' ? { ...params, durationMs: config.dragDurationMs, steps: config.dragSteps }
              : params
      // 只有真正发送输入的方法才向事件报告输入路径；松键跟随的是当初按下时的路径，
      // 调用方此时可能传了不同选项，但 native 实际沿用的是按下那次，所以 followsPress 时不报告。
      // Only the provider knows the route of a held mouse button's press, which its release follows.
      const inputRoute = routedInputMethods.has(method) && !followsPress ? useSystemInput === true : undefined
      const requestNative = () => submit(execution, method, parsedParams, nativeParams, signal, inputRoute)
      // 读取窗口状态或截图后，通知关注该窗口读取的监听者。这个回调必须等 Host 解码和校验成功后再调，
      // 监听者拿到的才是可信的原生回复，而不是模型可以伪造的参数或失败的响应。
      const confirmRead = (request.method === 'getState' || request.method === 'screenshot') && request.params.windowId
        ? backend.windowRead?.({ agent, client, access, appHandle: request.params.appHandle as CuaAppHandle,
          windowId: request.params.windowId })
        : undefined
      // 截图是多步骤事务：原生返回的只是编码字节，必须依次确认窗口、入附件存储、按模型需要缩放、
      // 记录坐标换算，最后才把图片引用交给模型。任何一步失败都要明确告诉模型“没有截图可用”，
      // 否则模型可能继续用旧坐标操作已经变化的窗口。
      if (method === 'screenshot') {
        const { attachments, target } = await screenshotStore(ctx, execution, config.screenshotTarget)
        const reply = await requestNative()
        const screenshot = NativeScreenshotResult.parse(reply)
        if (screenshot.windowId !== parsedParams.windowId) throw new NativeError('NATIVE_PROTOCOL', 'Native screenshot belongs to another window')
        signal.throwIfAborted()
        // 图片处理失败时先看是不是用户取消：取消优先于处理错误，不能把一次主动中止包装成截图失败。
        // 其余错误补上窗口尺寸、已接收字节数和“未交付截图”的结论，便于定位是解码、准入还是缩放出的问题。
        const stage = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
          try { return await operation() } catch (error) {
            signal.throwIfAborted()
            const code = attachments.isAttachmentError(error) ? error.code : 'SCREENSHOT_IMAGE_FAILED'
            const summary = error instanceof Error ? error.message.slice(0, 300) : 'Image processing failed'
            const cause = error instanceof Error && error.cause instanceof Error ? ` Cause: ${error.cause.message.slice(0, 300)}` : ''
            throw new NativeError(code, `Screenshot ${name} failed for window ${screenshot.windowId} `
              + `(${screenshot.pixelWidth}x${screenshot.pixelHeight}, ${screenshot.data.length} encoded bytes): `
              + `${summary}${cause} No screenshot was delivered; capture fresh state before using image coordinates.`, { cause: error })
          }
        }
        const refs = await stage('image admission', () => admitEncodedImages(attachments, [{ data: screenshot.data, mediaType: screenshot.mimeType }]))
        signal.throwIfAborted()
        let attachment = refs[0] as ImageAttachmentRef
        const original = attachment.originalDimensions ?? attachment
        if (original.width !== screenshot.pixelWidth || original.height !== screenshot.pixelHeight) {
          throw new NativeError('NATIVE_PROTOCOL', 'Native screenshot dimensions disagree with its decoded image')
        }
        // 按目标模型的限制准备图片，可能产生缩放后的版本。若尺寸变了，就把缩放图重新存入附件，
        // 后续坐标换算和返回给模型的 attachment 都以这张模型实际看到的图为准，而不是原生原图。
        const image = await stage('model image preparation', () => attachments.readImageRequest(attachment, target(attachment), signal))
        signal.throwIfAborted()
        if (image.width !== attachment.width || image.height !== attachment.height) {
          attachment = await stage('image storage', () => attachments.saveImage({ data: image.data, mediaType: image.mediaType }))
          signal.throwIfAborted()
        }
        execution.coordinates.screenshot(parsedParams.appHandle as CuaAppHandle, screenshot.windowId, screenshot.bounds, image)
        confirmRead?.(reply)
        return { ...screenshot, mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64'),
          pixelWidth: image.width, pixelHeight: image.height, coordinateSpace: 'screenshot-pixels', attachment }
      }
      // paste 会临时改写系统剪贴板，而剪贴板由整台机器共享，不同 DSH 进程也可能同时操作。
      // 因此用临时目录下的文件锁把粘贴串行化；锁只覆盖一次原生调用，等待也计入请求超时。
      const result = method === 'paste'
        ? await withFileLock(join(tmpdir(), 'dsh-cua-system-clipboard'), requestNative, { waitMs: config.timeoutMs, signal })
        : await requestNative()
      // getApp 不只是在查找应用：它同时完成“选中应用”并建立授权决定。
      // 应用未运行时会尝试启动，但启动后的句柄必须与原来一致，否则说明选的已经不是同一个进程对象。
      if (method === 'getApp') {
        const prepared = AppResult.parse(result)
        // Protocol 1 helpers can return an explicit session-only restriction.
        const { authorization: { persistable: legacyPersistable, ...identity }, applicationIcon } = z.object({
          authorization: ApplicationAuthorizationResult.extend({ persistable: z.boolean().optional() }),
          applicationIcon: ApplicationIcon.optional(),
        }).parse(result)
        await access.select(agent, client, prepared.appHandle, identity, signal, applicationIcon, legacyPersistable)
        signal.throwIfAborted()
        const selected = prepared.running
          ? prepared
          : AppResult.parse(await access.run(client, prepared.appHandle, signal,
            signal => submit(execution, 'launchApp', { appHandle: prepared.appHandle }, { appHandle: prepared.appHandle }, signal)))
        if (selected.appHandle !== prepared.appHandle) throw new NativeError('NATIVE_PROTOCOL', 'Launched application has another handle')
        return selected
      }
      signal.throwIfAborted()
      // 不把 PID 暴露给模型的平台直接剥掉该字段：模型只能按应用身份选择，
      // 避免拿进程号绕过按应用授权或选中同名但不同身份的进程。声明支持 PID 的提供方保留它。
      if ((method === 'listApps' || method === 'findApps') && !backend.acceptsPidSelector) {
        return nativeDiscoveryRows.parse(result).map(({ pid: _pid, ...record }) => record)
      }
      // 能力清单取两部分的并集：helper 报告的当前运行条件（权限、锁屏等），
      // 以及安装时由提供方固定下来的静态能力。静态部分覆盖同名运行期字段，防止权限查询失败时能力凭空缩水。
      if (method === 'getCapabilities') {
        const runtime = z.record(z.string(), z.json()).parse(result)
        const capabilities = backend.capabilities
        return {
          ...runtime,
          platform: capabilities.platform, systemInput,
          methods: [...capabilities.methods],
          appLevelAccessibility: capabilities.appLevelAccessibility,
          keyboard: [...capabilities.keyboard],
          browser: capabilities.browser,
          coordinateSpace: capabilities.coordinateSpace,
        }
      }
      // 窗口读取结果里带有原生坐标和标识，先经过观察层统一整理并更新坐标记录，
      // 再通知确认回调和模型；模型看到的是规范化后的窗口信息和可用的坐标空间。
      if (request.method === 'getState' || request.method === 'listWindows') {
        const observation = observeNativeWindows(request, result, execution.coordinates)
        confirmRead?.(result)
        return observation
      }
      return result
    }
    const tool: ToolDefinition = {
      name: 'cua',
      description: 'Inspect desktop access, select an application and window, read accessibility state, capture screenshots or dispatch input. Use appHandle from getApp; verify actions by reading fresh state.',
      parameters: { ...z.record(z.string(), z.json()).parse(z.toJSONSchema(requestSchema)), type: 'object' },
      output: { schema: {}, render: renderResult },
      async execute(args, execution) {
        // 模型参数先按当前运行时选择的 schema 解析；支持系统输入时 schema 更宽，
        // 不支持时 useSystemInput 在进入这里之前就会被判为未知字段。
        const request = parseRequest(requestSchema, args)
        const agent = executionAgent(execution)
        execution.signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        // ownerFor 会为这个 Agent 建立关闭边界；之后任何取消来源都会合并进同一个 signal。
        // 调用方取消、插件卸载、Agent 销毁和按住输入控制各有自己的中止信号，任一触发都应停止本次调用，
        // 但清理仍由各自的所有者负责，不在请求里直接关连接。
        const owner = ownerFor(agent)
        const inputOwner = await heldInputs?.ready(agent)
        const signal = AbortSignal.any([
          execution.signal, lifetime.signal, owner.signal, ...inputOwner ? [inputOwner.controller.signal] : [],
        ])
        signal.throwIfAborted()
        // 具体工作放进一个 Promise 并登记到 pending，插件卸载或 Agent 关闭时可以等待它收尾。
        const operation = (async () => {
          // 连接可能已因之前的清理失败而失效，先回收再按需新建。
          // 如果这次请求还带着旧连接的 appHandle，就不能悄悄换新连接：句柄只对原先的连接有效，
          // 需要清掉旧连接让请求明确以 APP_ACCESS_REQUIRED 失败，提示模型重新 getApp。
          const previous = clients.get(agent)?.nativeClient
          if (previous?.disposed) {
            try { await previous.dispose() } catch (error) {
              retire(agent, previous)
              throw error
            }
            if (!('appHandle' in request.params)) retire(agent, previous)
          }
          signal.throwIfAborted()
          // 连接按需创建：只有发现类操作（getApp、listApps 等）可以在没有连接时开始。
          // 带 appHandle 的读取和操作必须在 getApp 选中的应用上有既有连接，因为授权和坐标状态都绑定在那条连接上。
          let connection = clients.get(agent)
          if ('appHandle' in request.params && !connection) {
            throw new NativeError('APP_ACCESS_REQUIRED', 'Select the application with getApp before reading or controlling it')
          }
          if (!connection) {
            connection = {
              nativeClient: new NativeClient(ctx, native, backend.createChannel, (message) => { ctx.logger.debug(message) }),
              coordinates: new CuaCoordinates(),
            }
            clients.set(agent, connection)
          }
          const { nativeClient, coordinates } = connection
          // 松开鼠标键不重新选择输入路径，它必须跟随当初按下时的方式，否则可能按下走系统输入、松开走窗口消息，
          // 目标应用会把两者当成不同来源。系统输入控制也可能要求先准备坐标（例如先换算或确认参数），
          // 这一步必须在 access.run 的授权锁内进行，不能等授权放行后再临时改参数。
          const followsPress = !!heldInputs && request.method === 'toggleMouse' && request.params.direction === 'up'
          const route = followsPress
            ? undefined : systemInputControl?.resolve(agent, 'useSystemInput' in request.params && request.params.useSystemInput === true)
          if (route?.prepare) coordinates.parameters(request)
          const dispatch = async (signal: AbortSignal) => {
            const scoped = { ...execution, agent, signal, nativeClient, coordinates }
            const result = await callNative(request, scoped, route?.useSystemInput, followsPress)
            signal.throwIfAborted()
            return result
          }
          // 带应用句柄的请求把“检查授权并执行”交给 access.run：它按应用串行化需要确认的操作，
          // 在真正发出原生请求前确认用户许可，并在需要时触发系统输入授权流程。
          // 不带句柄的发现类请求没有受保护的应用，直接发送即可。
          const result = 'appHandle' in request.params
            ? access.run(nativeClient, request.params.appHandle as CuaAppHandle, signal, dispatch, route?.prepare)
            : dispatch(signal)
          // 某些清理失败会让连接进入不可再用状态（cleanupSettled）。若本次结束正好触发它，
          // 立刻把这条连接从 Agent 名下移除，下一次操作会重新建连，而不是继续使用一条已知失效的连接。
          return result.finally(() => {
            if (nativeClient.cleanupSettled) retire(agent, nativeClient)
          })
        })()
        pending.set(operation, agent)
        try {
          return await operation
        } catch (error) {
          // 只有调用方确实取消了，原生返回的 NATIVE_CANCELLED 才转换成 AbortError。
          // 如果调用方没有取消而 helper 报取消，那是原生侧异常，应按原错误上报，不能伪装成正常中止。
          if (execution.signal.aborted && error instanceof NativeError && error.code === 'NATIVE_CANCELLED') throw callerCancelled(error)
          throw error
        } finally {
          pending.delete(operation)
        }
      },
    }
    // 最后才把工具注册进 Agent。注册表可能因 preset、Agent 创建或程序服务可用性而多次增删，
    // 但底层 nativeClient、授权和清理都已就绪。释放回调让程序运行时在释放环境时也释放按住输入。
    yield installCuaTools(ctx, config, tool, guidance, programGuidance, agent => heldInputs?.release(agent) ?? Promise.resolve())
  }, 'dsh-cua.runtime')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Available while the profile enables native Computer Use. */
    cuaEnabled: true
    /** Applied ui-cua preference for the active native provider. */
    cuaInputPreference: {
      blocked: Volatile<boolean>
      entry: Context['fiber']['entry']
      onChange: (listener: () => void) => () => void
    }
    /** ui-cua preference that stops window previews, and the plugins that display them. */
    cuaPreviewPreference: {
      blocked: Volatile<boolean>
      /** Observe a change of the preference. Returns the disposer removing the listener. */
      onChange: (listener: () => void) => () => void
      /** Declare a loaded plugin that displays previews. Returns the disposer withdrawing the declaration. */
      register: () => () => void
      /** Whether a loaded plugin displays previews. */
      available: () => boolean
    }
    /** ui-cua preference that switches operation animations to static reduced motion, and the plugins that display them. */
    cuaAnimationPreference: {
      blocked: Volatile<boolean>
      /** Observe a change of the preference. Returns the disposer removing the listener. */
      onChange: (listener: () => void) => () => void
      /** Declare a loaded plugin that displays operation animations. Returns the disposer withdrawing the declaration. */
      register: () => () => void
      /** Whether a loaded plugin displays operation animations. */
      available: () => boolean
    }
    /** Companion launch of the loaded platform provider; absent where its helper holds no grant worth sharing. */
    cuaCompanionLauncher: CuaCompanionLauncher
  }
}

// 下面是 `ui-cua` 这个配置项自己的设置，和上面的 CuaConfig（平台运行时限制）不是同一层。
// 这些字段都标为 volatile，所以设置页修改它们时不必重启整个进程，Loader 可以只更新对应字段并通知使用者。
/** Settings owned by the ui-cua profile entry. */
export interface Config {
  /** Load the native provider and window previews for this profile. */
  enabled: Volatile<boolean>
  /** Hide and reject explicit requests for the system mouse or keyboard. */
  blockSystemInput: Volatile<boolean>
  /** Stop the window previews that other plugins display for CUA operations. */
  blockPreview: Volatile<boolean>
  /** Switch the border and pointer animations that other plugins display for CUA operations to static reduced motion. */
  blockAnimations: Volatile<boolean>
}
/** Expose the switches through the standard profile configuration form. */
export const Config = Schema.object({
  enabled: Schema.boolean().default(false).volatile(),
  blockSystemInput: Schema.boolean().default(true).volatile(),
  blockPreview: Schema.boolean().default(false).volatile(),
  blockAnimations: Schema.boolean().default(false).volatile(),
})

/**
 * Publish the profile's preferences: the input policy reloads dependent native tool registrations when the form
 * changes it, while the preview and animation preferences reach plugins that display those effects.
 * @param ctx The ui-cua entry context.
 * @param config Validated profile settings.
 */
export function apply(ctx: Context, config: Config): void {
  // `ui-cua` 本身不启动 helper，也不注册工具。它只把四个开关变成其他插件可观察的偏好：
  // 平台提供方通过 cuaEnabled 决定是否加载，输入、预览和动画插件分别读取各自的设置。
  // loader/volatile-update 会列出本次变化的字段，按字段过滤后，改一个开关不会唤醒其他开关的使用者。
  // One preference's consumers do not reload for a change of another.
  const onChange = (field: keyof Config) => (listener: () => void): () => void =>
    ctx.on('loader/volatile-update', (paths) => { if (paths.some(path => path[0] === field)) listener() })
  // reflect 提供的是“可有可无的服务”：平台提供方用 inject: [cuaEnabled] 声明依赖。
  // 这里根据配置返回 true 或让服务不可用，Cordis 据此加载或卸载整个 CUA 运行时；
  // enabled 变化后主动 notify，让依赖它的插件按新状态重新装配，而不是留下半个运行中的功能。
  ctx.reflect.provide('cuaEnabled', true, () => config.enabled.get())
  onChange('enabled')(() => { ctx.reflect.notify(['cuaEnabled']) })
  // 预览和动画插件可能存在，也可能当前组合根本没装。消费方注册一个令牌表示“我在显示这种效果”，
  // 设置页据此知道该开关会不会产生影响；令牌集合为空表示没有消费者，和开关被关掉是两回事。
  const registerable = (field: 'blockPreview' | 'blockAnimations', label: string) => {
    const consumers = new Set<symbol>()
    return {
      blocked: config[field],
      onChange: onChange(field),
      register: () => {
        const token = Symbol(label)
        consumers.add(token)
        return () => { consumers.delete(token) }
      },
      available: () => consumers.size > 0,
    }
  }
  // 输入偏好连同配置项所在的 fiber 条目一起暴露：平台运行时需要知道是哪个 profile 条目拥有这个设置，
  // 才能在重载时判断是否仍由同一个配置来源控制。预览和动画只提供当前值、变化通知和消费者登记。
  ctx.provide('cuaInputPreference', {
    blocked: config.blockSystemInput, entry: ctx.fiber.entry, onChange: onChange('blockSystemInput'),
  })
  ctx.provide('cuaPreviewPreference', registerable('blockPreview', 'cua-preview'))
  ctx.provide('cuaAnimationPreference', registerable('blockAnimations', 'cua-animation'))
}
