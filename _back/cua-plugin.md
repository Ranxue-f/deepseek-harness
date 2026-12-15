# 自动电脑操作（CUA）插件实现讲解

这份笔记配合 [`packages/computer-use/cua/src/index.ts`](../packages/computer-use/cua/src/index.ts) 的中文注释阅读，说明 CUA 插件从启用、授权到执行一次操作的整体过程。它不是官方文档，重点是建立调用链和生命周期的心智模型。

## 1. 组件地图

“自动电脑操作”不是单个插件，而是一组包：

| 包 | 作用 |
|---|---|
| `cua` | 共享层：操作 API、授权、原生连接、工具注册、截图、清理 |
| `computer-use` | 提供方注册表，保证一个 profile 只有一个桌面实现生效 |
| `cua-windows` | Windows 实现，通过原生 helper 和 UI Automation 操作窗口 |
| `cua-macos` | macOS 实现，通过原生 helper 调用辅助功能和截屏 |
| `app-cast` / `frame-forwarding` | 把被操作窗口的画面送到界面，用于实时预览 |
| `cua-animations` | 在目标窗口上绘制边框和指针 |

共享层不判断当前操作系统。平台差异都收在 `CuaBackend` 里，由 `cua-windows` 或 `cua-macos` 提供。

## 2. 启用链路

`ui-cua` 是配置项入口，定义在 [web-app 的 cua.patch.yml](../packages/bundle/web-app/cua.patch.yml) 里。它的配置包含四个开关：

```yaml
- id: ui-cua
  config:
    enabled: true            # 是否加载 CUA
    blockSystemInput: true   # 是否禁止直接接管系统键鼠
    blockPreview: false      # 是否关闭实时预览
    blockAnimations: false   # 是否关闭操作动画
```

所有字段都带 `.volatile()`，可以在运行中更新。

启用时：

1. `ui-cua` 的 `apply()` 把 `enabled` 暴露成反射服务 `cuaEnabled`。
2. `cua-runtime` 里的平台插件声明了 `inject: [cuaEnabled]`。该服务不可用时插件不激活，可用时才启动。
3. `enabled` 变化后，`apply()` 调用 `ctx.reflect.notify(['cuaEnabled'])`，Cordis 会重新加载依赖它的插件。
4. 平台插件加载时调用 `installCua()`，真正的运行时才开始装配。

```text
config.enabled
   │
   ▼
ui-cua . apply() ──提供──▶ cuaEnabled
                              │ inject
                              ▼
                  cua-windows / cua-macos
                              │ 调用
                              ▼
                        installCua()
```

## 3. index.ts 里的两个入口

[`index.ts`](../packages/computer-use/cua/src/index.ts) 同时导出 `installCua()` 和 `apply()`，两者职责完全不同：

- **`installCua()`**：给平台提供方调用。输入是 `CuaConfig` 和 `CuaBackend`，负责装好权限、连接、工具和清理。
- **`apply()`**：给 `ui-cua` 配置项调用。它不启动 helper、不注册工具，只发布开关偏好。

看代码时如果只盯 `Config` 和 `apply()`，会误以为插件很简单；真正的逻辑在 `installCua()` 装配出的运行时里。

## 4. 两层配置

文件中有两个容易混淆的配置类型：

### `CuaConfig`

平台运行时共用配置，平台自己的配置会用 `CuaConfigFields` 扩展它。内容包括：

- 各种超时：连接、普通操作、截图、辅助功能调用、清理宽限时间。
- 帧大小限制：请求和响应的最大字节数。
- 行为限制：最大元素数、最大深度、拖拽步数、最大按住时间等。
- 权限与工具：是否要求系统输入确认、把原始 `cua` 工具给哪个 preset、是否注册 skill。
- 旧版 `allowedApps`：只做一次迁移导入。

这些值最后会变成 `NativeClientConfig` 或请求参数的一部分。模型看不到，也不能通过工具参数覆盖。

### `Config`

`ui-cua` 自己的四个用户开关，只影响功能是否加载、是否允许系统输入、预览和动画是否显示。

## 5. 关键对象

### `CuaBackend`

平台提供方交给共享层的全部平台相关能力：

