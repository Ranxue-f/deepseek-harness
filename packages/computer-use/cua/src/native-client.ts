/** 每个 Agent 通过独立连接与共享原生 helper 交换 JSONL 请求。 */
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import type { Readable, Writable } from 'node:stream'

const Reply = z.union([
  z.object({ id: z.string(), result: z.json() }).strict(),
  z.object({ id: z.string(), error: z.object({ code: z.string().min(1), message: z.string() }).strict() }).strict(),
])

const screenshotPrefix = '[cua-screenshot] '
const ScreenshotDiagnostic = z.object({
  requestId: z.string(), stage: z.string(), elapsedMs: z.number().nonnegative(), errorCode: z.string().optional(),
})
const Prepare = z.object({
  type: z.literal('prepare'), requestId: z.string(), wait: z.boolean(),
  pointer: z.object({
    x: z.number(), y: z.number(),
    gesture: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('move') }).strict(),
      z.object({ kind: z.literal('click'), count: z.number().int().positive(), holdMs: z.number().nonnegative() }).strict(),
      z.object({ kind: z.literal('drag'), toX: z.number(), toY: z.number(), durationMs: z.number().nonnegative() }).strict(),
    ]),
  }).strict().optional(),
}).strict()
const WireReply = z.union([Reply, ScreenshotDiagnostic.extend({ type: z.literal('diagnostic') }), Prepare])

/**
 * helper 在即将执行前补充给请求的信息：`pointer` 是请求所指窗口内的位置和对应手势。
 * 请求没有指定窗口、不在某个位置操作，或在窗口外操作时，该字段不存在。
 */
export type NativePrepare = Pick<z.infer<typeof Prepare>, 'pointer'>
/**
 * 接收 helper 在请求通过检查、即将执行时发出的 `prepare` 帧。会等待的 helper 在返回的 Promise 完成后执行，
 * 或等到自己的等待上限：Promise 完成时请求仍有效，客户端就通知 helper 发送。观察者需自行报告失败。
 */
export type NativePrepareObserver = (prepare: NativePrepare) => Promise<void>

/**
 * 原生拒绝、传输失败或 Host 侧 CUA 拒绝，带稳定的机器可读错误码。
 * helper 使用自己的错误码（如 `APP_ACCESS_DENIED`、`STALE_SNAPSHOT`），因此消费方要能容忍未知错误码；
 * Host 还会补充 `NATIVE_*` 传输错误、应用访问错误，以及模型不支持图片输入时的 `MODEL_DOES_NOT_SUPPORT_IMAGES`。
 */
export class NativeError extends HarnessError {
  /**
   * @param code - 原生错误码或 Host 自己的错误码。
   * @param message - 可据以处理的诊断信息，不带错误码前缀。
   * @param options - 可选的原始失败。
   */
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, code, options)
    this.name = 'NativeError'
  }
}

function connectionFailure(code: string, message: string, cause: unknown): NativeError {
  return cause instanceof NativeError ? cause : new NativeError(code, message, { cause })
}

/** 保留原始失败，并同时带上不同的清理失败。 */
function combineFailures(original: unknown, cleanup: unknown): unknown {
  if (original === cleanup) return original
  if (original instanceof AggregateError && original.errors.includes(cleanup)) return original
  if (cleanup instanceof AggregateError && cleanup.errors.includes(original)) return cleanup
  return new AggregateError([original, cleanup], `Native operation and cleanup failed.\nOperation: ${String(original)}\nCleanup: ${String(cleanup)}`, { cause: original })
}

/** 已确定的 helper 可执行文件，以及带上限的进程和回复配置。 */
export interface NativeClientConfig {
  helperPath: string
  cwd: string
  timeoutMs: number
  connectTimeoutMs: number
  screenshotTimeoutMs: number
  axTimeoutMs: number
  maxRequestBytes: number
  maxResponseBytes: number
  graceMs: number
  textEventIntervalMs: number
  maxClickHoldMs: number
}

