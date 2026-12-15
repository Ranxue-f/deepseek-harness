/** 基于现有域存储服务的 profile 级应用授权。 */
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type {} from '@deepseek-ai/dsh-app-boot'
import { z } from 'zod'
import type { CuaApplicationGrant, CuaApplicationId } from './application-types.ts'
import { ApplicationAttributes } from './application-identity.ts'

const identity = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/).transform(value => value as CuaApplicationId),
  name: z.string(), executablePath: z.string().min(1).optional(),
  iconPath: z.string().min(1).optional(),
})
const sessionDecision = z.object({
  identity, decision: z.enum(['allow', 'deny', 'ask']), revision: z.number().int().nonnegative(),
})
const application = z.object({
  attributes: ApplicationAttributes.optional(),
  revoked: z.number().int().nonnegative(), always: identity.optional(), alwaysDeny: identity.optional(),
  sessions: z.record(z.string(), sessionDecision),
})
const state = z.object({
  migrated: z.boolean(), applications: z.record(z.string().regex(/^[a-f0-9]{64}$/), application),
}).superRefine((value, context) => {
  for (const [id, app] of Object.entries(value.applications)) {
    if ((app.always !== undefined && app.always.id !== id)
      || (app.alwaysDeny !== undefined && app.alwaysDeny.id !== id)
      || Object.values(app.sessions).some(session => session.identity.id !== id)) {
      context.addIssue({ code: 'custom', message: 'Application identity does not match its stored key' })
    }
    if (app.always !== undefined && app.alwaysDeny !== undefined) {
      context.addIssue({ code: 'custom', message: 'Application cannot be both always allowed and always denied' })
    }
  }
})
/** 单个应用的授权记录与撤销代次。 */
export type ApplicationPermission = z.infer<typeof application>
/** 已校验的权威状态；已迁移的空存储不会重新导入旧版授权。 */
export type PermissionState = z.infer<typeof state>
/** 一次加锁的存储操作；写入只在落盘后完成。 */
export interface PermissionTransaction {
  state: PermissionState
  save: (next: PermissionState) => Promise<void>
}

/**
 * 每次授权决定和原生操作都在 profile 锁下打开最新域状态。
 * 没有 profile 时只能写进程内的会话决定；有 profile 时必须有域存储。
 */
export class CuaPermissionStore {
  private readonly directory: string | undefined
  private memory: PermissionState
  private readonly pending = new Set<Promise<unknown>>()
  private tail: Promise<void> = Promise.resolve()
  /**
   * @param ctx 提供方上下文，可能带有 profile 和域存储服务。
   * @param legacy 首次访问该 profile 存储时导入的旧版授权。
   * @param waitMs 现有操作的时间预算，也限制等待 profile 锁的时间。
   */
  constructor(private readonly ctx: Context, private readonly legacy: readonly CuaApplicationGrant[], private readonly waitMs: number) {
    this.directory = ctx.get('profileContext')?.dir
    this.memory = this.importLegacy()
  }
  /** 当前组合能否在重启后保留应用和会话授权。 */
  get persistent(): boolean { return this.directory !== undefined && this.ctx.get('storageDomain') !== undefined }

  /**
   * 让一次读取、写入或授权分派与该 profile 的其他使用者串行执行。
   * @param signal 等待期间的取消信号；已接纳的操作自行负责各自的取消。
   * @param operation 使用最新状态执行的工作。原生分派使用单独的应用租约。
   * @returns 域句柄关闭之后的操作结果。
   */
  withState<T>(signal: AbortSignal, operation: (transaction: PermissionTransaction) => T | Promise<T>): Promise<T> {
    const pending = this.operate(signal, operation)
    this.pending.add(pending)
    void pending.finally(() => { this.pending.delete(pending) }).catch(() => {})
    return pending
  }
  /**
   * 协调原生分派与永久拒绝的撤销，不阻塞其他应用。
   * @param id 已校验的原生应用身份。
   * @param signal 等待准入期间的取消信号。
   * @param operation 已授权的分派或永久拒绝提交，调用前已单独检查最新状态。
   * @returns 释放应用租约之后的结果。
   */
  withApplication<T>(id: CuaApplicationId, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const pending = (async () => {
      signal.throwIfAborted()
      if (this.directory === undefined) return operation()
      const directory = await realpath(this.directory)
      return withFileLock(join(directory, `cua-application-${id}`), operation, { signal, waitMs: this.waitMs })
    })()
    this.pending.add(pending)
    void pending.finally(() => { this.pending.delete(pending) }).catch(() => {})
    return pending
  }

  /** 撤销提供方之前，等待已接纳的操作全部结束。 */
  async drain(): Promise<void> { await Promise.allSettled(this.pending) }

  private async operate<T>(signal: AbortSignal, operation: (transaction: PermissionTransaction) => T | Promise<T>): Promise<T> {
    if (this.directory === undefined) {
      const run = async (): Promise<T> => {
        signal.throwIfAborted()
        return operation({ state: this.memory, save: (next) => { this.memory = next; return Promise.resolve() } })
      }
      const pending = this.tail.then(run)
      this.tail = pending.then(() => {}, () => {})
      return pending
    }
    const storage = this.ctx.get('storageDomain')
    if (storage === undefined) throw new Error('Profile application permissions require storageDomain')
    const directory = await realpath(this.directory)
    const name = `cua_permissions_${createHash('sha256').update(directory).digest('hex')}`
    const spec = defineDomain({ name, version: 1, tables: {}, global: {
      schema: state, initial: { migrated: false, applications: {} },
    } })
    return withFileLock(join(directory, 'cua-permissions'), async () => {
      const domain = await storage.open(spec)
      try {
        if (!domain.global.get().migrated) await domain.global.set(this.importLegacy())
        return await operation({ state: domain.global.get(), save: next => domain.global.set(next) })
      } finally { await domain.close() }
    }, { signal, waitMs: this.waitMs })
  }

  private importLegacy(): PermissionState {
    return { migrated: true, applications: Object.fromEntries(this.legacy.map(grant => [grant.id, {
      revoked: 0, always: grant, sessions: {},
    }])) }
  }
}
