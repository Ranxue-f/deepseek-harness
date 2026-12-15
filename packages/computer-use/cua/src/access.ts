/** 供浏览器操作提供方应用授权决定和原生权限工作的控制接口。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import { resolvePersistentExecution } from '@deepseek-ai/dsh-ptc-runtime-node/configuration'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { ApplicationAccess, type AccessOptions } from './application-access.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import { ApplicationIcon } from './protocol.ts'
import { NativeClient, type NativeClientConfig, type NativeChannelFactory } from './native-client.ts'
import {
  EMPTY_SESSION_APPS,
  EMPTY_TRACKED_APPS,
  projectSessionApps,
  pruneSessionAppOperations,
  recordAppAccess,
  sameSessionApps,
  type TrackedSessionApp,
} from './session-apps.ts'
import type {} from './types.ts'
import type {
  CuaApplicationId, CuaApplicationState, CuaSessionApp, CuaSystemPermission, CuaSystemPermissionState,
} from './access-types.ts'
export { ApplicationAuthorizationResult } from './application-access.ts'
export type * from './access-types.ts'

const EMPTY_HOLDERS: ReadonlyMap<SessionId, Pick<ReadonlySet<CuaApplicationId>, 'has'>> = new Map()

interface AppViewer {
  dirty: boolean
  wake?: (() => void) | undefined
}

interface ControlOptions extends AccessOptions {
  systemInputEntry?: Context['fiber']['entry']
  systemInputBlocked?: (() => boolean) | undefined
  native: NativeClientConfig
  createChannel: NativeChannelFactory
  permissionParameters: (method: 'requestPermission' | 'openPermissionSettings', permission: CuaSystemPermission, locale: string) => Record<string, JsonValue>
}
type Control = (method: string, params: Record<string, JsonValue>) => Promise<JsonValue>
const permissionProcess = z.object({ path: z.string().optional(), name: z.string().optional() })
const macPermissionProcess = permissionProcess.extend({ pid: z.number().int().positive() })
const systemPermissions = z.discriminatedUnion('platform', [z.object({
  platform: z.literal('darwin'), accessibility: z.boolean(), screenRecording: z.boolean(),
  helper: macPermissionProcess, parent: macPermissionProcess,
  launchApplication: z.object({ name: z.string().min(1), path: z.string().min(1), icon: ApplicationIcon.optional() }).optional(),
}), z.object({
  platform: z.literal('windows'), sessionLocked: z.boolean().nullable(), captureAvailable: z.boolean(),
  elevated: z.boolean(), helper: permissionProcess,
})])

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 原生权限控制，以及执行器持有的应用授权。 */
    cuaAccess: CuaAccess
  }
}

/** 供浏览器操作提供方自有原生权限与应用授权决定的控制接口。 */
export class CuaAccess extends TypertRemoteService {
  private readonly lifetime = new AbortController()
  private readonly trackedApps = new Map<SessionId, readonly TrackedSessionApp[]>()
  private readonly publishedApps = new Map<SessionId, readonly CuaSessionApp[]>()
  private readonly appViewers = new Map<SessionId, Set<AppViewer>>()
  private appStatusTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param ctx 提供方上下文。
   * @param policy 应用授权决定的持有者。
   * @param control 串行执行的原生权限分派。
   * @param permissionParameters 提供方为所选动作和 Client 语言准备的原生参数。
   * @param systemInputBlocked 提供方支持显式系统输入时的当前 profile 设置。
   * @param systemInputEntry 拥有当前生效输入策略的配置条目。
   */
  constructor(ctx: Context, private readonly policy: ApplicationAccess,
    private readonly control: Control, private readonly permissionParameters: ControlOptions['permissionParameters'],
    private readonly systemInputBlocked?: () => boolean,
    private readonly systemInputEntry?: Context['fiber']['entry']) {
    super(ctx, 'cuaAccess')
    ctx.on('cua/operation-submit', ({ sessionId, method, target }) => {
      // 指定窗口的操作和 launchApp 会确认应用仍然获准使用，并计入应用活动。
      if (target === undefined || (target.windowId === undefined && method !== 'launchApp')) return
      const agent = ctx.agents.get(sessionId)
      if (agent === undefined) return
      const now = Date.now()
      const appsByAgent = policy.activeApplications()
      const iconTarget = appsByAgent.get(agent)?.get(target.appId)
      for (const ownerId of this.panelSessions(agent)) {
        const current = this.trackedApps.get(ownerId) ?? EMPTY_TRACKED_APPS
        this.trackedApps.set(ownerId, recordAppAccess(current, target, sessionId, now, iconTarget))
      }
      this.reconcileAllApps(appsByAgent, now)
    })
    ctx.on('session/event', (_session, event) => {
      if ((event.type === 'turn/start' || event.type === 'turn/end') && this.trackedApps.size > 0) {
        this.reconcileAllApps()
      }
    })
    ctx.effect(() => policy.onHandlesChanged(() => {
      if (this.trackedApps.size > 0) this.reconcileAllApps()
    }), 'cua-access.handles')
    ctx.on('agent/disposed', ({ agent }) => {
      const hadOwn = this.trackedApps.delete(agent.id)
      this.publishedApps.delete(agent.id)
      if (hadOwn) this.notifyAppViewers(agent.id)
      const appsByAgent = policy.activeApplications()
      if (hadOwn || appsByAgent.has(agent)) this.reconcileAllApps(appsByAgent)
    })
    ctx.effect(() => () => {
      this.lifetime.abort()
      clearTimeout(this.appStatusTimer)
      this.appStatusTimer = undefined
      this.trackedApps.clear()
      this.publishedApps.clear()
    }, 'cua-access.apps')
  }