/** 单个 Agent 到原生操作的有序连接，以及清理确认。 */
export interface NativeChannel {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly done: Promise<void>
  /** 停止写入并释放该连接的原生状态。 */
  close(): void
  /** @returns 连接及其拥有的启动进程都关闭后完成。 */
  waitForClose(): Promise<void>
}
/**
 * 按配置的资源上限打开平台连接。
 * @param owner - 用于启动和清理的受管子进程提供方。
 * @param config - 可执行文件、操作限制和截止时间。
 * @returns 归 Agent 所有的原生字节流及其清理确认。
 */
export type NativeChannelFactory = (
  owner: { subprocess: Pick<SubprocessRuntime, 'spawn'> }, config: NativeClientConfig,
) => NativeChannel

/** 一个 Agent 拥有这条连接及其原生句柄；其他 Agent 使用各自独立的连接。 */
export class NativeClient {
  private readonly handle: NativeChannel
  private readonly config: NativeClientConfig
  private readonly chunks: Buffer[] = []
  private bufferedBytes = 0
  private failure: NativeError | undefined
  private disposal: Promise<void> | undefined
  private finishedDisposal = false
  private transportClosed: Promise<void> | undefined
  private readonly cleanups = new Set<(canRequest: boolean) => Promise<void>>()
  private readonly failureListeners = new Set<() => void>()
  private diagnostics: string[] = []
  private diagnosticBytes = 0
  private discardedDiagnostics = false
  private active: {
    kind: 'request' | 'cleanup'
    id: string
    outcome: Promise<JsonValue>
    resolve: (value: JsonValue) => void
    reject: (error: NativeError) => void
    cancel?: () => void
    observePrepare?: NativePrepareObserver
  } | undefined

  /**
   * @param owner - 受管的子进程提供方。
   * @param config - 可执行文件、传输限制和截止时间。
   * @param createChannel - 平台负责的连接与进程生命周期。
   * @param reportDiagnostic - 可选的 Host 诊断输出；不会收到截取到的内容。
   */
  constructor(owner: { subprocess: Pick<SubprocessRuntime, 'spawn'> }, config: NativeClientConfig, createChannel: NativeChannelFactory,
    private readonly reportDiagnostic?: (message: string) => void) {
    this.config = config
    this.handle = createChannel(owner, config)
    this.handle.stdout.on('data', (chunk: Buffer) => { this.receive(chunk) })
    this.handle.stdout.on('error', (error: Error) => { this.fail(connectionFailure('NATIVE_IO', `Native connection failed: ${error.message}`, error)) })
    this.handle.stdout.on('end', () => { this.fail(new NativeError('NATIVE_EOF', 'Native connection ended; acquire fresh application handles')) })
    this.handle.stdout.on('close', () => { this.fail(new NativeError('NATIVE_EOF', 'Native connection closed; acquire fresh application handles')) })
    this.handle.stdin.on('error', (error: Error) => { this.fail(connectionFailure('NATIVE_IO', 'Writing native requests failed', error)) })
    void this.handle.done.then(
      () => { this.fail(new NativeError('NATIVE_EXITED', 'Native connection closed; acquire fresh application handles')) },
      (error: unknown) => { this.fail(connectionFailure('NATIVE_EXITED', 'Native connection failed', error)) },
    )
  }

  /**
   * 等当前原生清理确认完成后发送一次操作。原生拒绝保留连接；传输失败会让句柄失效。
   * @param method - helper 操作名。
   * @param params - JSON 操作参数。
   * @param signal - 取消会停止本次请求；原生清理确认后连接仍可继续使用。
   * @param callId - 已记录的工具调用 ID（请求属于某次工具执行时提供）。
   * @param observePrepare - 可选的 `prepare` 帧观察者；只有提供观察者时 helper 才发送该帧。
   * @returns 校验后的 helper 结果；需要时已先完成失败清理。
   */
  async request(method: string, params: Record<string, JsonValue>, signal: AbortSignal,
    callId?: ToolExecution['callId'], observePrepare?: NativePrepareObserver): Promise<JsonValue> {
    while (!signal.aborted && this.active?.kind === 'cleanup') await this.active.outcome
    if (signal.aborted) throw new NativeError('NATIVE_CANCELLED', 'Operation was cancelled before dispatch')
    if (this.disposed) {
      await this.dispose()
      throw new NativeError('NATIVE_CLOSED', 'Helper is closed; acquire fresh application handles', { cause: this.failure })
    }
    return this.send('request', method, params, signal, callId, observePrepare)
  }

