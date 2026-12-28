# 1. 性能审计摘要

**2026-12-28 更新**　新增 [PERF-027 目录和复制后的系统指针迟滞](performance-fixes.md#L237)。已在两种浏览器验证代码节点批量更新消失，Windows 桌面整机复测待完成。

**实施更新 · 2026-12-27**　[修复记录与复测范围](performance-fixes.md)第一轮覆盖 24 项，8 项已在对应的合成场景验证。第 3 节最右列为当前修复状态。下文证据等级、源码行号、基线及路线图保留审计时快照。 第二轮[协同修复](performance-fixes.md#L102)更新 PERF-016、018 子项，PERF-010、020 补入测量状态。后续新增 [PERF-025 目录点击](performance-fixes.md#L202)和 [PERF-026 目录悬停](performance-fixes.md#L220)，单独统计。

**DEEIX Chat · 2026-12-26 · dev / 34fe6b5c**。本次审计从已合入的消息复制修复向外追踪，覆盖 Web 客户端、桌面壳、本地与远端服务路径。开始时 `git status -sb` 仅显示 `dev...origin/dev`。新增本报告和手动诊断脚本，未改产品代码、依赖、用户数据或 Git 历史。

**首要风险是代码高亮冻结。** 在独立 Chromium 中，4000 个相同英文字母构成的单行 JS 代码块产生 539 ms 长任务。换成纯文本或无语言围栏均未出现超过 50 ms 的任务。普通生产构建与流式未闭合围栏都能复现。另一次带 Profiler 的极端负载阻塞约 81 秒，已停止该规模实验。详见 PERF-001 和第 6 节，勿在日常会话中复现大样本。

**影响面最广的是已加载历史参与过多工作。** 500 条消息下，生成开始和结束的最长任务分别为 365、450 ms。仅更新末条的 10 次短文本增量没有长任务。当前整条消息复制也没有让历史行重跑。优先把生成控制状态与正文隔离，再改长列表挂载和派生计算。

原审计共 **24 项**，按独立机制去重。**9 项 A** 在组件或函数实验中确认了表列现象，**15 项 B** 有源码链、仍待产品环境测量，**0 项 C** 纳入缺陷表。A 只证明已测机制，例如 CSV 单元格放大，并不证明真实桌面必然卡死。严重度为 P0 1 项、P1 4 项、P2 17 项、P3 2 项。严重度考虑潜在影响和出现条件，证据等级独立，难度指实施工作量，风险指回归面。

| 进度 | 审查内容 | 边界 |
|---|---|---|
| 已完成 | Git 与复制回溯、消息行、输入、分支、流、滚动、Markdown、Artifact | 生产模式组件、定向 CPU 采样和函数微基准 |
| 已完成 | 草稿、文件、图片、CSV/PDF、资源生命周期、全局 UI、侧栏、设置 | CSV 实挂、合成粘贴和 GC 实验，其余主要为源码 |
| 已完成 | Rust 标签与生命周期、Go 查询、写入、后台任务、缓存及流式传输 | 缩小的内存 SQLite 实验，未启动应用服务 |
| 待实机 | 原生冷暖启动、多标签、中文 IME、真实粘贴板、真实滚动、DPI、后台恢复 | 需要隔离的桌面配置、系统跟踪和较长运行窗口 |
| 待集成 | 真实 schema 与查询计划、Redis 延迟、上传、插件图形、并发中断 | 使用临时测试库、假上游及本地文件，不需要用户对话或付费 API |

# 2. 项目性能架构分析

下文行号以本次工作树为准。**路径约定**为 `features/`、`entities/`、`components/`、`shared/`、`styles/`、`i18n/` 均相对 `apps/web/`。其余以仓库根为基准。第 4 节的 `Go/` 简写代表 `backend/internal/`。代码短引仅保留产生开销的表达式。N 指当前分支已加载行，M 指已加载树节点，L 指某条正文长度，S 指相关文本总长度。

`docs/ARCHITECTURE.md:34-67`、`apps/web/package.json:32-86` 和 `apps/desktop/src-tauri/src/lib.rs:78-107` 显示客户端由 TypeScript、Next.js 16.4.6、React 19.2.8 和 Rust/Tauri 2 组成。Web 静态导出同时供桌面 WebView 使用。界面使用 Tailwind、Base UI、Radix、Motion、Lucide、Sonner、next-intl。仓库应用入口为 Web 与 desktop，未发现可独立执行的移动客户端。

```mermaid
flowchart TD
  User[输入 / 发送 / 点击 / 滚动] --> App[AppChatArea]
  App --> Composer[ChatInput 与草稿状态]
  Composer -->|符合保存条件| Local[账户 localStorage]
  Composer -->|发送或重试| HTTP[fetch / HTTP JSON 流]
  HTTP --> Server[Go 业务服务]
  Server --> DB[本地 SQLite 或远端 PostgreSQL / pgvector]
  Server --> Cache[内存或 Redis 租约与回放]
  Server --> Worker[提取 / 嵌入 / 审核 / 后台任务]
  Server -->|增量、用量、轨迹、终态| Reader[TextDecoder 与文档拆分]
  Reader -->|普通| Buffer[正文缓冲与按 run 订阅的思考流]
  Reader -->|临时或恢复| Direct[事件更新消息]
  Buffer --> Tree[待完成交换与分支投影]
  Direct --> View[显示消息数组]
  Tree --> View
  App --> Area[ChatArea]
  View --> Area
  View --> Artifact[Artifact 工作区]
  Area --> Row[ChatMessageRow 比较器]
  Area --> Rails[位置轨、目录、跟随滚动]
  Row --> Rich[StreamdownRender / 交互块 / 高亮]
  Row --> Meta[消息操作和局部复制反馈]
  Side[侧栏、偏好、用户设置] -->|选择订阅或 Context| App
  Desktop[桌面标签条] <-->|invoke 和事件| Rust[Rust 窗口、凭据、托盘、更新]
  Rust -->|管理进程| Server
  Desktop --> App
```

- **交互和状态**。`features/chat/components/app-chat-area.tsx:253,446,625,672,688-696,885,963` 同时持有编辑器、普通/临时会话和预览。React 本地状态、Context、外部 Store 并存。`entities/conversation/context/sidebar-conversations-context.tsx:23-36,88-90` 有按字段订阅，`entities/user-settings/model/user-settings-store.ts:300` 用 `useSyncExternalStore`。主题、语言属全树上下文。没有证据表明每个字符都广播到所有页面。
- **消息和列表**。`features/chat/hooks/use-chat-data.ts:13,119-140,219-229` 默认取末尾 30 条及摘要，按 beforeID 向前分页并去重。`features/chat/hooks/use-chat-branch-state.ts:237-295` 将服务消息、待完成交换、分支选择合成可见路径。这里的“可见”指分支，包含屏幕外的消息。`components/ui/virtual-table.tsx:34` 使用 TanStack Virtual，聊天正文仍用 map。
- **传输与刷新**。`shared/api/conversation.ts:249-315,361,1318-1412` 用 fetch、ReadableStream、TextDecoder、JSON 文档拆分和事件回调，POST 序列化一次请求。另有 `:988-1014` 的 data 帧读取。`features/chat/hooks/use-chat-run-stream.ts:163-202` 分流正文、思考、工具和用量。正文先检查文件状态，可返回原对象，再入队。`features/chat/hooks/use-chat-stream-buffer.ts:9-13,112-140,171-203,293-338` 按约 50 ms 加 rAF 刷正文，思考约 40 ms、48 字及追赶 256 字，清理定时器、帧及缓冲。事件、模型 token、状态调用和 React commit 四者不可等同。
- **渲染与扩展**。`shared/components/markdown/streamdown-render.tsx:267-270,452-475,493-606,744-881` 处理 HTML 安全规则、公式、Mermaid、围栏、交互组件和 Streamdown。代码与图表按特征加载，插件实例和在途 Promise 复用，功能组合有限。`shared/components/markdown/streamdown-content.ts:721-753` 的分段只是整个渲染过程的一步。MCP、技能和工具在业务请求/轨迹中出现，`features/chat/hooks/use-chat-run-stream.ts:249-262` 传选择项。未发现每个正文增量都初始化全部插件。
- **进程与存储**。WebView 通过异步命令访问原生标签、凭据、更新和 sidecar，本地 Go 用回环 HTTP，远端直连配置的服务器。普通聊天流不经逐 token Tauri invoke。`backend/internal/app/app.go:404,584-588,720-772` 组装仓库、后台服务和退出清理。`backend/internal/application/conversation/service_message_completion.go:98,130,325` 涉及完成/中断落库，`backend/internal/application/conversation/service_trace.go:61-66,550-570,983-1059` 有轨迹增量阈值、约 80 ms 刷新、允许中间持久化时的 2 秒间隔及终态强刷。没有证据表明每个 token 写完整会话。Go SQL、Redis 等待和 Rust 文件写入需要与 Web 主线程任务分别测量。

# 3. 性能问题总表

| 问题编号 | 严重程度 | 证据等级 | 涉及功能 | 问题描述 | 根因 | 文件位置 | 修复难度 | 修复风险 | 验证状态 | 修复状态 |
|---|---|---|---|---|---|---|---|---|---|---|
| PERF-001 | P0 | A | 代码高亮 | 单行 JS 可冻结页面 | 同步语法匹配 | `shared/components/markdown/streamdown-render.tsx:516` | 高 | 中 | CPU 对照 | 已验证 |
| PERF-002 | P1 | A | 历史挂载 | 长分支一次挂载过重 | 无窗口化 | `features/chat/components/sections/chat-area.tsx:703` | 高 | 高 | 至 1000 行 | 暂缓修复 |
| PERF-003 | P1 | A | 开始、停止生成 | 整列消息执行渲染 | busy 逐行失效 | `features/chat/components/sections/chat-area.tsx:481` | 中 | 中 | 独立切换 | 已验证 |
| PERF-004 | P2 | A | 输入、反馈、流刷新 | 未变行仍重复组装 | 父级遍历与格式化 | `features/chat/components/sections/chat-area.tsx:714` | 中 | 中 | 父级模拟 | 已验证 |
| PERF-005 | P2 | A | Artifact | 改末条仍全量抽取 | 按数组重算 | `features/chat/model/chat-artifacts.ts:238` | 中 | 中 | 函数基准 | 已验证 |
| PERF-006 | P2 | A | 流读取 | 大事件跨片重复扫描 | 未保留扫描状态 | `shared/api/conversation.ts:249` | 中 | 高 | 拆帧实验 | 暂缓修复 |
| PERF-007 | P2 | A | 过程详情 | 详情长期累积、通知全体 | 模块缓存无淘汰 | `features/chat/model/message-trace-detail-store.ts:10` | 中 | 中 | GC 回读 | 已验证 |
| PERF-008 | P2 | A | 粘贴 | 复杂 HTML 阻塞 | 同步转换 | `features/chat/utils/markdown-paste.ts:131` | 中 | 中 | 函数基准 | 暂缓修复 |
| PERF-009 | P1 | A | CSV | 稀疏表放大 | 逐行补到最宽列 | `entities/file/components/file-preview/preview-sheet.tsx:309` | 中 | 中 | 计数确认 | 已验证 |
| PERF-010 | P1 | B | 临时与恢复 | 按事件遍历历史 | 未共用文本缓冲 | `features/chat/hooks/use-chat-data.ts:425` | 中 | 高 | E2E-PERF-001 已测回调，待端到端 | 待验证 |
| PERF-011 | P2 | B | 草稿 | 静默后同步全量保存 | 账户单键 | `features/chat/hooks/use-chat-composer-state.ts:179` | 中 | 中 | 待计时 | 待验证 |
| PERF-012 | P2 | B | PDF | 远页也栅格化 | 全页画布 | `entities/file/components/file-preview/preview-pdf.tsx:211` | 高 | 中 | 待测显存 | 待验证 |
| PERF-013 | P2 | B | 全部收藏 | 取全量且重复合并 | 逐页重排前缀 | `entities/conversation/hooks/use-conversation-sidebar-list.ts:212` | 中 | 中 | 待模拟接口 | 已验证 |
| PERF-014 | P2 | B | 侧栏编辑与悬停 | 列表随局部操作重建 | 状态在父级 | `features/shell/components/navigation/nav-recents.tsx:266` | 中 | 中 | 待计时 | 待验证 |
| PERF-015 | P2 | B | 侧栏动效 | 无动画仍测全列表 | 先读取再判断 | `features/shell/hooks/use-shell-sidebar-list-flip.ts:33` | 中 | 中 | 待布局跟踪 | 待验证 |
| PERF-016 | P2 | B | 历史分页 | 尾页偏移、反复计数 | 精确总数与升序跳行 | `backend/internal/infra/persistence/postgres/conversation/repository.go:2379` | 中 | 中 | GO-PERF-007 实库验证 | 已验证（尾页），上翻计数暂缓修复 |
| PERF-017 | P2 | B | 会话搜索 | 未命中时扫描正文 | 任意子串匹配 | `backend/internal/infra/persistence/postgres/conversation/repository.go:191` | 高 | 高 | 仅缩小模型 | 暂缓修复 |
| PERF-018 | P2 | B | 轨迹摘要 | 先读详情再裁剪 | 裁剪太晚 | `backend/internal/transport/http/conversation/handler_message_query.go:228` | 高 | 高 | GO-PERF-002 实测分配 | 已验证（转换），读取投影暂缓修复 |
| PERF-019 | P2 | B | Redis 流 | 事件等待缓存往返 | 串行取消检查和发布 | `backend/internal/infra/cache/redis/conversation_cache.go:1073` | 高 | 高 | 待延迟注入 | 暂缓修复 |
| PERF-020 | P3 | B | 创建分叉 | 深路径长事务 | 按父链串行插入 | `backend/internal/infra/persistence/postgres/conversation/repository_fork.go:95` | 高 | 高 | GO-PERF-005 已测连接等待 | 暂缓修复 |
| PERF-021 | P2 | B | 桌面标签 | 单击可能重复落盘 | 按下与松开均激活 | `apps/desktop/src-tauri/src/tabs.rs:615` | 中 | 高 | 待原生验证 | 待验证 |
| PERF-022 | P2 | B | 桌面缩放 | 隐藏视图反复调整 | 全部 WebView 重排 | `apps/desktop/src-tauri/src/tabs.rs:466` | 中 | 高 | 待原生验证 | 待验证 |
| PERF-023 | P3 | B | 截图上传 | 慢上传延长采集 | 上传结束才释放 | `features/chat/hooks/use-chat-attachments.ts:448` | 低 | 低 | 待慢网验证 | 已验证 |
| PERF-024 | P2 | B | 草稿预览 | 长文编辑反复测量 | 整篇镜像和锚点 | `features/chat/hooks/use-chat-preview-sync.ts:151` | 中 | 中 | 待布局跟踪 | 待验证 |
| PERF-025 | P1 | A | 本轮回复目录 | 大量代码高亮时点击标题掉帧 | 弹层切换全页文字选择样式 | `features/chat/components/sections/chat-response-outline-rail.tsx:698` | 低 | 低 | Chromium 三轮点击 | 已验证 |
| PERF-026 | P1 | A | 本轮回复目录 | 停在边缘标题时持续滚动，长目录掉帧 | 双向跟随触发重复悬停和整份目录更新 | `features/chat/components/sections/chat-response-outline-rail.tsx:166,517` | 中 | 低 | Chromium 正常与降速 | 已验证 |
| PERF-027 | P1 | A | 目录、消息复制、正文悬停 | 带大量代码的回复在悬停和焦点切换时批量替换辅助功能节点 | 分组状态选择器中的通配后代扩大更新范围 | `apps/web/postcss.config.mjs:4`、`scripts/performance-audit.cjs:494` | 低 | 中 | WPR 定位事件路径，Chromium 147 和 Edge 159 验证节点变化 | 已修复待验证 |

# 4. 每个问题的详细分析

每项依次给出触发与复现、源码机制与量级、证据边界、首选与备选方案及验收。未标明具体时间的 B 项均未进行产品运行计时。复现使用合成数据，避免在真实账户做压力测试。

## PERF-001　单行 JavaScript 高亮冻结界面 · P0 / A

**触发与复现**　运行 `--lines`。在 10 行会话中预热代码插件，末条依次展示 1000、2000、4000 个 a，分别用裸文本、无语言围栏、JS 围栏。再用 `--stream` 测尚未闭合的 JS 围栏。用户可能在打开历史、生成途中或预览相同内容时无法滚动、输入或点停止。仅该样本和组件已证实，不能推广到每种语言或所有长代码。

**源码链**　`features/chat/components/sections/chat-area.tsx:429-450` → ChatMessageBot → `shared/components/markdown/streamdown-render.tsx:452-475,515-518,569-580,744-780,860-881` 的 StreamdownRender → `plugins.code = code` → Streamdown 的 `mode={streaming ? "streaming" : "static"}` 及 Shiki 主题。`shared/components/markdown/streamdown-components.tsx:320,508-553` 区分无语言代码。浏览器采样栈显示 `tokenizeLine2 → _tokenize → … → findNextMatchSync`，同一热点随内容修改再次执行。动态 import 只推迟插件加载，高亮计算仍可占用主线程。

**证据**　JS 2000/4000 字符最长任务 140/539 ms，热点自采样 90/352，另两类对照均无 >50 ms 任务。4000 字符首次布局效应仅 3.7 ms，随后帧仍会迟到。流式 1500/2000 字符为 84/144 ms。该样本翻倍近四倍，符合局部近二次增长，不能推成解析器通用复杂度。至少保留输入和 token 输出，工作空间未定量。早期 Profiling 极端样本另见第 6.2 节。

**修复与验证**　中风险。优先将高亮计算移到可终止 Worker，主线程先呈现完整、正确转义的源文，按消息版本替换为等价高亮，过期任务丢弃并能真正终止。备选使用支持行级预算及增量状态的高亮器，保留跨行语法、明暗主题与最终高亮。不要截断、拆坏语法或只延时调用。用短样本、常规程序、未闭合围栏、代码复制、下载、取消、切会话复测，确认高亮期间可操作且没有旧结果覆盖。

## PERF-002　已加载分支全量挂载 · P1 / A

**触发与复现**　默认脚本依次给 ChatArea 10/30/100/500/1000 条交替角色短消息，观察挂载和滚动。产品默认只取 30 条，风险集中在大量上翻后、较长临时会话及大分支重新挂载时。单次头插 30 条不能直接套用完整重挂耗时。

**源码链**　`features/chat/components/app-chat-area.tsx:505-526,885-896` 的 onScroll 检查顶部和在途请求 → useChatData 合并旧页 → useChatBranchState → `features/chat/components/sections/chat-area.tsx:275,690-724,842` 的 `messages.map` → ChatMessageRow → 用户/助手组件与 Markdown。`features/chat/components/message/message-user.tsx:114-137` 折叠仍测行高、scrollHeight 和观察尺寸。限制可见高度不会自动释放行树。随 N 增长，挂载至少 O(N)，空间随 DOM、内容与组件数增长，富文本还有独立解析费用。

**证据**　500 条实际存在 500 行和 35789 个页面元素，最长任务 1148 ms，1000 条 71539 个元素、2339 ms。30 步脚本滚动到 500 条才出现 3 个 >25 ms 帧间隔，未见逐帧重挂历史行。不能把全部挂载时间归给布局。

**修复与验证**　高风险。先试按消息块分段、保留测量高度及可视锚点的动态窗口，锁定编辑、聚焦、正在流式更新和选中范围。备选先对稳定远端组做可见性隔离并实测，不能据此宣称释放 DOM。验收向上插页、返回底部、跨行选择、浏览器查找、定位、图片晚加载、变宽、无障碍、截图完整性，统计实际挂载行和首屏长任务。

## PERF-003　生成开关让每一行失效 · P1 / A

**触发与复现**　`--repeat` 固定相同消息和回调，仅变更 busy，再同时切换尾条 streaming。实际发送、重试、重新生成、停止或完成使 generating 变更时可能感觉按钮和正文一起停顿。

**源码链**　`features/chat/components/app-chat-area.tsx:728,894` 的 composerSending → `features/chat/components/sections/chat-area.tsx:406-431,479-512,724` 逐行传 `busy={busy}`，比较器要求 `previous.busy === next.busy`。用户分支未把 busy 传给 ChatMessageUser。助手分支 `features/chat/components/message/message-bot.tsx:377,394,509` 和 `features/chat/components/message/message-meta.tsx:1097-1103` 的 AssistantMessageMeta 确实依赖它限制保存、编辑、继续和删除。一次切换 O(N) 行函数与操作控件更新，产生对应临时元素，区别于普通尾条追加。

**证据**　100 条三轮仅置忙都运行 100 行、归一化 0 次，最长任务中位 86 ms。500 条仅置忙和复位分别 367/385 ms。同步改变尾条时只有 1 次归一化，但仍执行 500 行。没有证据支持“全部 Markdown 重解析”。

**修复与验证**　中风险。用户行只接收恒定的有效忙状态，助手正文与依赖忙状态的操作区分开。备选在操作控件内选择订阅，并对实际执行再次检查。禁止直接从比较器删掉 busy 让历史操作保持可用。检查请求并发、键盘保存、停止后恢复、失败、临时会话及删除保护，期望未变用户正文执行次数归零。

## PERF-004　输入和局部反馈仍要遍历历史 · P2 / A

**触发与复现**　同一父组件中模拟受控输入，稳定消息引用连续写 5 次。产品链为 `features/chat/components/sections/chat-input.tsx:1046` → `features/chat/hooks/use-chat-mention-menu.ts:1583-1594` 的 handleMentionChange → `features/chat/components/app-chat-area.tsx:253,802,885,963` 的 setDraft → `features/chat/hooks/use-chat-composer-state.ts:427-437` → AppChatArea 渲染。点赞另经 `features/chat/hooks/use-chat-message-feedback.ts:20-23,49-62` 的 `messages.find` 与 setOverrides 回到 ChatArea。

**机制与证据**　`features/chat/components/sections/chat-area.tsx:176-198,514,597-623,703-726` 在行比较之前创建元素，`formatScreenshotMessageTimestamp` 解析时间、补零并翻译。`features/chat/model/chat-message-render.ts:152` 比较内容与附属数据。父级每次 O(N) 遍历及临时元素，数组变更时还更新 ID 集合和 `features/chat/components/sections/chat-message-position-rail.tsx:165-212` 的轮次预览。500 条模拟输入首个 layout effect 中位 4.3 ms，无长任务、无行重跑。10 次流更新访问 5000 行。A 仅指列表工作量，真实 IME、点赞网络及输入延迟未测，不能断言普通输入已肉眼卡顿。

**修复与验证**　中风险。将历史列表从输入和头部状态中分离，使稳定输入跳过列表组装。备选把时间格式化下沉到行，仅在时间、语言、截图依赖变化时计算。校验受控值、中文合成、切分支、点赞回滚、预填和截图日期，分别观察 visit、row 和输入到下一帧。

## PERF-005　尾条变化重扫全部 Artifact 候选 · P2 / A

**触发与复现**　在历史助手回答加入多行 HTML 围栏，默认脚本 artifacts 组对 10 至 3000 条执行原函数。长会话流刷新时会反复消耗脚本预算，即使预览没打开。

**源码链**　`features/chat/hooks/use-chat-branch-state.ts:265-295` → `features/chat/model/chat-thread.ts:316,327-330,373-428` 的 buildVisibleMessages 构建 children，并通过 reconcileBranchSelections 再建一次索引。`features/chat/components/app-chat-area.tsx:688-696` 的 displayMessages → `features/chat/hooks/use-chat-artifacts.ts:119-121` 的 `useMemo(..., [messages])` → `features/chat/model/chat-artifacts.ts:155-239` 的 extractArtifactsFromMessages 对全部助手 flatMap，逐一 `content.split(/\r?\n/)`、扫描围栏并拼接代码。分支索引另有 O(M) 开销，未计入抽取时间。

**证据**　每条约 930 字符、半数助手，500/1000/3000 条原函数中位 1.8/4.2/11.8 ms。每次至少遍历 N 行和助手文本，典型 O(N+S)，空间含分行临时对象与产物。固定块增长时，仅反复扫描末条各前缀就可累计到二次量级。没有证明每个 token 都触发一次。

**修复与验证**　中风险。复用未变消息的解析结果，按稳定 ID、内容、流状态和元数据失效，离开作用域回收。备选仅在消息变动时维护产物索引并复用分支 children。验空内容、同 ID 编辑、未闭合转闭合、版本切换、下载、临时会话及淘汰后重开，监控实际处理字节。

## PERF-006　分片 JSON 残段被反复扫描 · P2 / A

**触发与复现**　`--stream` 用真实 extractJSONDocuments 对同一个 100027 字符 JSON 文档分片。大快照、工具结果或大事件被拆成许多小块时，流消费可能落后。完整的小事件不具备该放大条件。

**源码链与证据**　`shared/api/conversation.ts:249-315,1318-1368` 的 readConversationStream 每次 `buffer += decoder.decode(...)`，调用 extractJSONDocuments，循环从 0 开始，未闭合则返回 `source.slice(startIndex)`。单文档 L、块长 b，累计扫描约 O(L²/b + L)，保留 O(L) 残段。整块与 256 字符分片的累计扫描分别为 100027、19618747 字符，中位 0.6、33.4 ms。只测拆帧，实际读取有异步间隔，不能视为连续阻塞 33.4 ms。JSON.parse 在完整文档后执行。

**修复与验证**　高风险。跨 read 保留偏移、深度、字符串及转义状态，消费已完成前缀后修正游标。备选在协议兼容前提下使用显式帧边界。逐字节断开 UTF-8、转义、引号、嵌套、粘包、异常尾包、取消及重连，逐项比对事件顺序与终态，确保扫描随字节近线性。

## PERF-007　轨迹详情无限期保留且通知所有订阅者 · P2 / A

**触发与复现**　一个 WebView 中反复展开不同的摘要轨迹。`features/chat/components/message/message-bot.tsx:259-260,426` → `features/chat/components/message/message-agent-trace.tsx:467-477` 的 MessageAgentTrace 在展开且缺详情时调用 onLoadDetail → `features/chat/hooks/use-chat-message-trace-detail.ts:19-50` 的 loadDetail 写 loading、请求详情、写 loaded/failed → `features/chat/model/message-trace-detail-store.ts:10-28` 的 `details.set(messagePublicID, detail)` 和 `for (const listener of listeners)`。退订只删 listener，完成数据设计为跨列表重载留存，没有容量、字节或时间上限。

**证据**　`--store` 使用原模块，每条 4096 字符，500 个 ID 强制 GC 后仍可读 500 个，堆从 9997692 到 12158236 字节。100 订阅、500 条各两次写入，共 100000 次回调，全部退订后再次写入为 0 次。每次通知 O(订阅数)，长期空间 O(不同详情总量)。React 快照相同可跳过渲染。确认的是强引用缓存增长，未证明监听器泄漏、持续掉帧或自然 GC 停顿。

**修复与验证**　中风险。按账户与服务器划分，设置条目和字节预算，保护进行中和正展示项，按 ID 通知。备选会话退出清理冷项并取消或忽略迟到结果。测连续展开、回访命中、登出、并发去重、失败重试和淘汰再加载，检查 GC 后保留曲线平台。

## PERF-008　大段富文本粘贴的同步转换 · P2 / A

**触发与复现**　默认脚本 DataTransfer 提供相同 plain 文本，每 10 字符增加一对 strong 标签。`features/chat/components/sections/chat-input.tsx:180-181,1051-1086` 的 onPaste → `features/chat/utils/markdown-paste.ts:124-186` 的 resolveClipboardMarkdownPaste → resolveRichTextMarkdownPaste → `DOMParser`、`turndownService.turndown(body)`、多次归一化与换行检查 → formatClipboardMarkdownPaste → 更新草稿。VSCode、自有代码 MIME 和无 HTML 有分支。2000 字纯文本转文件逻辑不能避免先处理富文本。

**证据**　5 万和 10 万字符转换中位 22.6、70.2 ms，普通文本同函数接近计时分辨率。至少随 HTML 长度、节点和输出增长，同时占有输入、临时 DOM 与多份字符串。未计浏览器粘贴、选区恢复、上传或真实编辑器渲染。

**修复与验证**　中风险。先按 MIME 和输入体积预检，较大工作保留原文与光标快照，以可取消任务转换，提交前检查草稿版本。备选显式让用户选择保留格式或作为附件，保留现有小文本语义。验中文、表格、富链接、代码、换行、撤销和转换中继续打字。

## PERF-009　CSV 稀疏数据膨胀成矩形 DOM · P1 / A

**触发与复现**　默认脚本把首行 20 列、后续每行 1 列的合成 CSV 经 Blob URL 交给 PreviewSheet。`entities/file/lib/file-display.ts:273-274` → `entities/file/hooks/use-file-preview-dialog.ts:63-74` → `entities/file/components/file-preview/preview-dialog.tsx:160-161` → `entities/file/components/file-preview/preview-sheet.tsx:40-86,127-158,192-218,305-325`。读完文本后同步 parseDelimitedRows，检查取消在解析后。reduce 取最宽 C，`activeRows.map` 内每行 `Array.from({ length: Math.max(columnCount, 1) })`，随后还测内容宽高。

**证据**　10/100/300 行分别生成 200/2000/6000 个 td。300 行只有 319 个字段，测到约 18.8 倍放大。解析 O(L)，元素数与构造内存 Θ(R×C)，单行极宽且其余极窄时可相对输入呈二次增长。没有运行超大表或证明崩溃。

**修复与验证**　中风险。短行末端一个 colSpan 补位，保留空列语义。备选行列窗口化、分块解析并支持取消。检查引号内逗号和换行、空值、首行宽表、滚动与缩放对齐、原件下载、关闭后资源，记录 td 数和首次可操作时间。

## PERF-010　临时会话与恢复流按事件投影消息 · P1 / B

**触发与复现**　用同一假上游分别发送普通、临时、断线恢复的 1000 个小 delta，逐步加载 30/100/500 行。小事件密集时可能拖慢停止、输入和跟随滚动。

**源码链**　`shared/api/conversation.ts:361` → `features/chat/hooks/use-chat-temporary-runtime.ts:230,271-281,497-505,764` 的 useChatTemporaryRuntime 在 onDelta 累加文本，updateMessage 用 `messagesRef.current.map`，replaceMessages 后又映射 areaMessages。恢复分支 `features/chat/hooks/use-chat-data.ts:401-440` 的 onDelta 更新 resumedTextByRun，在 updateResumeState 内 `prev.messages.map`，快照、轨迹也会更新。普通链 `features/chat/hooks/use-chat-submit-stream.ts:116`、`features/chat/hooks/use-chat-run-stream.ts:177-188` 有共享缓冲。E 个事件上限 O(E×M) 行访问，单轮 O(M) 引用数组，未见深拷贝所有消息。React 合批会影响实际执行/提交数，脚本尾条模拟没有调用这两套 Hook。

**修复与验证**　高风险。按 run 共用增量合并与终态 flush，快照覆盖旧增量。备选仅维护待完成记录、在读取时投影。测撤销、重连、乱序、重复、临时重试、审核拦截和切换会话，核对逐字一致、首字延迟、最后一段不丢和后台运行隔离。

## PERF-011　单条草稿更新重写账户集合 · P2 / B

**触发与复现**　登录、非临时且开启草稿，合成 1/10/50 条各 1k 至 50k 字草稿，键入后停顿 300 ms 或切换。`features/chat/components/app-chat-area.tsx:253-257` → `features/chat/hooks/use-chat-composer-state.ts:12-14,53-75,119-202,227-240,296-355,391-423` 的 useChatComposerState → writeEntry → writeComposerStore。250 ms 静默、切换或卸载时过滤 30 天，解析时间、排序、保留 50 条，执行 `localStorage.setItem(storageKey, JSON.stringify(boundedStore))`。仅存草稿和附件元数据，非逐键写 SQL。

**影响与修复**　D 条、S 总字节，O(D log D + S) 和 O(S) 序列化暂存，有上限但大草稿可能在停顿或离开时阻塞。中风险。先跳过无语义变更写入，备选分会话键加小索引并兼容迁移。测同步耗时、写次数、清空、配额失败、跨标签、登录切换和重启恢复。未测量。

## PERF-012　PDF 全页绘制与缩放重绘 · P2 / B

**触发与复现**　用独立 5/20/50 页 PDF 在 DPR 1、2 下打开，调整窗口和缩放。`entities/file/components/file-preview/preview-dialog.tsx:71-72,155` → `entities/file/components/file-preview/preview-pdf.tsx:24-29,58,100-135,154-205,211-299,380-391` 的 PreviewPdf → fetch、arrayBuffer、getDocument → 按 numPages 创建 canvas，逐页 await getPage 与 `page.render`，宽度和 zoom 变更重新启动。已有 Worker、abort、cancel、cleanup 和 destroy。异步逐页执行也会占用屏外画布。

**影响与修复**　像素预算约 O(P×W×H×zoom²×DPR²)。按最终 CSS 800×1130、DPR 2、RGBA 估算每页 13.8 MiB，50 页约 690 MiB，实际分配及 GPU 回收未测。中风险。优先渲染可见和邻页，保留高度并回收冷画布，备选仅让最后一次尺寸生效、按优先级排队。验文字清晰度、缩放范围 0.5–1、滚动锚点、全屏和关闭内存。

## PERF-013　全部收藏逐页重复合并 · P2 / B

**触发与复现**　模拟 100/1000/3000 条收藏，打开全部、关闭再打开并搜索。`features/shell/components/navigation/nav-starred.tsx:62,121-178,402-407` 的 NavStarred 平时显示 5 条，缓存窗口 8 条。更多时 loadAllStarred → `entities/conversation/hooks/use-conversation-sidebar-list.ts:48-52,198-222,870-876` 的 fetchAllStarred 每 100 条串行，`items = mergeUniqueByPublicID(items, pageItems, sortByStarredAtDesc)` → `entities/conversation/model/conversation-list.ts:23-49` 重建 Map、数组和日期比较，最后再排序。关闭用 cancelled 忽略结果，未见中止整条请求链。`features/shell/model/navigation-search.ts:28-90` 对已取回集合过滤分组。

**影响与修复**　K 页 U 条唯一数据，前缀复制约 Θ(UK)，比较排序常规上界 O(UK log U)，峰值 O(U)，可能延迟弹窗和搜索。中风险。单 Map 累加末次排序、传递 AbortSignal 并在页间退出。备选分页显示与服务端搜索。验重复 publicID、排序、关闭后请求数、重开竞态和离线失败。未测量。

## PERF-014　侧栏重命名与悬停扩大更新范围 · P2 / B

**触发与复现**　加载 50/500 条最近会话、多组项目，输入 20 个字并跨组移动指针。`features/shell/components/navigation/sidebar-conversation-item.tsx:111,135-162` 的 `onRenameValueChange(event.target.value)` → `features/shell/components/navigation/nav-recents.tsx:55,88,118-126,187-203,259-308` 的 NavRecents 更新 renameValue，再生成分组内行和菜单配置。`features/shell/components/navigation/nav-projects.tsx:386,433-435,741-760,800-824,904-941` 的 NavProjects 也将项目悬停状态提到列表，遍历项目及已载 items。

**影响与修复**　分组有缓存，工作限已加载的 R 条或 P 项目和其会话，O(R) 或 O(P+R) 元素/检查，未证明每行提交。中风险。编辑草稿下沉行内，hover 优先 CSS 或局部状态，备选稳定行输入边界。用 Profiler 验自耗时和未编辑行，覆盖 Enter、Esc、失焦、自动标题、项目拖动和菜单焦点。未测量。

## PERF-015　侧栏动画关闭时仍取行坐标 · P2 / B

**触发与复现**　普通分页、删除、收藏往返，跟踪未开动效和开动效两种情况。`entities/conversation/hooks/use-conversation-sidebar-list.ts:448-463` → `features/shell/components/navigation/nav-recents.tsx:187-209,240,259-271` 的 ID 签名变更 → `features/shell/hooks/use-shell-sidebar-list-flip.ts:11-36,67-68` 的 useShellSidebarListFlip 在 useLayoutEffect 中先 querySelectorAll 并 `nextRects.set(key, node.getBoundingClientRect())`，再判断 enabled。为动画保存上一帧有功能目的。

**影响与修复**　R 个已挂行每轮 O(R) 布局读取和存储，逐页累加。集中读后再写，不能认定每行强制回流。中风险。在转移前记录可视行基准，提交后测可能移动者，备选按容器与变更范围缩小集合。验首次动效、取消、减少动态效果及滚动中收藏，测几何读取数和 Layout 时长。未测量。

## PERF-016　尾页大偏移与上翻重复计数 · P2 / B

**触发与复现**　隔离测试库导入一个长会话，取 tail 再连续上翻。`features/chat/hooks/use-chat-data.ts:119-124,219-223` → `Go/transport/http/conversation/handler_message_query.go:164,194-200` 的 ListMessages → `Go/application/conversation/service_conversation.go:184-200,304` → `Go/infra/persistence/postgres/conversation/repository.go:1464-1487,2357-2381`。ListRecentMessages 先 Count 再 `Order("id ASC").Offset(offset)`，ListMessagesBeforeID 已用 `id < ?` 倒序限制，但仍 Count。`Go/infra/persistence/models/chat.go:113-118` 有会话等索引。

**影响与修复**　总数 H、K 页，尾页跳过约 H−30，精确计数可累计 O(KH) 索引访问，返回每页 O(30)。第 6 节只测等价简表，未测真实 ORM、磁盘或接口。中风险。先 DESC LIMIT 再反转，保留 total 兼容，备选为新客户端返回 limit+1 的 hasMore 或维护准确计数。验软删、并发增删、边界、翻页顺序、无重漏和 EXPLAIN。

## PERF-017　会话子串搜索最坏检查大量正文 · P2 / B

**触发与复现**　搜索常见词、罕见词和无命中中文。`features/shell/hooks/use-shell-navigation-search.ts:22,111-166,192` 已有 250 ms 防抖和取消 → `shared/api/conversation.ts:486` → `Go/application/conversation/service_conversation.go:128-157` 的 SearchConversations 使用 limit+1 → `Go/infra/persistence/postgres/conversation/repository.go:160-245` 的 ListConversationsForSearch、applyConversationSearchFilter 将元数据与项目、正文 EXISTS 合并，`LOWER(messages.content) LIKE ? ESCAPE '!'`，两侧通配。

**影响与修复**　按用户、角色、会话和软删过滤，有机会早停。普通会话索引不能直接定位任意中间子串，未命中可能检查合格正文总字节 S，另有大小写转换暂存。简表验证趋势，真实计划未测。高风险。先按引擎采样，备选 PostgreSQL 三元组或 SQLite 可用的候选索引，再用原条件精筛及短词回退。对比一致性、权限、中文、标点、转义、删除同步和写放大。

## PERF-018　折叠轨迹先读详情再摘要 · P2 / B

**触发与复现**　固定尾页 30 条，提高每条思考、工具数与 JSON 长度。`Go/application/conversation/service_conversation.go:193-200,304` → `Go/application/conversation/service_message_hydration.go:47-146` 的 hydrateMessageProcessTraces → `Go/infra/persistence/postgres/conversation/repository.go:1662,1715-1733,1866-1878,1918-1930` 批量读取轨迹和事件详情含正文与限长 JSON → `Go/transport/http/conversation/handler_message_query.go:227-228` → `Go/application/conversation/message_trace_summary.go:23-54,85-128` 的 SummarizeMessageProcessTraces、slimToolTracePayload、truncateTraceRunes 执行 `runes := []rune(value)`、解码再编码。

**影响与修复**　批量 IN 已避免逐条查，成功助手返回已裁剪。DB 到 Go 仍按读入的轨迹字节分配、处理，约 O(S)，可能延长首屏等待。高风险。先按字符前缀停止扫描，备选独立摘要投影或写入摘要，保留失败和未完成详情。验 SQL 读字节、Go 分配、首字节和展开一致性，包括多字节截断及来源。未测量。

## PERF-019　Redis 模式下事件写出等待缓存 · P2 / B

**触发与复现**　假上游固定全文，改变分块和测试缓存往返延迟。`Go/application/conversation/service_message_send_generation.go:229-248,315-324` 的 generationCall.handleStreamEvent → `Go/application/conversation/generation_stream.go:204-205,547-556` 的 isCanceled → `Go/infra/cache/redis/conversation_cache.go:1024-1032` 的 Exists。可见事件再经 `Go/transport/http/conversation/handler_message_send.go:352-394` 的 flushStreamEvent → PublishMessageGenerationEvent → `Go/application/conversation/generation_stream.go:559-594,625-634` → `Go/infra/cache/redis/conversation_cache.go:87-154,1073-1095` 等待脚本追加回放，再向 HTTP 写出。

**影响与修复**　E 次检查、D 次发布约 O(E+D) 缓存操作，另有消息编码，延迟会体现在到达间隔。本地内存无该网络往返。高风险。先分别计时，考虑普通正文在租约脚本中合并取消检查，备选按受控小批发布。保留副作用前取消、首字、序号、终态和重放语义。验断线、停止、租约过期、慢消费者和重复事件。未测量。

## PERF-020　创建分叉在事务内逐条插入 · P3 / B

**触发与复现**　从 10/500/2000 层测试路径创建新会话。`features/chat/hooks/use-chat-message-actions.ts:176-198` 的 onForkMessage → `shared/api/conversation.ts:1235` → `Go/transport/http/conversation/handler_conversation.go:638-651` → `Go/application/conversation/service_fork.go:14-20,57,109` 的 ForkConversationFromMessage → `Go/infra/persistence/postgres/conversation/repository.go:2230-2245` 递归查祖先，最多 2000 → `Go/infra/persistence/postgres/conversation/repository_fork.go:27,54-107,198` 的 CreateForkedConversation 在锁与事务内依赖父 ID 逐条 `tx.Create(&entity)`，轨迹已有批次。

**影响与修复**　D 层约 D 条串行插入及 O(D) 映射，大事务可能拖累其他请求。切版本没有这条写入链。高风险。先用预备语句评估，备选分批插入再映射父键，保持原子性。测查询数、持锁、并行读取、失败回滚、轨迹、附件和父链。未测量。

## PERF-021　桌面普通单击可触发两次激活与持久化 · P2 / B

**触发与复现**　1/10/30 个标签下对同一标签按下并松开左键，包含已激活目标。`features/desktop/components/tab-strip.tsx:42-61,213-220` 的 TabItem 分别 `activateTab(tab.id, false)` 与 true → `shared/platform/desktop-shell.ts:91-92` 异步 invoke → `apps/desktop/src-tauri/src/tabs.rs:745-750,615-654` 的 tabs_activate、activate 遍历标签及已建视图并按需聚焦 → 同文件 `:527-549` 的 changed → persist 序列化元数据、`fs::write`、rename 并向标签条发快照。按下不聚焦为拖动保留行为。

**影响与修复**　两条路径均成功可各写一次，O(T+V+元数据字节) 每次，前端快照 `ids.map(...find...)` 最坏 O(T²)。不等于同步 JS IPC。高风险。已物化且活跃时只补焦点，备选快照未变不广播/持久化，写入按版本串行。测命令、写次数、焦点、拖放、关闭、重启顺序与多窗口隔离。未测量。

## PERF-022　窗口变更同步调整隐藏 WebView · P2 / B

**触发与复现**　依次物化 1/5/10 个内容标签，在回收前快速缩放、最大化、还原与跨屏。`apps/desktop/src-tauri/src/tabs.rs:242-246,466-476` 的 WindowEvent::Resized → relayout 遍历 `window.webviews()`，逐个 set_position 和 set_size。`:34-35,256-275,319-343` 有按需创建与隐藏满 30 分钟后的周期回收。

**影响与修复**　R 次窗口事件、V 个已建内容视图，约 2R(V+1) 次几何命令含 chrome。只有已物化视图参与，原生排队与帧损失未测。高风险。先跳过相同几何，备选只调整壳和活动页，显示前补齐隐藏页。验 DPI、焦点、切回首帧、最小化、拖动、回收与恢复。

## PERF-023　截图上传期间延长屏幕轨道占用 · P3 / B

**触发与复现**　用本地假采集流和可控制的上传 Promise。`features/chat/components/sections/chat-input.tsx:636-638` → `features/chat/hooks/use-chat-attachments.ts:436-457` 的 onCaptureScreenshot → `features/chat/utils/browser-media.ts:8-11,40-49` 的 captureScreenshotFile 解绑 video → `await onUploadFiles` 返回后 finally 才 `track.stop()`。上传持续多久，可能额外持有多久。已有 finally，未证实永久泄漏或具体资源消耗。

**修复与验证**　低风险。取得独立 PNG 后就在采集范围内 finally 停止所有轨道，再上传。备选由采集函数明确拥有并释放流。断言上传未完成时 readyState 已 ended，验权限拒绝、取消、失败重试和附件完整性。

## PERF-024　同步预览反复构造全文镜像 · P2 / B

**触发与复现**　将 1k/10k/50k 字多段 Markdown 放入编辑器，预览开关各输入、换行和变宽。`features/chat/components/sections/chat-input.tsx:332-338,793-808` → StreamdownRender 带 sourcePositions → `features/chat/hooks/use-chat-preview-sync.ts:61-91,94-180,241-273,319-330,343-379` 的 useChatPreviewSync 在刷新时 collectMarkdownPreviewAnchors，collectMarkdownSourceAnchors 创建 textarea 镜像、读样式与坐标并移除。

**影响与修复**　约 O(L+A log A) 处理加浏览器布局，A 为锚点数，临时空间约 O(L+A)。按帧合并且有清理，不代表每个 scroll 都重建。中风险。复用未变行偏移，仅在字体、宽度和内容变化时更新受影响锚点，备选可视区邻域按需测量。验双向定位、代码长行、IME、图片加载、字体切换与关闭后观察器。未测量。

# 5. 共性性能问题分析

## 5.1 从复制修复反查

基线提交 `34fe6b5c` 已把 useCopyAction 从行级职责移到 `features/chat/components/message/message-meta.tsx:278-307,459,1160` 的 MessageCopyButton。`features/chat/components/sections/chat-area.tsx:396-405` 在点击时才取 item.content 或调用 `shared/components/markdown/ui-blocks/message-text.ts:12` 的 messageUIBlocksText 读取交互块当前状态。`shared/components/copy-action.tsx:34-86` 负责 pending、成功、Toast、约 1500 ms 复位，`shared/lib/clipboard.ts:3-37` 优先异步剪贴板，兼容路径有 DOM/execCommand。成功勾从 `components/animate-ui/icons/check.tsx:23` 的路径动效改成 `styles/chat-typography.css:17-34` 的 600 ms 双层 transform 和透明度。

**原问题的证据范围**。前一轮记录的 250 条、4 倍 CPU 限速、5 次中位数，消息行执行 3→0，累计 Layout 76.77→12.56 ms，>25 ms 帧间隔数 19→1，图标 DOM 变化 39.6→18.6 ms。同时图标后帧 43.9→47.4 ms、样式重算 24.33→36.50 ms。这里引用前轮对照，未在本轮重建旧版本，未把多项同时修改的收益拆成独立因果比例。证据支持局部反馈曾带动消息行执行，成功动效伴随持续帧压力。没有证据支持复制会重算所有历史 Markdown、写入整会话或同步 IPC。本轮仅复验新路径和模拟剪贴板。

| 相似模式 | 实际边界与判定 |
|---|---|
| 内联代码与公式 | `shared/components/markdown/use-markdown-copy.ts:140-188,228-290` 在 StreamdownRender 内调用 useCopyAction。局部状态可能重新进入该实例，归一化和分段有依赖缓存，标注 effect 受内容、插件等依赖约束。没有实测全段重解析，暂作 C 观察。 |
| 代码块、外链及工具 | `shared/components/markdown/streamdown-components.tsx:362-410,420-436` 用 CopyActionButton。`features/chat/components/message/message-agent-tool-step.tsx:606`、`features/chat/components/message/message-upstream-debug.tsx:69`、`features/chat/components/message/message-bot.tsx:595` 各持有复制反馈，边界局部。 |
| 管理页和动态组件 | `features/admin/components/sections/billing/billing-redemption.tsx:88,139,443-468,798-815` 批量复制 Hook 位于上层，明细用虚拟行与独立按钮。`shared/components/markdown/ui-blocks/live/live-controls.tsx:214` 也复用 Hook。需实测组件执行数，不能仅因共享 Hook 认定故障。 |
| 其余按钮和动画 | 悬停、Tooltip、Toast、语音按钮 `features/chat/components/sections/chat-input.tsx:1315-1330` 有动画。现有实验没有把它们定位为全局瓶颈。对比同图标静态/动态、同提示开关和布局范围后再定级。 |

## 5.2 哪些问题可一起解决

**交互更新的范围**。PERF-003、004、014 与旧复制的相似点是小状态变化进入大组件。先隔离真正依赖该状态的操作区、行编辑器及草稿，再稳定历史子树。003 会实际执行旧行，004 常被行比较器挡住。015 属于提交后的几何测量，单靠 memo 无法消除。没有找到一个可解释所有页面卡顿的全局 Store。007 的广播能证实通知放大，但快照未变不等于组件提交。

**重复计算和常驻内容**。002、009、012 可共享可视范围、占位和滚动锚点思路，消息动态高度、二维表、Canvas 必须分别实现。004、005、010 可共用稳定历史、活跃尾条和增量索引，保留结构变化时的完整重建。006 处理的是网络分片，001 处理的是语法匹配，不能靠降低 React 更新频率消除。008、011、024 分别发生在粘贴、停顿保存、双栏预览，对所有输入统一防抖会损害正常交互。

**随时间变化的成本**。007 随不同详情数量增长。002 和 013–015 随已加载列表增长，022 随已物化标签增长且有回收。016–020 更多取决于库规模、轨迹、分块或路径深度。023 与上传时长相关。连续空闲、只切换普通会话或开着软件本身导致持续恶化，当前没有证据。不可把 GC 前波动、在用缓存、延迟回收、泄漏混为一谈。

**架构分界**。先用局部修复处理 003 的用户行、005 的未变文本、013 的重复合并和 023。001 的 Worker、002 的窗口、006/010 的流状态机、016–020 的数据层及 021–022 的原生窗口需要独立设计与回退。每项按功能或测试开关灰度，回退保留原数据、协议和用户可见功能。

# 6. 性能测试结果

## 6.1 环境与口径

Windows 11 专业版，Ryzen 9 9950X，系统可见内存约 47.6 GiB。Node 26.12.1、esbuild 0.25.12、Playwright 1.67.0-alpha-2026-12-17、Chromium headless shell 147.0.7727.15，1280×820，组件容器高 730 px，无 CPU 限速。`scripts/performance-audit.cjs:63,113,229,263,311` 直接打包当前 TSX，NODE_ENV=production，复用本地 `apps/web/out` 三份 CSS 与本地字体。独立上下文拦截请求，数据、剪贴板和输入由脚本生成。未启动完整 Next 路由、Tauri、Go、真实模型或真实数据库。静态 CSS 来自现有导出，未重建确认与 HEAD 逐字一致。生产模式组件不等同正式安装包，也没有开发服务器的热更新开销。

- 默认使用 react-dom/client。入口是实际 ChatArea、主题、国际化和 Toaster，稳定回调和简化的同级受控 input。没有完整 AppChatArea、真实 ChatInput、侧栏或父级 onScroll。在页面执行原函数的基准另计。计数器只在内存构建插入。
- visit 是列表枚举次数，row 是行函数执行次数，normalize 是 StreamdownRender 内容归一化次数，不能当作底层解析器、插件或 React commit 数。fixtureCommit 与 layoutEffect 是测试父组件布局效应计数和距开始的时间，不包含异步完成的所有绘制。两帧是等待两次 rAF 的墙钟代理，包含调度等待。
- PerformanceObserver 统计 **>50 ms** 的主线程任务，rAF 统计 >25 ms 帧间隔，CDP 差值给 Script、Layout、RecalcStyle 的累计时间。窗口含操作后约 120 ms，挂载和富文本约 450 ms，可能含后续回调，不可把不同指标相加。0 个长任务仅表示窗口内未捕获超阈值的任务。帧间隔、图标观察点不等于系统实际呈现。纯函数先跑一次再取 5 次中位，输入统计 5 次，重复交互另做 3 轮，其他单次探索不报 P95。
- 单独的 React Profiling 构建在 100 行首次挂载给出累计 actualDuration 174.3 ms、8 次子树提交、最长任务 1206 ms，明显扰动计时。下表均用普通生产模式，只有显式注明的极端样本及历史数据例外。长任务与 CPU Profile 还可能涵盖高亮库内部工作，不能只看 React 或 CDP ScriptDuration。

## 6.2 规模、动作和高亮

**完整挂载**。交替 user/assistant，每条含短中文和编号。每个规模重开页面后首次挂载，不含下载、登录、DB 或原生冷启动。所有时间单位 ms。

| N | 实际消息行 / 页面元素 | 首次 layoutEffect | 两帧 | 长任务数 / 最长 | 累计布局 / 样式重算 |
|---:|---:|---:|---:|---:|---:|
| 10 | 10 / 754 | 71.5 | 97.3 | 1 / 86 | 11.3 / 12.8 |
| 30 | 30 / 2184 | 57.3 | 107.0 | 1 / 87 | 2.6 / 24.3 |
| 100 | 100 / 7189 | 170.7 | 308.4 | 1 / 255 | 8.1 / 72.6 |
| 500 | 500 / 35789 | 767.3 | 1404.1 | 4 / 1148 | 48.9 / 357.8 |
| 1000 | 1000 / 71539 | 1540.1 | 2856.8 | 5 / 2339 | 101.0 / 682.8 |

1000 条触发停止规则，不做更大 DOM 或该规模后续操作。带 Profiler 的探索更早在 500 条停止。3000 条仅用于纯函数与 SQLite。不同轮次、首次字体、插件加载会波动，小规模差异不宜作趋势判断。

**短文本交互**。置忙和复位只改 busy，开始与结束另改末行 isStreaming。流中每约 50 ms 给末条追加一字，共 10 次。滚动用 30 步逐帧改 scrollTop，不模拟硬件惯性。复制采用按钮 click 和已兑现的 writeText，测到发现图标替换的首个采样帧。

| N | 输入→父布局效应中位 | 置忙/恢复最长任务 | 开始/结束最长任务 | 流中 visit / row / normalize | 滚动 >25 ms 次数 / 最大间隔 | 复制图标帧 |
|---:|---:|---:|---:|---:|---:|---:|
| 10 | 1.2 | 无 / 无 | 无 / 无 | 100 / 10 / 10 | 0 / 16.7 | 18.0 |
| 30 | 1.1 | 无 / 无 | 无 / 无 | 300 / 10 / 10 | 0 / 16.7 | 16.0 |
| 100 | 1.7 | 72 / 81 | 68 / 81 | 1000 / 10 / 10 | 0 / 16.8 | 17.2 |
| 500 | 4.3 | 367 / 385 | 365 / 450 | 5000 / 10 / 10 | 3 / 33.4 | 21.5 |

各规模 5 次输入均为 0 行执行、0 次归一化。首次输入窗口曾计到两次父区执行，后续通常一次。短增量每组 10 次父提交，无长任务，最大帧间隔 16.8 ms。复制每次模拟写 1 次，ChatArea、row、normalize 均 0，无长任务。滚动 10/30/100/500 行累计脚本时间分别 14.1/29.7/73.3/231.1 ms，目录候选 rect 读取 82/82/80/80 次，未呈全行增长。不要把滚动开销全部归给目录或强制回流。

独立 `--repeat` 在 100 条同页做三轮，每轮均含 10 次增量和一次复制，留出复位窗口。置忙最长任务 104/86/70，恢复 90/118/77，开始 85/100/78，结束 135/94/75，中位 86/90/85/94。复制图标 16.9/17.5/16.4，中位 16.9，行执行均 0。脚本没有测试真实剪贴板权限和立即双击。

**单行高亮对照**。`--lines` 和 `--stream` 会预热插件，使用 CDP CPU 采样，保留函数名。单次样本，热点计数为样本数，不能直接换算毫秒。

| 场景 | 字符数 | 最长 >50 ms 任务 | 两帧 | findNextMatchSync 自采样 |
|---|---:|---:|---:|---:|
| 静态 JS | 1000 / 2000 / 4000 | 无 / 140 / 539 | 42.1 / 142.6 / 540.9 | 23 / 90 / 352 |
| 纯文本 / 无语言围栏 | 各 4000 | 均无 | 33.1 / 33.1 | 均未进前三 |
| 流式 JS 未闭合 | 500 / 1000 / 1500 / 2000 | 无 / 无 / 84 / 144 | 33.8 / 45.7 / 86.2 / 146.4 | 6 / 24 / 52 / 90 |

早期一次 **Profiling 构建** 直接给 50000 个连续 a 的单行 JS 围栏，记录 81394 ms 长任务，rAF 最大间隔 81380.1 ms。该次未采 CPU 栈，不能据此声称正式版或真实代码也会停 81 秒。随后只用小样本验证同类输入和高亮热点。最终脚本移除极端场景，常规单行样本 1000，定向最高 4000。**请勿用原始大样本在主窗口复现。**

**其他富文本**。在 10 条列表按顺序替换末条，25 个短 JS 块、10 张各 30 行表格、25 组数学公式、50 组三层列表、8 份混合内容，两帧约 36.3/67.1/52.3/33.5/74.1 ms，最长长任务依次 55/64/无/无/无。每次只执行 1 行。插件首次加载和前项清理可能混入，各组内容量不同，不据此给插件排名。

## 6.3 微基准、资源与数据库

| 合成场景 | 规模 | 结果 |
|---|---|---|
| Clipboard HTML | 100 / 1k / 10k / 50k / 100k 字 | 首次 1.0 / 0.6 / 5.2 / 22.5 / 78.4 ms，后五次中位 0.1 / 0.5 / 3.8 / 22.6 / 70.2 ms |
| 同长度纯文本、parseStreamdownSegments | 以上五档 | 纯文本粘贴判定及简单标题列表分段中位接近 0 ms，受计时分辨率限制，未包含完整 Streamdown 渲染 |
| extractArtifactsFromMessages | 10 / 100 / 500 / 1000 / 3000 条 | 后五次中位 0.1 / 0.4 / 1.8 / 4.2 / 11.8 ms，产生 5 / 50 / 250 / 500 / 1500 项 |
| 单一 JSON 跨片 | 整块 / 4096 / 1024 / 256 字符 | 中位 0.6 / 2.4 / 8.1 / 33.4 ms，仅抽取文档，不含 decode、JSON.parse 和网络 |
| PreviewSheet | 10 / 100 / 300 行，首行 20 列 | 首次观察到目标行后再等一帧 46.2 / 26.3 / 48.3 ms。表格实测放大见 009，未出现单调计时趋势 |
| 独立轨迹 Store，强制 GC | 0 / 10 / 100 / 500 条 | JS 堆字节 9997692 / 10049496 / 10458624 / 12158236。回读 0 / 10 / 100 / 500，含合成内容，未测真实对象大小 |
| 替换 30 行列表，强制 GC | 第 0 / 5 / 10 / 15 / 20 轮 | JS 堆字节 29210712 / 30038744 / 30146588 / 30382332 / 29949836。CDP Nodes 恒 2567，JSEventListeners 恒 764。末行 key 复用，其他 29 行换 key，非完整路由切换 |

**SQLite 对照**。`--sql` 仅用 Node 内置 SQLite 的 `:memory:`、一张简表和 conversation_id 索引。一个会话，每行约 960 字符，查询只投影 ID 或计数。预热后取 5 批每次平均耗时的中位数，miss 每批 3 次，其余每批 100 次，单位 ms。每次校验返回行数和边界。

| H | COUNT | ASC OFFSET | DESC LIMIT 后反转 | LOWER 子串无命中 |
|---:|---:|---:|---:|---:|
| 10 | 0.0009 | 0.0027 | 0.0023 | 0.0135 |
| 100 | 0.0038 | 0.0080 | 0.0064 | 0.1329 |
| 500 | 0.0175 | 0.0217 | 0.0070 | 0.6414 |
| 1000 | 0.0352 | 0.0386 | 0.0065 | 1.2802 |
| 3000 | 0.1117 | 0.1148 | 0.0097 | 3.8742 |

3000 条四个 EXPLAIN QUERY PLAN 都命中 `SEARCH messages USING INDEX by_conversation (conversation_id=?)`。实验说明命中索引后仍有规模差异，且这个数据量下简表查询绝对耗时小。未复刻完整 schema、投影、角色、跨会话 EXISTS、GORM、锁竞争、磁盘、网络或 PostgreSQL，故 016、017 维持 B。

## 6.4 功能核对矩阵

“未见”表示本次所查产品入口不存在独立实现，不能排除宿主菜单或外部扩展。除上表明确实测的部分，以下为源码核查。无异常证据的路径不另编号。

| 范围 | 已核对的操作、保护措施与未覆盖点 |
|---|---|
| A 消息操作 | 整条复制保留普通 Markdown 源，交互块取当前可读状态，代码块、行内代码、公式、Toast、Tooltip、悬停见 5.1。`features/chat/hooks/use-chat-message-actions.ts:57-175,201-251` 重试/重生成/继续、编辑保存单条 updateMessage 后 replaceMessage、删除后 reload、分支选择。`features/chat/components/message/message-user.tsx:76-83,318-353` 编辑和长文折叠为局部状态。思考开合见 007，点赞点踩见 004，分叉见 020。链接确认见 `shared/components/markdown/streamdown-components.tsx:558-665`。 |
| A 功能边界 | `features/chat/components/sections/chat-area.tsx:639-681,772-773` 会话收藏/分享、导出及截图多选。`features/chat/hooks/use-chat-screenshot.ts:58-71,202-212,274-277` 有 DOM 准备及 URL 释放。未见通用批删、独立消息转发/引用/收藏/分享、专用消息右键及独立复制 Markdown 按钮。`features/chat/components/message/message-meta.tsx:1210-1225` 的 Forward 为继续生成，QuickMemoryPin 为记忆操作。`features/chat/components/sections/chat-input.tsx:929-939` 的 TextQuote 为恢复粘贴文本。代码块有最大高度，未见应用层独立折叠开关。 |
| B 输入 | 普通、快速、长文本、代码和富文本粘贴、图片/文件、草稿、预览见 004、008、011、023、024。`features/chat/components/sections/chat-input.tsx:377-420,1030-1108` 有尺寸测量、rAF、ResizeObserver 清理和中文合成保护。提及/命令菜单、模型选择 `features/chat/components/app-chat-area.tsx:239,272,900-906`、快捷发送/停止/排队 `features/chat/hooks/use-chat-message-submit.ts:828-956`。未找到逐键同步 Token 统计或逐键 SQL。焦点切换、真实 IME、连续键入和自动高度未做系统事件计时。 |
| C 流式 | 见第 2 节及 001、003–006、010、018、019。普通流缓冲，思考按 run，工具状态和用量独立更新。结束/中断及复位有处理，未证明每个 token 都重排、持久化、全量高亮或阻塞侧栏。未做真实并发生成、网络重连与错误注入。 |
| D 滚动 | `components/ui/message-scroller.tsx:45-73` 仅激活跟随时观察内容，按底部距离决定是否写 scrollTop 并清理。`features/chat/components/sections/chat-response-outline-rail.tsx:50-69,90-110,285,358,438-475,542-549` 过滤变更、按帧扫描可视候选，跳转读取目标。位置轨预览见 004。测过程序快速滚动，未证明逐行强制回流、Observer 循环或重复挂载。触控板、跳转、上翻锚点、晚到媒体、搜索预览和真实缩放需实机。 |
| E 会话与侧栏 | `entities/conversation/hooks/use-conversation-sidebar-list.ts:448-463,882-920` 最近分页、重命名、删除、收藏和项目。侧栏开合、响应式宽度 `components/ui/sidebar.tsx:145-158,209-211,610-635`。新建、切换、分组、排序、项目拖排、自动标题和收藏见 013–017。`features/shell/hooks/use-shell-search-preview.ts:9-10,42-104,148-174` 有 240 ms 防抖、24 项缓存、取消和版本检查。未见独立聊天置顶、单会话手工拖排、自由拖宽。项目及服务器标签切换和独立工作区概念分开。 |
| F 富文本 | HTML 归一化与 sanitize 配置、代码、表格、公式、列表、链接、图片、SVG、Mermaid、交互块和预览见第 2 节及 001、005、024。`features/chat/components/sections/chat-artifact-svg-preview.tsx:76` 使用 Blob URL。引用块、超长 URL、真实图表布局、交互组件二次更新、复杂 SVG 未作专门计时。安全处理不建议跳过。 |
| G 全局 UI | `features/settings/components/settings-sidebar.tsx:19-20,48` 路由，`features/settings/components/sections/subscription/settings-subscription.tsx:30-39` 图表动态加载。`shared/components/theme-provider.tsx:47-48,111-127`、`features/settings/components/appearance-preferences-provider.tsx:16-30`、`i18n/app-i18n-provider.tsx:59-84` 的主题、字体、语言有合理全局影响。弹窗、菜单、悬停、图标、快捷键、页面切换未确认应用级广播。窗口拖动、最大化、还原及多标签见 021–022，预览全屏见 012。未做 GPU 图层、阴影滤镜、连续弹窗或右键系统菜单测量。 |
| H 文件与附件 | `features/chat/hooks/use-chat-file-drag.ts:86` → `features/chat/hooks/use-chat-attachments.ts:161-230,290-345,368-385,459-477` 上传、移除、取消及回收，`shared/api/file.ts:88-91` 用 FormData。`entities/file/components/file-preview/preview-media.tsx:153-182,517-556` 读尺寸与缩放。`features/chat/model/media-image-preview.ts:3-35,124-163` 单独处理生成图 Base64。普通上传未见统一转码压缩。`shared/hooks/use-image-display-source.ts:33-51`、`shared/lib/markdown-image-source.ts:87-117` 有图片取消/释放路径，`shared/lib/export-download.ts:40` 处理下载。`backend/internal/application/extraction/service.go:366,384` 和 `backend/internal/application/conversation/service_file.go:42-78` 在 Go 处理提取与读取。CSV 实测，PDF、图片缓存、编解码峰值、大文件与慢网未测。 |
| I 生命周期 | `apps/desktop/src-tauri/src/lib.rs:78-107`、`apps/desktop/src-tauri/src/sidecar.rs:59-65,115-146,177-208` 初始化、互斥启动、等待就绪与超时。`features/desktop/components/desktop-bootstrap.tsx:28-62` 和 `shared/platform/desktop-session.ts:19-37` 共享初始化 Promise。`features/desktop/components/desktop-update-notifier.tsx:19,39-41,77-81,117-120` 按发行方式检查更新，4 小时轮询有清理。`features/shell/hooks/use-shell-app-version-check.ts:45-51,77-104` 跳过桌面。数据库初始化、配置、标签恢复、模型目录、主窗口首次可见、托盘最小化、热恢复和退出未作原生实测。 |

**资源专项**。`features/chat/model/upstream-think-store.ts:18-19,137-139,163-165,244` 分离 traces 和订阅，`features/chat/hooks/use-chat-temporary-runtime.ts:259,294` 清理实时轨迹。`features/chat/components/shared/message-process-trace-shared.tsx:233-243` 的 interval 有释放。`backend/internal/infra/cache/memory/generation_stream.go:345-385,448-459` 回放要扫描既有序列，`backend/internal/application/conversation/generation_stream.go:21-27` 有保留策略。主消息传输为 HTTP 流，未在此路径定位长驻 WebSocket，不能由此推断全部插件和 Worker 均无泄漏。重点复测异常断流、后台未挂载终态、跨账户缓存以及并发上传关闭。没有获得完整 Heap Snapshot 支配树、自然 GC 频率与停顿、原生 IPC 排队、Event Timing/INP、真实 Paint/GPU 时长及真实 DB 写入数据。

## 6.5 独立复测与解释

用整理后的同一脚本重新执行默认组、`--lines`、`--stream`、`--store` 与 `--sql`，全部正常退出。第二次静态 JS 2000/4000 字符为 134/525 ms，流式 1500/2000 为 79/137 ms。500 条挂载 1162 ms，开始/结束 358/387 ms，1000 条挂载 2319 ms。10 万字符 HTML 转换中位 59.6 ms。500 个详情仍能全部回读。普通复制仍为 0 行执行且未见 >50 ms 任务。绝对时间会波动，跨轮次一致的现象优先于单个小差值。

# 7. 性能优化路线图

以下是后续实施建议，本轮没有合入这些改动。**先启动 PERF-001 的隔离验证**，同时做第一阶段可独立交付的小改。涉及跨线程、数据格式或原生窗口的改动应分别验收。

| 阶段 | 建议顺序与交付 | 验收与回退 |
|---|---|---|
| 第一阶段 · 快速修复 | 先给 PERF-001 建立固定短样本对照。PERF-003 让未使用 busy 的用户行跳过更新。PERF-004 将截图日期留给真正需要重算的行。PERF-023 在上传前释放轨道。PERF-013 单次合并排序并传递取消。 | 未变用户行无额外执行，截图时间与语言正确，慢上传时采集已结束，收藏无重漏。逐项独立回退。 |
| 第二阶段 · 渲染与状态 | PERF-001 把高亮移出 UI 线程并校验过期结果。PERF-003/004 分离操作区、正文、输入和历史。PERF-005 复用历史解析，PERF-007 限定详情缓存和通知。PERF-008/011/024 拆分粘贴、存储和预览工作。PERF-014/015 局部编辑和按需测量。 | 先用当前基线比较主线程长任务、行计数、字节和 GC 后保留，对比结果与原文、主题、草稿、回滚行为。工作线程异常时保留原文和恢复能力。 |
| 第三阶段 · 流式与规模 | PERF-010 统一增量、快照与终态。PERF-006 改连续拆帧。PERF-002 按块窗口化。PERF-009 优先消除稀疏补齐，再与 PERF-012 各自限制视口外资源。 | 流结果逐字一致、取消无残留、历史锚点稳定，表格和 PDF 原件完整。分别保留旧解码器、非窗口模式作为灰度回退。 |
| 第四阶段 · 数据库、IPC 和架构 | PERF-016 先做兼容尾页，再按真实计划评估 PERF-017/018 搜索和摘要。PERF-019/020 先注入延迟和锁监控。PERF-021/022 在 Windows 多窗口下去重复激活和几何更新。 | 先读计划和记录请求次数，索引、摘要格式、租约脚本与事务分批分别评审。灰度阶段兼容旧读写和旧命令，验证重启恢复，避免一次切换全部路径。 |
| 第五阶段 · 长期监控 | PERF-001–024 建立合成样本和分层门禁，核心为 001–010。补充真实桌面跟踪、后台 1/4/8 小时与跨版本复测。 | 只留匿名计数、分位数、规模与版本。门禁先提示再按稳定基线阻断，失败附最小复现，禁止采集真实正文或密钥。 |

# 8. 性能回归测试建议

## 8.1 现在可以运行的离线测试

脚本 `scripts/performance-audit.cjs` 不注册到应用、启动钩子或 package scripts。仅手动运行，移除该文件不影响产品。浏览器部分要求当前 Web 依赖已安装、`apps/web/out/_next/static` 有导出 CSS，Node 可解析 esbuild 和 Playwright 并已有 Chromium。本次从独立工具目录和本机浏览器缓存显式传入这三项，项目根未直接安装这两个模块。无需全局安装或调整环境变量。若已在 Node 搜索路径和浏览器默认位置可省略三个位置参数。`--sql` 无浏览器依赖。

在仓库根用 PowerShell，先用与项目 engines 一致、支持 node:sqlite 的 Node。本次精确版本见 6.1。下面三个尖括号路径分别代表现有模块目录和可执行文件，按本机位置替换。

```powershell
node --check scripts/performance-audit.cjs
node scripts/performance-audit.cjs --sql

$auditTools = @(
  '<绝对路径>\node_modules\esbuild'
  '<绝对路径>\node_modules\playwright'
  '<绝对路径>\chrome-headless-shell.exe'
)
node scripts/performance-audit.cjs @auditTools --lines
node scripts/performance-audit.cjs @auditTools --stream
node scripts/performance-audit.cjs @auditTools --store
node scripts/performance-audit.cjs @auditTools --repeat
node scripts/performance-audit.cjs @auditTools
```

输出为逐行 JSON。`--lines` 做有无高亮对照，`--stream` 先拆帧再测试未闭合代码，`--store` 在新页面测试原始详情模块，`--repeat` 连续三轮交互。无模式参数跑规模、富文本、CSV 与循环替换。另加 `--profile` 可看 React actualDuration 累计和提交次数，主规模组限制在 10/100，单独建基线。不要混用多种场景开关。若插桩点变化脚本将报错，先人工确认新函数再更新 marker。脚本会做行数、提交、图标、拆帧等有效性检查，退出成功不意味着性能达标。

测试按规模递增。常规挂载最长任务 >1500 ms、页面元素 >80000、两帧 >3000 ms 或到 1000 行时停止放大，单行定向最长任务 >500 ms 或两帧 >800 ms 停止，浏览器有 180 秒总时限。资源异常应立即终止，不追加压力。已观察到的 5 万字符单行极端案例不包含在脚本中。

## 8.2 建议的判定和集成补测

| 优先级与组 | 复测步骤 | 记录和通过条件 |
|---|---|---|
| 核心阻塞 001、008 | 固定机器、构建、字体和 DPR。先预热插件，再做单行对照、多代码块、混合粘贴，同时操作输入和停止。 | 以高亮不再产生 >50 ms 主线程任务为目标。任何 >500 ms 简单交互先定位 CPU 栈。比对源文、代码复制、最终高亮、表格与公式完整性。 |
| 输入和消息 002–005、010 | 测 10/30/100/500 行。每轮输入 20 字含 IME、点赞/撤销、拷贝、编辑、重新生成、停止、临时和断线恢复。分开冷挂载和已有列表。 | 记录事件、React 提交和下次绘制。未变行无归一化，普通复制不触发父列表，置忙不执行用户正文，尾条增量处理字节与新增内容相符。 |
| 流与轨迹 006、007、018、019 | 假上游按不同字节边界送快照、正文、思考、工具、用量和终态，断流后按 seq 恢复。展开 10/100/500 个不同详情并退订。 | 最终消息、序号、Token 统计一致，失败/取消不串会话。监控解析访问量、缓存字节、重复请求、首字与间隔、事件往返和 SQL 数。 |
| 列表与资源 009、011–015、023、024 | 测不规则 CSV、分页 PDF、图片解码、粘贴恢复、慢上传、双栏预览、收藏开关、调整宽度及快速翻页。 | 记录元素和画布数量、文件 URL、媒体轨道、观察器、定位误差、GC 后 JS 堆及进程私有内存。对照草稿恢复、撤销和下载文件一致性。 |
| DB 与桌面 016–022 | 新建一次性数据目录和测试账户，用项目迁移建立隔离 schema。测 30/500/3000 条长会话及多会话无命中，使用测试库 EXPLAIN。桌面比较冷启动、已运行 sidecar 热启动及 1/5/10 个已建标签。 | 记录列表接口 TTFB、SQL 延迟与行数、锁等待、缓存延迟、首窗可交互、命令及持久化次数、缩放与切换焦点。禁止把临时实验指向真实安装数据目录。 |
| 耐久与复制防回归 | 新建/删除测试会话、切会话、开关弹窗、折叠思考、开始/停止流和复制各循环 20/100 次。持续 1/4/8 小时，含最小化恢复。 | 在相同静置点对比操作前后及强制 GC 后快照，找 retained path 和 detached DOM。核对 Toast、权限拒绝、旧剪贴板回退、复制复位、快捷键及滚动位置。 |

同构建同机器先测 5 次中位数，冷启动每次重建相同测试条件。积累至少 30 个独立样本再报告探索性 P95，长期门禁建议 100 个以上。60 Hz 的 16.7 ms 是帧预算参考，>50 ms 看长任务，简单交互 >100 ms 排查、>200 ms 提高优先级，超过 500 ms 优先定位。网络等待、GC、脚本、布局、绘制和原生消息队列分别计时。先用同设备重复结果调整预算，不能把本机单次读数当作所有机器的硬性门槛。

## 补充审计 · PERF-025　本轮回复目录点击掉帧 · P1 / A

原滚动实验只统计了目录候选的坐标读取。此次拆分悬停展开、连续划过右侧短线、点击弹层内章节三个动作。实际安装的 Radix HoverCard 在内容区按下指针时进入文字框选模式，将 body.style.userSelect 设为 none，松开后恢复。两次全页样式变化在高亮节点多的聊天中触发昂贵的样式重算。历史消息行与 Markdown 归一化均未重跑。

仅对目录项主按钮按下阻止默认处理，显式保留按钮焦点。原 click、滚动目标、事件传播和菜单关闭逻辑保留。16 个代码章节时最大帧间隔中位 66.6 → 16.8 ms，详见[第三轮复测](performance-fixes.md#L202)。悬停展开单独未观察到同等掉帧，真实 WebView2 待测。

## 补充审计 · PERF-026　本轮回复目录悬停 · P1 / A

PERF-025 的连续悬停只经过短线。把鼠标停在弹层内只露出半行的底部标题时，原先每次进入标题都使菜单和短线同步平滑滚动，下一项滑到指针下又触发同一路径。300 标题正常速度下，停稳后 1 秒仍有 44 次滚动和 9 次新标题进入。1000 标题模拟 4 倍 CPU 降速复现 33.4 ms 帧间隔。没有全页样式写入或聊天历史重渲染。

按交互来源仅跟随另一侧，预览只更新前后项，保留键盘和点击导航。详见[第四轮复测](performance-fixes.md#L220)。普通短目录中央静止时的持续掉帧未复现。

## 补充审计 · PERF-027　目录和复制后的整机指针迟滞 · P1

Windows 自编译便携版 0.4.6，WebView2 159.0.4402.78。用户确认跳转及内置复制后，指针移到桌面仍缓慢，约 20 秒恢复。一次异常窗口内 WebView2 浏览器进程在 24.997 秒消耗 20.345 秒内核 CPU，其中 GUI 线程占 20.313 秒。指针在窗口外的另一段 7.991 秒中，该线程仍有 6.970 秒内核 CPU。恢复后约 25 秒浏览器进程只有 0.142 秒内核 CPU。剪贴板序号不能精确分隔两次操作。

另一次 45 秒本机 WPR 记录中，目标线程 30,648 个 CPU 样本里，29,657 个经过 HandleAXEvents，28,657 个经过 NotifyWinEvent，27,909 个独占在 win32kfull.sys 的 xxxWindowEvent。前两项调用栈可能重叠，不能相加。这些是单线程样本，未测出整机占用比例或具体监听软件的责任。

**A级证据限定在两个环节**。实机确认了辅助功能事件分发热点。独立浏览器确认 Tailwind 的分组状态选择器会放大代码块的辅助功能树变化。仅将鼠标移入、移出含 15 行代码的那条回复，就各替换 211 个节点，未删除 DOM 元素。只去掉消息工具栏的四条规则仍能复现。单独加入无匹配元素的 `.foo:hover *` 也能复现，换成 `.foo:hover .bar` 后消失。关闭动画、限制代码块布局范围或更改计数器均不足以消除该现象。

**整机因果关系待验证**。没有读取原会话内容，无法确认实机上哪些节点产生了这些事件。Chromium 树快照中的节点 ID 变化不等于 Windows 收到的事件数。仅在构建时收窄匹配，保留读屏、行号、高亮及复制。详见[第五轮复测](performance-fixes.md#L237)。验收需在默认辅助功能配置下用新桌面包对同等内容重试，比较指针在窗口内外的表现和 GUI 线程内核时间。