  private panelSessions(agent: Agent): readonly SessionId[] {
    const rootId = this.policy.consentSession(agent)
    return rootId === agent.id ? [agent.id] : [agent.id, rootId]
  }

  private isOperatorRunning(sessionId: SessionId): boolean {
    const agents = this.ctx.get('agents')
    if (agents === undefined) return false
    const agent = agents.get(sessionId)
    return agent !== undefined && agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null
  }

  private reconcileAllApps(appsByAgent = this.policy.activeApplications(), now = Date.now()): void {
    clearTimeout(this.appStatusTimer)
    this.appStatusTimer = undefined
    if (this.trackedApps.size === 0) return
    const panels = new Map<SessionId, Map<SessionId, Pick<ReadonlySet<CuaApplicationId>, 'has'>>>()
    for (const [agent, apps] of appsByAgent) {
      for (const panelId of this.panelSessions(agent)) {
        if (!this.trackedApps.has(panelId)) continue
        let holders = panels.get(panelId)
        if (holders === undefined) {
          holders = new Map()
          panels.set(panelId, holders)
        }
        holders.set(agent.id, apps)
      }
    }
    const isRunning = (sessionId: SessionId): boolean => this.isOperatorRunning(sessionId)
    let earliest: number | undefined
    for (const [sessionId, current] of this.trackedApps) {
      const holders = panels.get(sessionId) ?? EMPTY_HOLDERS
      const tracked = pruneSessionAppOperations(current, (operatorId, appId) =>
        holders.get(operatorId)?.has(appId) === true)
      if (tracked !== current) this.trackedApps.set(sessionId, tracked)
      const { apps, nextExpiryAt } = projectSessionApps(tracked, holders, isRunning, now)
      if (nextExpiryAt !== undefined && (earliest === undefined || nextExpiryAt < earliest)) earliest = nextExpiryAt
      const previous = this.publishedApps.get(sessionId) ?? EMPTY_SESSION_APPS
      if (sameSessionApps(previous, apps)) continue
      this.publishedApps.set(sessionId, apps)
      this.notifyAppViewers(sessionId)
    }
    if (earliest !== undefined && !this.lifetime.signal.aborted) {
      this.appStatusTimer = setTimeout(() => { this.reconcileAllApps() }, Math.max(0, earliest - now))
    }
  }

  private notifyAppViewers(sessionId: SessionId): void {
    const group = this.appViewers.get(sessionId)
    if (group === undefined) return
    for (const viewer of group) {
      viewer.dirty = true
      viewer.wake?.()
    }
  }

  /** Read the provider policy independently of native permissions.
   * @returns The applied setting and whether the active profile can edit it. Null means unsupported.
   */
  @Remote
  systemInputConfiguration(): { blocked: boolean | null; writable: boolean } {
    const entry = this.systemInputEntry
    return { blocked: this.systemInputBlocked?.() ?? null,
      writable: this.systemInputBlocked !== undefined && entry !== undefined && this.ctx.get('configEditor')?.entries().includes(entry) === true }
  }

  /** Save the input policy and reload the provider with its corresponding tool schema.
   * @param blocked Whether to prohibit explicit system input.
   * @returns Completion after profile persistence and provider reconciliation.
   */
  @Remote
  async setSystemInputBlocked(blocked: boolean): Promise<void> {
    const editor = this.ctx.get('configEditor')
    const entry = this.systemInputEntry
    if (this.systemInputBlocked === undefined || !editor || !entry) throw new Error('System input has no editable provider entry')
    await editor.edit(entry, current => ({ ...current, blockSystemInput: blocked }))
  }