  private async send(
    kind: 'request' | 'cleanup', method: string, params: Record<string, JsonValue>,
    signal: AbortSignal, callId?: ToolExecution['callId'], observePrepare?: NativePrepareObserver,
  ): Promise<JsonValue> {
    this.throwIfFailed()
    if (this.active) throw new NativeError('NATIVE_BUSY', 'Await native operations sequentially')
    const id = callId ?? randomUUID()
    const capture = method === 'screenshot'
    this.diagnostics = []
    this.diagnosticBytes = 0
    this.discardedDiagnostics = false
    const started = performance.now()
    let interruption: NativeError | undefined
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined
    const frame = `${JSON.stringify({ id, method, params, ...observePrepare ? { prepare: true } : {} })}\n`
    if (Buffer.byteLength(frame) > this.config.maxRequestBytes) {
      const error = new NativeError('NATIVE_REQUEST_LIMIT', 'Request exceeded the configured byte limit before dispatch')
      if (kind === 'cleanup') this.fail(error)
      throw error
    }
    const outcome = Promise.withResolvers<JsonValue>()
    const interrupt = (error: NativeError): void => {
      if (interruption || this.active?.id !== id) return
      if (kind === 'cleanup') { this.fail(error); return }
      interruption = error
      cancellationTimer = setTimeout(() => {
        this.fail(new NativeError('NATIVE_CLEANUP', 'Native operation did not acknowledge cancellation and may have taken effect. Acquire fresh application handles and inspect the desktop before repeating input', { cause: error }))
      }, this.config.graceMs)
      this.control({ type: 'cancel', id }, 'cancellation')
    }
    const abort = (): void => { interrupt(new NativeError('NATIVE_CANCELLED', 'Operation cancelled; inspect fresh state before retrying input')) }
    this.active = {
      kind, id, outcome: outcome.promise, resolve: outcome.resolve,
      reject: outcome.reject,
      ...kind === 'request' ? { cancel: abort } : {},
      ...observePrepare ? { observePrepare } : {},
    }
    signal.addEventListener('abort', abort, { once: true })
    const timeoutMs = capture ? Math.min(this.config.timeoutMs, this.config.screenshotTimeoutMs) : this.config.timeoutMs
    const timer = setTimeout(() => {
      interrupt(new NativeError('NATIVE_TIMEOUT', `Operation exceeded ${timeoutMs}ms`))
    }, timeoutMs)
    let diagnostics = ''
    try {
      try {
        try {
          this.handle.stdin.write(frame, (error) => {
            if (error) this.fail(connectionFailure('NATIVE_IO', 'Writing a helper request failed', error))
          })
          if (capture) this.diagnostic(screenshotPrefix + JSON.stringify({ requestId: id, stage: 'host.dispatch', elapsedMs: 0 }))
        } catch (error) {
          this.fail(connectionFailure('NATIVE_IO', 'Writing a helper request failed', error))
        }
        const result = await outcome.promise
        this.throwIfFailed()
        if (interruption) throw interruption
        if (capture) this.diagnostic(screenshotPrefix + JSON.stringify({
          requestId: id, stage: 'host.reply', elapsedMs: performance.now() - started,
        }))
        return result
      } finally {
        clearTimeout(timer)
        clearTimeout(cancellationTimer)
        signal.removeEventListener('abort', abort)
        if (capture) diagnostics = this.screenshotDiagnostics()
      }
    } catch (error) {
      // Native replies and transport callbacks reject with NativeError.
      const failure = (interruption && !this.failure ? interruption : error) as NativeError
      if (capture && diagnostics) failure.message += `\nScreenshot diagnostics:\n${diagnostics}`
      if (kind === 'cleanup') {
        this.fail(connectionFailure('NATIVE_CLEANUP', 'Native resource cleanup failed; acquire fresh application handles', failure))
        return await this.rejectAfterCleanup(failure, this.waitForTransportClose())
      }
      if (this.disposed) return await this.rejectAfterCleanup(failure, this.dispose())
      throw failure
    } finally {
      if (capture) {
        if (diagnostics) this.diagnostic(diagnostics)
        this.diagnostic(screenshotPrefix + JSON.stringify({
          requestId: id, stage: 'host.settled', elapsedMs: performance.now() - started,
        }))
      }
    }
  }