- helper 可执行文件路径和通信通道；
- 静态启动能力：平台、支持的方法、键盘范围、坐标空间；
- 给模型的操作说明；
- 权限请求和打开系统设置时要传给 helper 的参数；
- 可选能力：跟踪按住的输入、确认窗口读取、关闭共享传输。

共享层只依赖这个接口，不直接导入 Windows 或 macOS 代码。

### `NativeClient`

Host 与原生 helper 之间的 RPC 客户端。负责请求编号、回复匹配、超时、取消确认、断线处理，以及在断开前释放 helper 仍按住的键鼠。它在 [native-client.ts](../packages/computer-use/cua/src/native-client.ts) 中实现。

### `CuaAccess`

共享门面，负责：

- 按应用保存用户授权决定；
- 在 `getApp` 时把应用句柄与授权记录绑定；
- 在执行 `appHandle` 操作前检查授权、必要时向用户请求确认；
- 保存选中应用，供 `cua/operation-submit` 事件报告目标；
- 管理权限页和工具共用的原生连接。

实现在 [access.ts](../packages/computer-use/cua/src/access.ts)。

### `CuaPermissionStore`

持久化的应用授权记录，默认写入 `$DSH_HOME/storages/`，按 profile 区分；每次授权检查都在文件锁内读取最新状态，避免多个进程各自缓存旧决定。

## 6. 运行时怎样装配

`installCua()` 做四件事：

1. 计算系统输入是否被禁止：显式配置优先，其次是用户偏好，默认禁止。
2. 组装 `NativeClientConfig`，创建 `CuaAccess` 和权限存储。
3. 把提供方注册到 `computer-use` 注册表，并登记卸载时的释放顺序。
4. 调用 `installCuaRuntime()`，实际创建连接、注册工具和程序运行时。

系统输入开关会改变请求 schema 和工具说明，所以不能原地改一个布尔值。代码在开关可变时把运行时挂成一个独立子插件，值变化时更新子插件，让它整体重装。

卸载顺序是：先关 `access`（它的权限连接依赖原生传输），再调用平台提供的 `disposeNative()`。即使前一步失败，后一步也必须执行，否则 helper 进程可能留在后台。

## 7. 一次操作的完整路径

以模型调用 `cua` 工具执行一次点击为例：

```text
模型构造参数
   │
   ▼
parseRequest()                 按当前 schema 校验参数
   │
   ▼
ownerFor(agent)                取该 Agent 的连接与关闭边界
   │
   ▼
取得/创建 NativeClient          每个 Agent 一条连接，共享底层 helper
   │
   ▼
SystemInputControl.resolve()   决定走普通输入还是系统键鼠输入
   │
   ▼
access.run()                   检查应用授权、串行化需要确认的操作
   │
   ▼
callNative()                   坐标换算、补配置上限、整理原生参数
   │
   ▼
submit()                       发出操作事件，调用 NativeClient.request()
   │
   ▼
helper 执行并返回
   │
   ▼
结果后处理                      窗口观察、截图存取、授权记录等
   │
   ▼
renderResult()                 转成模型能看的内容块
```

几个值得注意的点：

- **发现类操作不需要已有连接**：`listApps`、`findApps` 可以直接开始。带 `appHandle` 的读取或操作必须先通过 `getApp` 选过应用，因为句柄、授权和坐标状态都绑定在那条连接上。
- **连接失效不会自动续用旧句柄**：如果连接已经失效，带旧 `appHandle` 的请求会明确要求重新 `getApp`，而不是悄悄换一条连接继续操作。
- **按压缩放与松开跟随**：按下时登记“谁按住了什么”；松开时必须沿按下时的输入路径，调用方此时传入的选项不能改它，否则目标应用可能把按下和松开当成不同来源。
- **剪贴板操作要串行**：粘贴会临时改写整台机器共享的剪贴板，所以用临时文件锁把跨进程的粘贴串行化。

## 8. 权限分成三层

阅读代码时不要把三种“权限”混在一起：

