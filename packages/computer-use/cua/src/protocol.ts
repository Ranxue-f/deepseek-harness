/** 模型工具准入与原生对象门面共用的 JSON 校验。 */
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { CuaAppHandle, CuaSnapshotId } from './types.ts'

const windowId = z.string().min(1)
const pixelDimension = z.number().int().positive().max(2 ** 32 - 1)
const point = z.number().nonnegative()
const relativePoint = z.number().int().min(0).max(999)
const traversalLimit = z.number().min(1).multipleOf(1)
const nativeTraversalLimits = z.object({
  maxElements: z.number().int().min(1).max(10000),
  maxDepth: z.number().int().min(1).max(100),
}).strict()
const app = { appHandle: z.string().min(1) }
const pointer = { mouseButton: z.enum(['left', 'right', 'middle']).optional(),
  modifiers: z.array(z.enum(['command', 'control', 'ctrl', 'option', 'alt', 'shift', 'win', 'fn'])).optional() }
const click = { ...pointer, clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
  holdMs: z.number().int().nonnegative().optional()
    .describe('Milliseconds between each mouse press and release; omitted for an ordinary click.') }
const window = { ...app, windowId }
const jsonValue = z.json()
/** 提供方在一次辅助功能观察中签发的元素引用。 */
export const elementId = z.string().min(1)
  .describe('Opaque string defined by the platform provider, valid for at least the lifetime of one snapshot.')
const snapshot = { ...app, windowId: windowId.optional(), snapshotId: z.string().min(1), elementId }
const coordinate = { ...window, snapshotId: z.string().min(1).optional(), x: point, y: point }
const absoluteCoordinate = { ...coordinate, relative: z.literal(false).optional().describe('Omitted or false uses pixels in the latest screenshot returned by this tool.') }
const relativeCoordinate = { ...coordinate, relative: z.literal(true).describe('Use integer thousandths of the window width and height, from 0 to 999.'), x: relativePoint, y: relativePoint }
const bounds = z.object({
  x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative(),
})
const operation = <M extends string, S extends z.ZodRawShape>(method: M, params: S) => z.object({
  method: z.literal(method), params: z.object(params).strict(),
}).strict()
// Native responses are byte-bounded before parsing. Exact re-encoding also rejects
// whitespace, missing padding and nonzero pad bits without a recursive regex.
const imageBase64 = z.string().min(1).refine(value => Buffer.from(value, 'base64').toString('base64') === value, {
  message: 'Expected canonical base64 image data',
})

/** 共用的悬停目标形态。提供方可以追加选项，但不能替换目标本身或其坐标模式。 */
export const MouseMoveTargets = [
  z.object(snapshot).strict(), z.object(absoluteCoordinate).strict(), z.object(relativeCoordinate).strict(),
] as const

const dragTargets = [
  z.object({ ...window, ...pointer, snapshotId: z.string().min(1).optional(), relative: z.literal(false).optional(),
    fromX: point, fromY: point, toX: point, toY: point }).strict(),
  z.object({ ...window, ...pointer, snapshotId: z.string().min(1).optional(), relative: relativeCoordinate.relative,
    fromX: relativePoint, fromY: relativePoint, toX: relativePoint, toY: relativePoint }).strict(),
] as const

const systemInputOption = {
  useSystemInput: z.boolean().optional().describe('True sends system keyboard or mouse input and presses any requested keyboard modifiers. Omitted or false uses the provider default.'),
}

const toggle = z.object({ ...window, mouseButton: pointer.mouseButton.unwrap(), direction: z.enum(['down', 'up']) }).strict()