  /**
   * Dispatch cleanup after any active request acknowledges completion or cancellation.
   * Available during graceful disposal. A refusal or timeout invalidates the connection; cleanup
   * awaits its closure before rejecting. Distinct operation and close failures are aggregated.
   * @param method - Host-only helper cleanup operation.
   * @param params - Resources owned by the enclosing execution.
   * @returns The native cleanup acknowledgement, bounded by the connection's request deadline.
   */
  async requestCleanup(method: string, params: Record<string, JsonValue>): Promise<JsonValue> {
    try {
      while (this.active) await this.active.outcome.catch(() => undefined)
      return await this.send('cleanup', method, params, new AbortController().signal)
    } catch (error) {
      this.fail(connectionFailure('NATIVE_CLEANUP', 'Native resource cleanup failed; acquire fresh application handles', error))
      return this.rejectAfterCleanup(error, this.waitForTransportClose())
    }
  }

  /** Await owned cleanup while retaining the operation's original failure. */
  private async rejectAfterCleanup(original: unknown, cleanup: Promise<void>): Promise<never> {
    try { await cleanup }
    catch (error) { throw combineFailures(original, error) }
    throw original
  }

  /**
   * Register resource cleanup before graceful connection closure.
   * @param cleanup Stops resource admission and releases native state through requestCleanup.
   * canRequest is false after forced closure; then perform local cleanup only. A true value
   * does not guarantee that the transport survives the callback. Never call request or dispose here.
   * @returns Removal after the resource's normal cleanup settles; an admitted callback remains awaited.
   * @throws NativeError when the connection has failed or disposal has begun.
   */
  registerCleanup(cleanup: (canRequest: boolean) => Promise<void>): () => void {
    if (this.disposed) throw new NativeError('NATIVE_CLOSED', 'Cannot register cleanup on a closing helper', { cause: this.failure })
    this.cleanups.add(cleanup)
    return () => { this.cleanups.delete(cleanup) }
  }

  private screenshotDiagnostics(): string {
    const records = [...this.diagnostics]
    if (this.discardedDiagnostics) records.unshift('[Earlier screenshot diagnostic records were discarded from the bounded diagnostic buffer.]')
    return records.join('\n')
  }

  private retainDiagnostic(value: z.infer<typeof ScreenshotDiagnostic>): void {
    if (value.requestId !== this.active?.id) return
    const line = screenshotPrefix + JSON.stringify(ScreenshotDiagnostic.parse(value))
    this.diagnostics.push(line)
    this.diagnosticBytes += Buffer.byteLength(line)
    while (this.diagnosticBytes > 8192) {
      const discarded = this.diagnostics.shift()
      assert(discarded !== undefined, 'Diagnostic bytes must belong to retained records')
      this.diagnosticBytes -= Buffer.byteLength(discarded)
      this.discardedDiagnostics = true
    }
  }

  private diagnostic(message: string): void {
    try { this.reportDiagnostic?.(message) }
    catch (error) {
      // Diagnostic consumers must not replace the native result or prevent process cleanup.
      void error
    }
  }

  /** Whether this connection rejects new operations because it failed or is closing. */
  get disposed(): boolean { return this.failure !== undefined || this.disposal !== undefined }

  /** Whether disposal has settled, including registered resource cleanup and any close failure. */
  get cleanupSettled(): boolean { return this.finishedDisposal }

  /**
   * Observe this connection entering a failed or invalidated state.
   * @param listener - Called once when the connection fails or is invalidated.
   * @returns Disposer removing the listener.
   */
  onFailed(listener: () => void): () => void {
    this.failureListeners.add(listener)
    return () => { this.failureListeners.delete(listener) }
  }

  /** Invalidate this Agent's handles and close its connection; await dispose for native cleanup. */
  invalidate(): void { this.fail(new NativeError('NATIVE_DISPOSED', 'Helper disposed')) }