1. **应用授权**：智能体能否操作某个应用或窗口。由 `CuaAccess` 和 `CuaPermissionStore` 管理，可以记住允许或拒绝。
2. **操作系统权限**：辅助功能、屏幕录制、锁屏状态等。只有平台能观察，权限页展示并提供申请入口。
3. **系统键鼠输入授权**：某些操作需要直接接管系统鼠标键盘。由 `SystemInputControl` 按会话确认，且受 `blockSystemInput` 总开关限制。

浏览器页面只负责显示和发起请求；是否放行始终由 Host 判断。

## 9. 两个可观察事件

运行时在提交原生操作前后发出事件，供预览、动画等插件使用：

- `cua/operation-submit`：请求发给 helper 之前触发，带会话、方法和目标应用。它的 `finished` 在成功、失败或取消后都会兑现。监听者出错只记日志，不影响操作本身。
- `cua/operation-prepare`：helper 做完原生预检查、即将真正发送输入前触发。只有存在监听者时才向 helper 注册观察函数；没有监听者时协议和请求过程完全不变。监听者可以短暂延迟输入，但输入最终由 helper 重新检查后再执行。

## 10. 截图不是普通返回值

截图流程比其他操作长：

1. 先确认附件存储可用，并确定图片交给哪个模型或配置目标。
2. 调用原生 helper 截图，确认返回的窗口确实是请求的窗口。
3. 把编码图片交给附件服务准入，校验尺寸与原生回复一致。
4. 按目标模型限制准备图片，可能缩放；缩放后的图要重新保存。
5. 记录截图尺寸与坐标换算，之后模型用截图坐标点击时才能换回原生坐标。
6. 返回时只把元数据放文本块，像素通过附件引用变成图片块。

任何一步失败都会明确说明“没有交付截图”，提醒模型重新读取状态，避免继续使用已经过期的坐标。

## 11. 生命周期与清理

每个 Agent 有一个独立的关闭边界：

```text
Agent 关闭
  │
  ├─ 标记已关闭，拒绝新操作
  ├─ 中止所有取消信号，让在途调用停止
  ├─ 释放该 Agent 的 NativeClient
  ├─ 等待该 Agent 已登记的操作全部落定
  └─ 删除连接与授权选择
```

这个关闭过程只执行一次，Agent 销毁和插件卸载可以同时触发它。

插件卸载时还会：

- 中止运行时生命周期信号；
- 等待所有在途操作结束；
- 关闭所有 Agent 连接并注销它们挂的 effect；
- 汇总失败后记日志，不因某个 Agent 清理失败而跳过其他 Agent。

按住输入的跟踪是单独的：如果回合在松开前结束，运行时会把仍按住的键鼠作为额外上下文告诉下一次模型请求，并在清理时释放，避免系统里留下卡住的按键。

## 12. 推荐阅读顺序

1. [`index.ts`](../packages/computer-use/cua/src/index.ts)：先看 `installCua()` 和 `installCuaRuntime()`，建立整体流程。
2. [`access.ts`](../packages/computer-use/cua/src/access.ts)：理解应用授权和 `access.run()` 如何包住一次操作。
3. [`permission-store.ts`](../packages/computer-use/cua/src/permission-store.ts)：看授权决定怎样持久化和加锁读取。
4. [`tool-registration.ts`](../packages/computer-use/cua/src/tool-registration.ts)：看原始 `cua` 工具和 `cua_run_code` 程序分别怎样暴露给 Agent。
5. [`native-client.ts`](../packages/computer-use/cua/src/native-client.ts) 和 [`system-input.ts`](../packages/computer-use/cua/src/system-input.ts)：补齐 RPC 取消、超时、清理和系统输入确认的细节。
6. `cua-windows` 或 `cua-macos`：最后看平台实现，那里是真正与操作系统和原生 helper 打交道的地方。

## 13. 容易混淆的地方

- `installCua()` 不是“打开插件”，它是平台提供方的装配函数。
- `apply()` 不是工具实现，它只发布配置偏好。
- `getApp` 不只是查询应用，还会建立选中关系和授权记录。
- `getCapabilities` 返回静态能力和运行时状态的合并，静态部分在安装时就固定。
- `useSystemInput` 表示请求走哪种输入方式，不代表实际一定移动了系统指针；真正结果由原生回复和事件报告。
