/** 按 Agent 注册原始 CUA 工具和持久程序工具。 */
import { extname } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { longEdgeDimensions, type ImageAttachmentRef, type ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { CuaConfig } from './index.ts'
import type { CuaScreenshotTargetConfig } from './config.ts'
import { CUA_PROMPT_SECTION_NAME } from './guidance.ts'

const programDescription = 'Run a TypeScript program to observe and operate desktop applications. '
  + 'The global cua object is ready to use; retain application and window objects across calls. '
  + 'Call other session tools directly outside cua_run_code. '
  + 'Use inspect(...values) to display selected text and images.'

/** Host 对专用 `cua_run_code` 环境的控制接口，注册为 `ctx.cuaPrograms`。 */
export interface CuaPrograms {
  /**
   * 通过专用运行时的所有者释放，释放某个 Agent 保留的程序环境。该 Agent 的程序进程退出，
   * 仍在运行的程序以中止失败，下一次 `cua_run_code` 会启动新进程并重新创建 `cua` 全局对象。
   * Agent 本身、应用授权、原生连接和桌面应用不受影响；按住中的输入会被释放。
   * 运行时在释放完成前拒绝该 Agent 的程序，调用方应先把它们挡住；释放失败则继续拒绝，
   * 直到之后某次释放成功。没有环境时直接完成。
   * @param agent - 要释放其 `cua_run_code` 状态所有者的 Agent。
   * @returns 进程退出、输出排空且持有输入清理结束后完成。
   * @throws 环境或输入清理失败时抛出；两者都失败会同时报告两个原因。
   */
  release(agent: Agent): Promise<void>
  /**
   * 释放该 Agent 跟踪的输入，同时保留程序变量和应用授权。
   * 不支持持有输入状态的提供方保持原有取消行为。
   * @param agent - 需要释放其输入的所有者。
   * @returns 原生确认后完成；清理未获确认时拒绝。
   */
  releaseInputs(agent: Agent): Promise<void>
  /**
   * 配置了 `screenshotTarget` 时，返回提供方为某张已存储截图交付的请求图片目标。
   * 在模型请求之外转发截图的 Host 通过它读取同一个请求版本，
   * 使调用方看到的图片与提供方映射的坐标空间一致。
   * @param image - `cua` 结果中的持久截图附件。
   * @returns 固定的目标；由 Agent 的模型路由选择交付版本时返回 undefined。
   */
  screenshotRequestTarget(image: ImageAttachmentRef): ImageRequestTarget | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** CUA 提供方拥有专用程序运行时期间可用。 */
    cuaPrograms: CuaPrograms
  }
}

/**
 * 把配置的截图目标应用到一张已存储的图片上。
 * @param configured - 已校验的 `screenshotTarget`。
 * @param image - 持久化的规范化截图。
 * @returns 截图的最大尺寸；配置的字节数同时作为硬上限和目标大小。
 */
export function fixedScreenshotTarget(configured: CuaScreenshotTargetConfig, image: ImageAttachmentRef): ImageRequestTarget {
  return {
    ...longEdgeDimensions(image.width, image.height, configured.longEdge), maxImageBytes: configured.maxBytes,
    imageTargetBytes: configured.maxBytes,
  }
}

/**
 * 为配置的 preset 中的 Agent 注册原始 CUA 工具，为其他所有 Agent 注册持久程序工具，
 * 包括没有 preset 的 Agent 和没有 preset 注册表的组合。
 * @param ctx 拥有原生调用和注册的提供方上下文。
 * @param config 已校验的 preset 选择和专用运行时限制。
 * @param tool 内部原生工具；不在配置 preset 中的 Agent 只能通过程序访问它。
 * @param guidance 配置 preset 的原始工具操作说明。
 * @param programGuidance 在 cua_run_code 内部可用的操作说明。
 * @param releaseInputs 在取消或重置环境时释放跟踪的输入。
 * @returns 精确的注册释放函数，会在原生资源关闭前先排空程序。
 */