  /** Stop new operations, settle registered resources, and await connection closure even when cleanup fails. */
  dispose(): Promise<void> {
    return this.disposal ??= Promise.resolve().then(async () => {
      this.active?.cancel?.()
      const results = await Promise.allSettled([...this.cleanups].map(cleanup =>
        Promise.resolve().then(() => cleanup(this.failure === undefined))))
      this.cleanups.clear()
      const errors = new Set<unknown>()
      for (const result of results) if (result.status === 'rejected') errors.add(result.reason)
      try {
        this.invalidate()
        await this.waitForTransportClose()
      } catch (error) { errors.add(error) }
      if (errors.size > 0) throw [...errors].reduce(combineFailures)
    }).finally(() => { this.finishedDisposal = true })
  }

  /** Join transport closure without invoking resource callbacks or waiting on their disposal. */
  private waitForTransportClose(): Promise<void> {
    return this.transportClosed ??= Promise.resolve().then(() => this.handle.waitForClose()).finally(() => {
      this.handle.stdout.destroy()
      this.handle.stdin.destroy()
    })
  }

  /** Reject execution after an asynchronous transport callback invalidates the connection. */
  private throwIfFailed(): void {
    if (this.failure !== undefined) throw this.failure
  }

  private fail(error: NativeError): void {
    if (this.failure) return
    this.failure = error
    this.chunks.length = 0
    this.bufferedBytes = 0
    this.active?.reject(error)
    this.active = undefined
    this.handle.close()
    const listeners = [...this.failureListeners]
    this.failureListeners.clear()
    for (const listener of listeners) {
      try { listener() }
      catch (error) { this.diagnostic(`Native failure listener failed: ${String(error)}`) }
    }
  }

  private receive(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length && !this.failure) {
      const newline = chunk.indexOf(10, offset)
      const end = newline < 0 ? chunk.length : newline + 1
      const piece = chunk.subarray(offset, end)
      if (this.bufferedBytes + piece.length > this.config.maxResponseBytes) {
        this.fail(new NativeError('NATIVE_RESPONSE_LIMIT', 'Helper response exceeded the configured byte limit'))
        return
      }
      this.chunks.push(piece)
      this.bufferedBytes += piece.length
      if (newline >= 0) this.receiveFrame()
      offset = end
    }
  }

  /** Write a control frame for the active request; a failed write invalidates the connection. */
  private control(frame: { type: 'cancel' | 'dispatch'; id: string }, action: string): void {
    try {
      this.handle.stdin.write(`${JSON.stringify(frame)}\n`, (failure) => {
        if (failure) this.fail(connectionFailure('NATIVE_IO', `Sending native ${action} failed`, failure))
      })
    } catch (failure) {
      this.fail(connectionFailure('NATIVE_IO', `Sending native ${action} failed`, failure))
    }
  }

  /**
   * Hand a `prepare` frame to the observer of its request. When the helper waits, tell it to dispatch once the observer
   * settles, unless the request has settled by then.
   */
  private prepare(frame: z.infer<typeof Prepare>): void {
    const active = this.active
    if (!active?.observePrepare || frame.requestId !== active.id) {
      throw new NativeError('NATIVE_PROTOCOL', 'Helper prepare frame has no matching request')
    }
    const observed = active.observePrepare(frame.pointer ? { pointer: frame.pointer } : {})
    if (!frame.wait) return
    void observed.then(() => {
      if (this.active === active) this.control({ type: 'dispatch', id: active.id }, 'dispatch')
    })
  }

  private receiveFrame(): void {
    try {
      const frame = Buffer.concat(this.chunks, this.bufferedBytes)
      const line = new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(0, frame.length - 1))
      const reply = WireReply.parse(JSON.parse(line))
      this.chunks.length = 0
      this.bufferedBytes = 0
      if ('type' in reply) {
        if (reply.type === 'diagnostic') this.retainDiagnostic(reply)
        else this.prepare(reply)
        return
      }
      const active = this.active
      if (!active || reply.id !== active.id) throw new Error('Helper reply has no matching request')
      this.active = undefined
      if ('error' in reply) {
        const error = new NativeError(reply.error.code, reply.error.message)
        if (active.kind === 'cleanup' || reply.error.code === 'NATIVE_RESPONSE_LIMIT') this.fail(error)
        active.reject(error)
      } else active.resolve(reply.result)
    } catch (error) {
      this.fail(new NativeError('NATIVE_PROTOCOL', 'Helper returned an invalid response; acquire fresh application handles', { cause: error }))
    }
  }
}