  /** Read whether a loaded plugin displays window previews.
   * @returns False hides the preference.
   */
  @Remote
  previewAvailable(): boolean { return this.ctx.get('cuaPreviewPreference')?.available() ?? false }

  /** Read whether a loaded plugin displays operation animations.
   * @returns False hides the preference.
   */
  @Remote
  animationsAvailable(): boolean { return this.ctx.get('cuaAnimationPreference')?.available() ?? false }

  /** Read PTC execution state separately from native permission checks.
   * @returns Whether the shared runtime retains memory and has an editable profile entry.
   */
  @Remote
  ptcConfiguration(): { persistent: boolean; writable: boolean } {
    const runtime = this.ctx.get('ptcRuntime')
    return {
      persistent: runtime?.retainsState === true,
      writable: this.ctx.get('configEditor')?.entries().some(entry => entry.options.id === 'ptc-runtime') ?? false,
    }
  }

  /** Persist in-memory PTC execution through the existing profile editor and Loader lifecycle.
   * @returns Completion after the shared runtime reload; already-persistent runtimes are left intact.
   */
  @Remote
  async enablePersistentPtc(): Promise<void> {
    if (this.ptcConfiguration().persistent) return
    const editor = this.ctx.get('configEditor')
    const entry = editor?.entries().find(entry => entry.options.id === 'ptc-runtime')
    if (editor === undefined || entry === undefined) throw new Error('PTC runtime has no editable profile entry')
    await editor.edit(entry, current => ({ ...current, ...resolvePersistentExecution(this.ctx.get('ptcRuntime')?.programFormat) }))
  }

  /**
   * 读取当前已保存的决定，不等待原生发现、系统检查或图标。
   * @returns 当前授权、拒绝以及持久存储是否可用。
   */
  @Remote
  applications(): Promise<CuaApplicationState> { return this.policy.status() }

  /**
   * 独立于应用授权和图标检查系统权限。
   * @returns 带平台标识的权限观察结果和原生进程元数据。
   */
  @Remote
  async systemStatus(): Promise<CuaSystemPermissionState> {
    return systemPermissions.parse(await this.control('permissionStatus', {}))
  }

  /**
   * 单独加载展示用图标，不与应用授权决定绑定。
   * @returns 可选的 PNG 图标，以保存的图标目标或可执行文件路径为键；两者都没有的应用会被跳过。
   */
  @Remote
  async applicationIcons(): Promise<Record<string, string>> {
    const state = await this.policy.status()
    const paths = [...new Set([...state.allowedApps, ...state.blockedApps]
      .flatMap(app => app.iconPath !== undefined ? [app.iconPath] : app.executablePath === undefined ? [] : [app.executablePath]))]
    return paths.length === 0 ? {} : z.record(z.string(), ApplicationIcon).parse(await this.control('applicationIcons', { paths }))
  }

  /**
   * 通过原生提供方请求选定的系统权限。
   * @param permission 要请求的 macOS 权限。
   * @param locale 当前 Client 语言，供提供方自己的权限界面使用。
   * @returns 当前权限观察结果；发起请求不代表用户已经同意。
   */
  @Remote
  async requestPermission(permission: CuaSystemPermission, locale: string): Promise<CuaSystemPermissionState> {
    return systemPermissions.parse(await this.control('requestPermission',
      this.permissionParameters('requestPermission', permission, locale)))
  }

  /**
   * 打开用户选择的 macOS 隐私设置面板。
   * @param permission 对应的系统权限。
   * @param locale 当前 Client 语言，供提供方给出恢复步骤。
   * @returns macOS 接受打开请求后完成。
   */
  @Remote
  async openSettings(permission: CuaSystemPermission, locale: string): Promise<void> {
    z.object({ opened: z.literal(true) }).parse(await this.control('openPermissionSettings',
      this.permissionParameters('openPermissionSettings', permission, locale)))
  }

  /**
   * 移除已保存的“始终允许”，让之后的会话重新询问，同时不打断活动会话。
   * @param id 权限页显示的应用身份。
   * @returns 保存的决定移除后完成。
   */
  @Remote
  revoke(id: CuaApplicationId): Promise<void> { return this.policy.revoke(id) }

