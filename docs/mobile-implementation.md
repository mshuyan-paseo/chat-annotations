# 移动端实现（v0.2.0，公开 API + 隔离的选区菜单私有表面）

v0.2.0 起移动端与桌面端共用同一套官方附件发送链路。唯一的私有表面依赖是原生选区菜单注入（用户拍板保留），被隔离在 `client/native-selection-menu.ts` 一个文件内：

- 时间线转换器只处理 `phase === "complete"` 且带 `messageId` 的助手消息；`streaming` 阶段直接返回 `undefined`，宿主渲染器继续工作，插件不进入流式热路径。
- 插件渲染器使用官方 `Markdown` 组件呈现消息，并在消息下方提供“批注”按钮与已建批注图标。点击“批注”以整段消息文本为引用打开编辑器；引用与问题经 `mobile.annotations.state` RPC 保存到主机。
- **选区菜单注入**：消息组件挂载/重渲染时（事件驱动，无轮询）调用 `attachSelectionMenu(view, onSelect)`，在插件自有消息视图分支内定位暴露 `contextMenuItems` 的宿主 Markdown 视图，注入“批注”项。选中片段经原生选区事件回调打开编辑器，保存后走与 Web 完全相同的 `AttachmentSync` 官方附件同步——没有第二条发送路径。
- 输入框胶囊（`addComposerPillItem`）显示“批注 · 数量”，点开管理批注；胶囊组件同时用 `useComposers({ agentId })` 维护汇总附件与草稿的双向同步。
- 发送完全交给官方输入框：汇总附件随消息发出，Paseo 发送后清空附件，插件检测到附件消失即经 RPC `clear` 清空主机草稿。
- Command Center 的“手动添加批注”屏幕提供不依赖选区的稳定入口：粘贴引用、选择会话、填写问题。

## 私有依赖清单与降级（仅 native-selection-menu.ts）

依赖的私有表面：
1. 宿主视图上的 React 内部实例句柄（`__internalInstanceHandle` / `_internalInstanceHandle` / `_internalFiberInstanceHandleDEV` / `_reactInternals`）与内部树字段（`return/child/sibling/stateNode/memoizedProps/memoizedState/tag`）——用于精确定位本条消息的视图分支，绝不触碰相邻消息。
2. RN Fabric 内部：`globalThis.nativeFabricUIManager.setNativeProps`、`stateNode.node`、`stateNode.canonical`（`publicInstance/currentProps/viewConfig.validAttributes`）——用于应用与跟踪注入的属性。
3. 宿主 Markdown 原生视图的 `contextMenuItems` / `onContextMenuItemPress` 属性——公开 SDK 的 `Markdown` 只接受 `children`，无公开选区菜单 API。

降级行为：私有结构不存在、形状不符或注入抛错时，静默放弃注入，立即向 Paseo 主机上报一次降级（经 `mobile.annotations.diagnostic` RPC 写入插件日志，整个插件生命周期至多成功上报一次；上报未送达时，下一次失败会重新上报），消息渲染、系统选区本身、发送均不受影响。用户仍可用消息下方“批注”按钮 + 手动引用（先用系统菜单复制片段，再粘贴）。卸载时还原被注入视图的原始属性。

“暂时没找到选区宿主”不算降级：视图在首帧尚未就绪、消息位于隐藏的离屏子树时都会出现这种情况，之后的重新同步可能成功。它只写入渲染进程控制台；只有连续 3 轮渲染（`EMPTY_SYNC_PASSES_BEFORE_REPORT`）中所有消息视图都没有找到宿主，才按“已降级”上报一次。一轮指同一次渲染里所有消息视图的同步，只要其中任何一条找到了宿主，这一轮就不算空。取 3 的理由：一条消息挂载时会同步一次，草稿加载后的重渲染又同步一次，这两次都可能早于 Markdown 视图的原生实例就绪，因此两次为空可以只是启动过程中的过渡状态；第三次仍为空说明缺失已经持续到启动之后。该阈值未经真机验证。

边界：注入只覆盖插件渲染的完成消息（带 messageId）；无 messageId 的历史消息保持宿主渲染，仅有系统选区菜单，可用手动引用。注入在组件渲染时重同步；若宿主在未触发插件重渲染的情况下单方面重置选区属性，菜单项可能暂时消失，直到下一次渲染恢复（无轮询的代价，已在升级兼容性文档登记）。

## 与 v0.1.x 的差异

v0.1.x 的 Fiber 机制还包括发送劫持、hook 状态强改、输入框探测与多处轮询——这些全部移除且未恢复。发送、草稿存储、附件同步、胶囊入口全部走公开插件 API；私有表面只剩选区菜单注入这一处，且带特性检测与降级。

## 验证

- `npm run test:native-ui`：真实 React 生命周期 + 原生宿主替身，覆盖流式跳过、私有结构存在（菜单出现“批注”、选中片段经官方附件同步生成批注）、私有结构稍后才出现（不上报，菜单最终可用）、私有结构缺失（不抛错，连续几轮为空后只上报一次，降级入口可用）与注入抛错（立即上报一次）、管理面板、外部移除、手动引用与清理还原。
- `npm test` 中的 `tests/native-selection-menu.test.ts`：不依赖浏览器，覆盖上报失败后可重试、空轮次的计数与清零、一次插件生命周期至多成功上报一次。
- 真机（iOS/Android）交互由主控在阶段 C 验证。