function requestSchema<I extends z.ZodRawShape>(input: I) {
  return z.discriminatedUnion('method', [
    operation('getCapabilities', {}), operation('listApps', {}),
    operation('findApps', { query: z.string().nullable() }),
    operation('getApp', { selector: z.string().min(1) }),
    operation('launchApp', app),
    operation('activate', app),
    operation('show', { ...app, windowId: windowId.optional() }),
    operation('listWindows', app),
    operation('getState', { ...app, windowId: windowId.optional(),
      includeMenus: z.boolean().optional().describe('Expand menu contents; omitted or false shows menu-bar entries only.'),
      details: z.boolean().optional().describe('Include identifiers, global native bounds and complete action names.'),
      showDiff: z.boolean().optional().describe('Request changes since the previous comparable tree. Omit or pass false to request the full tree.'),
      maxElements: traversalLimit.optional().describe('Maximum nodes to visit on this read. Omission uses the provider setting.'),
      maxDepth: traversalLimit.optional().describe('Maximum depth to traverse on this read. Omission uses the provider setting.'),
    }),
    operation('listActions', snapshot),
    operation('getActionSchema', { action: z.string().min(1) }),
    operation('performAction', { ...snapshot, action: z.string().min(1), argument: jsonValue.optional() }),
    operation('invoke', snapshot),
    z.object({ method: z.literal('toggleMouse'), params: toggle.extend(input) }).strict(),
    z.object({ method: z.literal('mouseMove'), params: z.union(MouseMoveTargets.map(target => target.extend(input))) }).strict(),
    z.object({ method: z.literal('click'), params: z.union([
      z.object({ ...snapshot, ...click, ...input }).strict(),
      z.object({ ...absoluteCoordinate, ...click, ...input }).strict(),
      z.object({ ...relativeCoordinate, ...click, ...input }).strict(),
    ]) }).strict(),
    operation('setValue', { ...snapshot, value: jsonValue }),
    operation('selectText', { ...snapshot, text: z.string().min(1), prefix: z.string().optional(), suffix: z.string().optional(),
      selectionType: z.enum(['text', 'cursor_before', 'cursor_after']).optional() }),
    operation('typeText', { ...app, windowId: windowId.optional(), text: z.string() }),
    operation('paste', { ...app, windowId: windowId.optional(), text: z.string(), format: z.enum(['text', 'html']).optional() }),
    operation('pressKey', { ...app, ...input, windowId: windowId.optional(), key: z.string().min(1), modifiers: z.array(z.string()).optional() }),
    operation('sendKeyEvent', { ...app, ...input, windowId: windowId.optional(), key: z.string().min(1), direction: z.enum(['down', 'up']) }),
    z.object({ method: z.literal('scroll'), params: z.union([
      z.object({ ...absoluteCoordinate,
        deltaLinesX: z.number().int().min(-10).max(10), deltaLinesY: z.number().int().min(-10).max(10) }).strict(),
      z.object({ ...relativeCoordinate,
        deltaLinesX: z.number().int().min(-10).max(10), deltaLinesY: z.number().int().min(-10).max(10) }).strict(),
    ]) }).strict(),
    z.object({ method: z.literal('drag'), params: z.union(dragTargets.map(target => target.extend(input))) }).strict(),
    operation('screenshot', window),
  ])
}

/** 不支持显式系统输入选择的提供方可移植使用的操作。 */
export const Request = requestSchema({})

/** 支持显式系统鼠标输入和键盘修饰键的提供方使用的操作。 */
export const SystemInputRequest = requestSchema(systemInputOption)

/** Host 在分派前提供或补全的原生资源字段。 */
export const NativeResourceParameters = {
  getState: nativeTraversalLimits,
  drag: z.object({ durationMs: z.number().int().min(1).max(5000), steps: z.number().int().min(1).max(240) }).strict(),
  paste: z.object({ maxClipboardBytes: z.number().int().min(1024), pasteReadTimeoutMs: z.number().int().min(1).max(2 ** 31 - 1),
    ...nativeTraversalLimits.shape,
  }).strict(),
  findApps: z.object({ maxAppMatches: z.number().int().min(1).max(1000) }).strict(),
}
/** 原生权限、应用图标和持有输入操作；不出现在模型参数中。 */
export const NativeOnlyOperations = [
  operation('permissionStatus', {}),
  operation('applicationIcons', { paths: z.array(z.string().min(1)) }),
  operation('requestPermission', { permission: z.enum(['accessibility', 'screenRecording']) }),
  operation('openPermissionSettings', { permission: z.enum(['accessibility', 'screenRecording']) }),
  operation('getHeldInputs', {}), operation('releaseHeldInputs', {}),
] as const