  /**
   * 加载会话面板中某个应用的图标；没有实时记录时使用该 Session 保存的决定。
   * @param sessionId - 要读取应用图标的 Session。
   * @param id - 要加载图标的应用。
   * @returns 原生 PNG 的 data URL；应用没有图标目标或目标没有图标时返回 null。
   */
  @Remote
  async sessionAppIcon(sessionId: SessionId, id: CuaApplicationId): Promise<string | null> {
    const app = this.trackedApps.get(sessionId)?.find(entry => entry.appId === id)
    const target = app === undefined ? await this.policy.sessionIconTarget(sessionId, id) : app.iconTarget
    if (target === undefined) return null
    const icons = z.record(z.string(), ApplicationIcon).parse(await this.control('applicationIcons', { paths: [target] }))
    return icons[target] ?? null
  }

  /**
   * 流式返回活动 Session 通过 Computer Use 窗口操作或 `launchApp` 操作过的应用。
   * 先立即给出现有列表；之后符合条件的操作、回合开始/结束、句柄变化或 Agent 销毁都会触发替换。
   * 记录只保存在内存中，不跨 Agent 销毁或 Host 重启保留。
   * @param sessionId - 要观察其实时应用的 Session。
   * @param signal - 流的生命周期。
   * @returns 每次变化后的完整实时应用列表。
   */
  @Remote({ mode: 'stream' })
  async *sessionApps(sessionId: SessionId, signal: AbortSignal): AsyncIterable<readonly CuaSessionApp[]> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    if (lifetime.aborted) return
    const viewer: AppViewer = { dirty: true }
    const wake = (): void => { viewer.wake?.() }
    let group = this.appViewers.get(sessionId)
    if (group === undefined) { group = new Set(); this.appViewers.set(sessionId, group) }
    group.add(viewer)
    lifetime.addEventListener('abort', wake, { once: true })
    try {
      while (!lifetime.aborted) {
        if (viewer.dirty) {
          viewer.dirty = false
          yield this.publishedApps.get(sessionId) ?? EMPTY_SESSION_APPS
        } else {
          await new Promise<void>((resolve) => { viewer.wake = resolve })
          viewer.wake = undefined
        }
      }
    } finally {
      lifetime.removeEventListener('abort', wake)
      group.delete(viewer)
      if (group.size === 0) this.appViewers.delete(sessionId)
    }
  }

  /**
   * 移除已保存的“始终拒绝”和旧版会话拒绝，让之后的再次选择重新询问，同时不打断活动会话。
   * @param id 权限页上被拒绝的应用。
   * @returns 清除保存的拒绝后完成；不会授予权限，也不会重放任何操作。
   */
  @Remote
  async retryApproval(id: CuaApplicationId): Promise<void> { await this.policy.retryApproval(id) }
}

/**
 * 安装面向用户的控制接口，同时把执行器能力保留在提供方内部。
 * @param ctx 持有授权决定和操作生命周期的提供方上下文。
 * @param options 原生传输与 profile 持久化配置。
 * @returns 授权选择、带保护的执行、所选应用查询和任务清理能力。
 */
export function installCuaAccess(ctx: Context, options: ControlOptions): Pick<ApplicationAccess, 'select' | 'run' | 'readCached' | 'selectedApplication' | 'forget' | 'dispose'> {
  const policy = new ApplicationAccess(ctx, options)
  const lifetime = new AbortController()
  let client: NativeClient | undefined
  let tail: Promise<unknown> = Promise.resolve()
  const control: Control = (method, params) => {
    lifetime.signal.throwIfAborted()
    const perform = async () => {
      lifetime.signal.throwIfAborted()
      if (client?.disposed) {
        const previous = client
        try { await previous.dispose() } finally { client = undefined }
      }
      lifetime.signal.throwIfAborted()
      if (!client || client.disposed) client = new NativeClient(ctx, options.native, options.createChannel)
      const current = client
      return current.request(method, params, lifetime.signal).finally(() => {
        if (current.cleanupSettled) client = undefined
      })
    }
    const operation = tail.then(perform, perform)
    tail = operation
    return operation
  }
  const dispose = ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([policy.dispose(), tail])
    await client?.dispose()
  }, 'cua-access.dispose')
  new CuaAccess(ctx, policy, control, options.permissionParameters, options.systemInputBlocked, options.systemInputEntry)
  return { select: policy.select.bind(policy), run: policy.run.bind(policy), readCached: policy.readCached.bind(policy),
    selectedApplication: policy.selectedApplication.bind(policy), forget: policy.forget.bind(policy), dispose }
}