export function installCuaTools(
  ctx: Context, config: CuaConfig, tool: ToolDefinition, guidance: string, programGuidance: string,
  releaseInputs: (agent: Agent) => Promise<void>,
): () => void | Promise<void> {
  // PTC publishes the installed JS entry; automatic CUA initialization follows the Host's code format.
  const ptcBridgeUrl = JSON.stringify(new URL('../lib/bridge.js', import.meta.url).href)
  const programBridgeUrl = JSON.stringify(new URL(`./bridge${extname(new URL(import.meta.url).pathname)}`, import.meta.url).href)
  const prompt = { retirement: 'The CUA instructions no longer apply.', name: CUA_PROMPT_SECTION_NAME, order: ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE') }
  const rawPrompt: PromptSection = { ...prompt, text: () => {
    const runtime = ctx.get('ptcRuntime')
    if (runtime === undefined) return guidance
    return `${guidance}

${runtime.retainsState
  ? 'In persistent PTC, use the host-provided bridge initialization once and retain the returned objects; cua comes from that bridge and is not a preinstalled global.'
  : 'If using per-call PTC, include the bridge initialization at the start of every program before using cua; variables and objects do not persist between calls.'}

${runtime.retainsState ? 'Persistent' : 'Per-call'} PTC initialization:

\`\`\`ts
var { connectCua } = await import(${ptcBridgeUrl});
var cua = connectCua(() => tools.cua);
\`\`\``
  } }
  // Raw mode registers the native tool; program mode includes the private registry that offers cua_run_code.
  const register = (scope: Context, source: ToolDefinition | PtcToolRegistry, instructions: PromptSection): (() => void) => {
    const removeTool = source instanceof PtcToolRegistry ? scope.tools.include(source) : scope.tools.register(source)
    let removePrompt: () => void
    try { removePrompt = scope.systemPrompt.section(instructions) }
    catch (error) { removeTool(); throw error }
    return () => { try { removePrompt() } finally { removeTool() } }
  }
  if (config.agentPreset === false) return register(ctx, tool, rawPrompt)
  return ctx.inject(['tools', 'agents', 'systemPrompt'], (base) => {
    const scopes = new Map<Agent, { scope: Scope; current?: { source: ToolDefinition | PtcToolRegistry; remove: () => void } }>()
    let program: PtcToolRegistry | undefined
    let programs: Fiber | undefined
    let closing = false
    // The preset registry is optional; while none is mounted no Agent runs the configured preset.
    const modeOf = (agent: Agent): 'raw' | 'program' =>
      base.get('agentPresets')?.composedPreset(agent.ctx) === config.agentPreset ? 'raw' : 'program'
    const sync = (agent: Agent): void => {
      const mode = modeOf(agent)
      const source = mode === 'raw' ? tool : program
      let entry = scopes.get(agent)
      if (entry?.current?.source === source) return
      if (entry?.current !== undefined) { entry.current.remove(); delete entry.current }
      if (source === undefined) return
      if (entry === undefined) {
        const scope = createScope(agent.ctx, agent)
        entry = { scope }
        scopes.set(agent, entry)
        scope.ctx.effect(() => () => { scopes.delete(agent) }, 'cua.agent-tools')
      }
      const remove = register(entry.scope.ctx, source,
        mode === 'raw' ? rawPrompt : { ...prompt, text: programGuidance })
      entry.current = { source, remove }
    }
    const syncAll = (): void => { for (const agent of base.agents.list()) sync(agent) }
    // A preset or registry change updates each Agent separately, so one failed registration leaves the others current.
    const resync = (agent: Agent): void => {
      try { sync(agent) } catch (error) { base.logger.warn(`CUA tool scope update failed: ${String(error)}`) }
    }
    const resyncAll = (): void => { for (const agent of base.agents.list()) resync(agent) }
    base.effect(function* () {
      yield async () => { await Promise.all([...scopes.values()].map(({ scope }) => scope.dispose())) }
      const runtimeCtx = base.isolate('ptcRuntime')
      const runtime = runtimeCtx.plugin(NodePtcRuntime, {
        ...config.standaloneRunCode.runtime, executionMode: 'persistent-in-memory', scriptPersistence: false,
      })
      yield runtime.dispose
      const initializer = runtimeCtx.plugin({
        name: 'cua-program-initializer', inject: ['ptcRuntime'],
        apply(owner: Context) {
          owner.effect(function* () {
            yield owner.ptcRuntime.registerEnvironmentInitializer(
              `globalThis.cua = (await import(${programBridgeUrl})).connectCua(() => tools.cua);`,
            )
            const child = owner.plugin({
              name: 'cua-program-tools', inject: ['ptcRuntime', 'tools', 'workingDirectory'],
              apply(consumer: Context) {
                const registry = new PtcToolRegistry(consumer, {
                  name: 'cua_run_code', description: programDescription, runtime: consumer.ptcRuntime,
                  config: config.standaloneRunCode.executor,
                })
                consumer.effect(() => registry.register(tool), 'cua.program-binding')
                // Hosts without a model (MCP frontends) end an Agent's environment with the runtime's owner release.
                consumer.provide('cuaPrograms', {
                  release: async (agent: Agent) => {
                    try { await consumer.ptcRuntime.release(agent) }
                    catch (error) {
                      try { await releaseInputs(agent) }
                      catch (cleanup) {
                        throw new AggregateError([error, cleanup], `Environment release failed: ${String(error)}. Held-input cleanup failed: ${String(cleanup)}`)
                      }
                      throw error
                    }
                    await releaseInputs(agent)
                  },
                  releaseInputs,
                  screenshotRequestTarget: image => config.screenshotTarget === undefined
                    ? undefined : fixedScreenshotTarget(config.screenshotTarget, image),
                } satisfies CuaPrograms)
                consumer.effect(function* () {
                  yield () => {
                    if (program !== registry) return
                    program = undefined
                    syncAll()
                  }
                  program = registry
                  syncAll()
                }, 'cua.program-publication')
              },
            })
            programs = child
            yield () => { programs = undefined }
            yield child.dispose
          }, 'cua.environment-initializer')
        },
      })
      yield initializer.dispose
      yield base.on('agent/created', async ({ agent }) => {
        if (closing) return
        if (modeOf(agent) === 'program') {
          if (runtime.uid !== null) await runtime.await()
          await initializer.await()
          await programs?.await()
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- Provider teardown can run while readiness awaits.
          if (closing) return
          if (modeOf(agent) === 'program' && program === undefined) {
            throw new Error('CUA program tool is unavailable; restore its private runtime and workingDirectory services, or reload the provider')
          }
        }
        sync(agent)
      })
      yield base.on('agent-preset/selected', (id) => {
        const agent = base.agents.get(id)
        if (agent !== undefined) resync(agent)
      })
      yield base.inject(['agentPresets'], (registry) => {
        registry.effect(() => () => { if (!closing) resyncAll() }, 'cua.preset-registry')
        resyncAll()
      }).dispose
      yield () => {
        closing = true
        program = undefined
        for (const entry of scopes.values()) {
          entry.current?.remove()
          delete entry.current
        }
      }
      syncAll()
    }, 'cua.program-runtime')
  }).dispose
}