/** 只有成功选择应用后才返回的应用选择结果。 */
export const AppResult = z.object({
  appHandle: z.string().min(1).transform(value => value as CuaAppHandle),
  name: z.string(), bundleId: z.string().optional(), running: z.boolean(),
})
const processId = z.number().int().positive().max(2 ** 31 - 1)
const appProcess = z.discriminatedUnion('isRunning', [
  z.object({ isRunning: z.literal(true), pid: processId.optional() }),
  z.object({ isRunning: z.literal(false) }),
])
const appIdentity = z.string().min(1).nullable()
/** 在规范化应用名称和标识之前的原生列表记录。 */
export const NativeAppsResult = z.array(z.intersection(z.union([
  appProcess,
  z.object({ isRunning: z.literal(true).default(true), pid: processId }),
]), z.object({
  id: z.string().min(1).optional(), identity: appIdentity, name: z.string(), bundleId: z.string().optional(),
})))
/** 应用发现记录，用不透明选择器区分共享同一 id 的应用。 */
export const AppsResult = z.array(z.intersection(appProcess, z.object({
  id: z.string().min(1), identity: appIdentity, displayName: z.string(),
})))
/** 当前窗口及其原生全局边界。 */
export const WindowsResult = z.array(z.object({
  windowId, appName: z.string(), title: z.string(), bounds,
  isOnScreen: z.boolean(), onCurrentSpace: z.boolean().nullable(),
}))
/** 观察到的所选应用或窗口状态。 */
export const StateResult = z.object({
  appHandle: z.string().min(1).transform(value => value as CuaAppHandle),
  windowId: windowId.nullable(),
  focusedWindowId: windowId.nullable().optional(),
  snapshotId: z.string().min(1).transform(value => value as CuaSnapshotId),
  tree: z.string(), windows: WindowsResult, truncated: z.boolean(), hasUnreadableElements: z.boolean().optional(),
})
/** 提供方为一个元素定义的动作名称，包括设置属性的操作；元素可以不提供任何动作。 */
export const ActionNamesResult = z.array(z.string())
/** 校验 CUA 回复字段和 JSON 值；嵌套 schema 由原生提供方定义。 */
export const ActionSchemaResult = z.object({
  type: z.literal('object'),
  properties: z.object({ argument: z.record(z.string(), jsonValue) }).strict(),
  required: z.union([z.tuple([]), z.tuple([z.literal('argument')])]),
  additionalProperties: z.literal(false),
}).strict().transform(schema => schema as ObjectJsonSchema)
/** Host 处理图片之前的原始原生 PNG 和平台窗口几何信息。 */
export const NativeScreenshotResult = z.object({
  mimeType: z.literal('image/png'), data: imageBase64, pixelWidth: pixelDimension, pixelHeight: pixelDimension, windowId,
  bounds: bounds.extend({ width: z.number().positive(), height: z.number().positive() }),
  coordinateSpace: z.enum(['window-points', 'window-pixels']),
})
/** 编码后的模型请求图片；默认输入坐标使用这些像素尺寸。 */
export const ScreenshotResult = NativeScreenshotResult.extend({
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), coordinateSpace: z.literal('screenshot-pixels'),
})
/** 报告权限状态时不弹出系统权限对话框。 */
export const CapabilitiesResult = z.object({
  platform: z.string(), permissions: z.object({ accessibility: z.boolean(), screenRecording: z.boolean() }),
  /** Whether the provider supports application-level accessibility observations. */
  appLevelAccessibility: z.boolean(),
  /** Whether mouseMove, toggleMouse, click, drag, pressKey, and sendKeyEvent accept explicit system input. */
  systemInput: z.boolean().default(false),
  /** Scopes that support keyboard input. */
  keyboard: z.array(z.enum(['app', 'window'])),
  sessionLocked: z.boolean().nullable(),
  methods: z.array(z.string()), coordinateSpace: z.literal('screenshot-pixels'), browser: z.literal(false),
})
/** Reports whether the provider successfully executed the requested operation. */
export const ActionResult = z.object({
  /** True when the provider successfully executed the operation; false when no applicable operation was found. */
  dispatched: z.boolean(),
  /** Sampled foreground change; omitted when the provider does not sample this action, null when a requested sample was unavailable. */
  foregroundChanged: z.boolean().nullable().optional(),
})
/** Hover reports whether the selected route moved the user's system pointer. */
export const HoverResult = ActionResult.extend({
  hoverRoute: z.enum(['accessibility', 'system-pointer', 'window-message']),
  systemPointerMoved: z.boolean(),
})
/** Background restoration dispatch and sampled foreground changes; null means the observation was unavailable. */
export const ShowResult = ActionResult.extend({ windowId: windowId.nullable(), foregroundChanged: z.boolean().nullable() })

/** Bounded native PNG thumbnail for human presentation, excluded from model results and saved grants. */
export const ApplicationIcon = z.string().max(65536).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/)
