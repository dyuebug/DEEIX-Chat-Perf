# 1. Go 后端审计摘要

**实施更新 · 2026-12-27**　[第二轮修复与复测](performance-fixes.md#L102)已完成 GO-PERF-001、002、003、007、008、009 与 BRIDGE-PERF-003 的限定修复。第 3 节末列为本轮状态，原始源码位置、测量和第 7 节建议保留审计时快照。删除 HTTP 三轮中位 486.609 → 9.836 ms，3000 段 Responses 分配 80746942 → 3013279 B/op。未更改通信协议、锁模型及数据库结构。

2026-12-27 · DEEIX Chat · 工作树基线 `dev / 34fe6b5c`。本轮仅增加专项报告、覆盖清单、测试与本地诊断工具，复用原前端夹具。未改变业务实现、保护锁、数据库配置、依赖版本或实际数据。下文结论针对该工作树与合成样本。

**优先处理桌面长会话删除。** 3000 条线性链删除第 2 条，另一读取在连接池等待 516.801 ms。其次处理上游细碎增量的重复字符串复制。相同 48000 字节输出，100 段与 3000 段在 Go 入口分别分配 2.92 与 80.75 MB。前者能让其他数据库操作排队，后者会增加 CPU 和 GC 工作。两者均未证明 Go 直接阻塞 WebView 主线程。复制按钮在已读路径上不访问 Go。

共 **15 项**，按独立成因与验证边界计，Go 9 项、通信 5 项、联合 1 项。**13 项 A** 在限定环境中已测到成本或重复工作，**2 项 B** 待运行验证。P0 为 0，P1 为 1，P2 为 11，P3 为 3。低成本基线也列为 P3，不等同于 13 个可感知卡顿。仅有可能性的 C 级观察列在正文和附录，不计入正式问题。已存在的 PERF 编号作为交叉引用，不与旧报告相加。

## 上轮覆盖与本轮增量

[旧报告第 1 节](performance-audit.md#L17)与[原修复表](performance-fixes.md#L11)表明，先前审查过部分 Go 查询、轨迹、缓存、生命周期和 Rust 标签页。此前有缩小的 SQLite 模型，未启动真实 Go 服务，也没有相同规模的 Go 运行时采样。上轮有复现证据且可独立修改的 8 项集中在 Web。已有修复解决了相应 JS 工作，不能据此排除 Go 瓶颈。检查开始时，Git 已跟踪修改为 15 个 Web 文件，另有 2 个未跟踪的高亮文件、两份旧报告和前端诊断脚本。未见已改 Go 或 Rust 业务文件。

| 上轮修改（相对 apps/web，下同） | 真实边界与余下开销 |
|---|---|
| PERF-001 · shared/components/markdown/{streamdown-render.tsx,highlight-worker.ts,long-line-highlight.ts} | 对已经到达的内容做高亮，Worker 缓解 JS 长任务。上游长文本累积 GO-PERF-001 独立存在。 |
| PERF-003/004 · features/chat/components/{sections/chat-area.tsx,message/message-bot.tsx,message/message-meta.tsx}、features/chat/model/chat-message-render.ts | 本地 busy、复制反馈和行更新范围缩小。运行事件和历史页来自 Go，未减少传输、首次挂载 PERF-002 或恢复回调。 |
| PERF-005 · features/chat/{hooks/use-chat-artifacts.ts,model/chat-artifacts.ts} | 本地提取和复用，输入来自消息。无独立 Artifact 解析 RPC。 |
| PERF-007 · features/chat/{hooks/use-chat-message-trace-detail.ts,model/message-trace-detail-store.ts} | 缩小订阅和留存。冷项需 J:1205 → H/handler_message_query.go:249 GetMessageProcessTrace。首页摘要仍先组装再裁剪，见 GO-PERF-002。 |
| PERF-009 · entities/file/components/file-preview/preview-sheet.tsx | 仅减少表格 DOM。已存文件还要获取 Blob，见操作 20。 |
| PERF-013 · entities/conversation/{hooks/use-conversation-sidebar-list.ts,types/sidebar-conversations.ts}、features/shell/components/navigation/nav-starred.tsx、shared/api/conversation.ts | 合并排序及关闭取消有效。正常打开仍逐页经 J:452 → H/handler_conversation.go:80 ListConversations。 |
| PERF-023 · features/chat/hooks/use-chat-attachments.ts | 提前停止本机屏幕采集，文件仍走 Go 上传、去重、处理，见 GO-PERF-008。 |

### 审计清单与方法

[逐文件清单](go-audit-files.csv)记录每条路径、包名、旧报告引用、当前深度和 AST 静态命中数。[逐包清单](go-audit-packages.csv)按目录聚合，最深覆盖仅指其中部分文件。依据 Git 已跟踪的 **943** 个 Go 文件，包含 616 份非生成非测试源码、326 份测试和 1 份生成代码，按目录共 **171** 个包。未把本轮新增的 7 份诊断测试混入基线。清单可筛选“未见引用”得到其余 924 条，不能从旧文档断言这些文件过去一定未曾打开。

旧报告可定位的 19 个文件如下，均在 `backend/internal/`，省略 .go 后缀。

- app/app
- application/conversation/{generation_stream,message_trace_summary,service_conversation,service_file,service_fork,service_message_completion,service_message_hydration,service_message_send_generation,service_trace} 及 application/extraction/service
- infra/cache/{memory/generation_stream,redis/conversation_cache}、infra/persistence/{models/chat,postgres/conversation/repository,postgres/conversation/repository_fork}
- transport/http/conversation/{handler_conversation,handler_message_query,handler_message_send}

本轮补查了模型适配器、压缩、删除递归、SQLite 驱动、上传对象、回放、生命周期及原生边界。**已深入分析** 86 个文件（39 个目录内至少一条函数链），**已初步检查** 532 个文件（另有 130 个目录最高到此级），**待进一步检查** 323 个测试文件，自动生成和无关离线目录各 1 个文件。初查为使用 go/parser 解析并统计候选点，深入为核对具体函数、调用关系或实验，不表示整文件逐行审查。测试是否执行与是否人工深读分开计。

**第三方依赖** 单列于 `backend/go.mod` 和 `backend/go.sum`，不属于上述第一方统计。Go 1.26.11，go mod verify 通过。依据实际调用检查 Gin HTTP、database/sql 连接等待、GORM 事务、mattn SQLite、sqlite-vec、Redis 脚本、S3 对象与 HTTP 客户端，未逐行审查第三方实现。桌面标签禁用 PostgreSQL、Redis、S3 等，服务版能力须区分。未接入真实远端、真实用户库或正式 WebView。

| 生产源码 AST 候选点 | 位点计数及复核方式 |
|---|---|
| 并发 | go 35，chan 类型 92，select 63，通道发送 27，Mutex/RWMutex 22/7，Lock/Unlock 148/172，RLock/RUnlock 12/18，Once/WaitGroup/Map/Cond 12/8/5/0，Wait/Add/Done 同名调用 10/102/58。存在分支解锁，同名方法含其他类型。按对象和临界区复核，不能用差值判错。 |
| 生命周期 | WithCancel 22、WithTimeout 70、WithoutCancel 7、Sleep 0、After 8、NewTicker 12、NewTimer 13、无条件 for 44。核对退出条件、退避、阻塞读和 Close 路径，详见[并发附录](go-audit-concurrency.md#L23)。 |
| 计算与转换 | make 1578，append 1537，range 1879，Sprintf 266，JSON Marshal/Unmarshal 126/160，NewEncoder/NewDecoder 5/20，Join/Split/ReplaceAll 131/45/38，MustCompile/Compile 31/0，reflect.DeepEqual 2，sort.Slice/SliceStable 15/14。数量不代表执行热点，分配和 CPU 归因见[计算附录](go-audit-cpu.md)。 |
| I/O | io.ReadAll/Copy 41/20，os.ReadFile/WriteFile 12/2，Open/Create/Stat 10/1/7，os.ReadDir、filepath.Walk/WalkDir 均 0，MarshalIndent 6，.Sync 1，.Rows 2。限定语法形式，别名、库内部和实际磁盘调用不据此估算。 |

## 实际架构和资源归属

路径简写为 W = `apps/web/`，R = `apps/desktop/src-tauri/src/`，G = `backend/internal/`，J = W `shared/api/conversation.ts`，H = G `transport/http/conversation/`，A = G `application/conversation/`，P = G `infra/persistence/postgres/conversation/`。P 的仓储同样用于 SQLite。附录有各自的简写表。

| 层 | 核查位置与行为 |
|---|---|
| 宿主 | Tauri/Rust 多 WebView。R lib.rs:21,46,84,105 注册命令、管理退出。R session.rs:147–154,217–272,340–389,423–446 管理来源、凭据、本地授权和无代理回环交换。R sidecar.rs:59–85,115–177 保护启动、等待 ready、消费子进程输出。Web 可直接连远端。没有在聊天主路径发现 Wails 绑定、逐段 Tauri invoke 或 WebSocket。 |
| 原生事件 | R tabs.rs:394–409,466,527–547,615–654 标题和变更定向发给 chrome，锁内取快照、锁外写临时文件与重命名。激活和缩放仍需在多 WebView 实测 PERF-021/022。R downloads.rs:17–53 通知来源视图。未见全窗口广播正文。 |
| 服务启动 | backend/cmd/server/main.go:22 → G cli/server.go:36–100 Run/run，独立或 --local。G infra/config/local.go:40–80 ApplyLocalMode，G app/app.go:185,246–252,357,404,580–597,626–655 NewAppWithOptions 初始化配置、日志、数据库、缓存、所有者、应用服务、后台任务，监听并交接 origin/grant。 |
| 请求 | W shared/api/{authed-client.ts:30–70,http-client.ts:110–171,245–280} 处理认证、重试、signal 与 fetch。H router.go:10–69 暴露 HTTP 路由。普通请求同步准备 JSON 或 FormData，异步等响应，JSON 信封、Blob 或流分别消费。G transport/http/middleware/compress.go:111–146 对 NDJSON、SSE 等有跳过条件。 |
| 存储 | G infra/persistence/open.go:15 选驱动。桌面 SQLite + memory + 本地对象，服务版可用 PostgreSQL、Redis、S3。G application/upload/service.go:196,619 完成上传和读取。G application/extraction/service.go:137,652 部分解析整文件，G infra/extraction/mineru/client.go:411–444,486–520 有轮询、响应关闭和 ZIP 限额。 |
| 模型与工具 | A service_message_send.go:158,451 → G infra/llm/client.go:657 → 各协议适配器。G infra/outboundhttp/pool.go:42,57–124,142,155 的受限池锁涉及创建与复用，未包住整个请求。G infra/llm/openai.go:114–163 关闭响应体。G infra/mcp/client.go:80–125,134–202 是 Go 到工具的 HTTP JSON-RPC。 |
| 事件与日志 | A generation_stream.go:318,578,650 控制租约、缓存、取消和恢复，generation_active_stream.go:119–289 按用户推送活跃运行。G transport/http/middleware/logging.go:32–119,192–196 请求后记日志，G pkg/logger/logger.go:50–52 输出有同步保护，退出时 Sync。无普通逐 token 写请求日志的证据。 |
| 维护与退出 | G app/app.go:580–597,670–725,762–813 及 [worker 逐项清单](go-audit-concurrency.md#L43)覆盖派发、嵌入、清理、审核、模型刷新、密钥轮换与排空。未找到因每次切会话重启整组 worker、Go 剪贴板监听、聊天目录轮询或每次点击读取完整配置的证据。未将原生更新、浏览器草稿当作 Go 周期任务。 |

# 2. 前后端完整调用链

```mermaid
flowchart LR
  U[用户动作] --> W[WebView 或 Web]
  W -->|复制 草稿| L[剪贴板或 localStorage]
  W -->|invoke| R[Tauri Rust]
  R -->|启动 ready 与本地授权| S[Go sidecar]
  W -->|HTTP JSON 或 multipart| H[Gin 路由]
  S --> H
  H --> A[应用服务]
  A --> D[(SQLite 或 PostgreSQL)]
  A --> O[本地文件或 S3]
  A --> M[模型或 MCP]
  M -->|上游事件| A
  A --> C[内存或 Redis 回放]
  A --> H
  H -->|JSON NDJSON SSE 或二进制| W
  W --> V[解码 状态更新 Markdown 布局与绘制]
```

下表 JS 裸文件名相对 W features/chat/hooks/，同组件目录的短路径沿用对应父目录。下表与[消息流逐步时序](go-audit-stream.md#L12)、[会话与文件逐函数表](go-audit-bridge.md#L11)共同组成 25 条链。频率按成功操作估算，单独标出循环、可选调用、锁和 I/O。无标注的 HTTP 调用异步等待、共用池和带宽，未见跨整个请求的大锁。大小为字段范围，实测字节另列。返回后 UI 仍需处理状态、布局或绘制。

| 操作 | 入口及发送 | 服务端、返回和后续工作 |
|---|---|---|
| 1 复制消息 | W features/chat/components/message/message-meta.tsx:278–300 MessageCopyButton → sections/chat-area.tsx:390–398 onCopy，取本条文本或 messageUIBlocksText 和本地块状态 | W shared/components/copy-action.tsx:34,71,126–141 useCopyAction → shared/lib/clipboard.ts:3–39 writeClipboardText，异步 writeText 或同步 execCommand 回退，局部成功/失败反馈。0 Go、0 SQL，无间接服务事件。 |
| 2 复制代码 | W shared/components/markdown/streamdown-components.tsx:400 CopyActionButton，单段文本，选区另见 use-markdown-copy.ts:212–224 | 同一剪贴板入口。R menu.rs:66 系统复制菜单独立。未见 Go 监听。长行高亮与剪贴板写入分开测。 |
| 3 发送 | W features/chat/hooks/use-chat-message-submit.ts:285,456,548 submitMessage → J:1378,1448 一次流 POST，本轮文本、配置、附件及分支 ID | H handler_message_send.go:318 StreamMessage → A service_message_send.go:158,451，写 pending、读祖先、可选压缩。首字等待模型。临时模式携带至多 99 条和选中文件，见[差异](go-audit-stream.md#L80)。 |
| 4 AI 回复 | J:1320 readConversationStream → use-chat-run-stream.ts:177 → use-chat-stream-buffer.ts:178–207 → ChatArea / StreamdownRender | G infra/llm/openai.go:498 consumeOpenAIGenerateStream → A service_message_send_generation.go:315 → H handler_message_send.go:350–429 发布、写增量，A service_message_completion.go:98,325 按结果落库，终态合并、按需刷新。 |
| 5 停止 | use-chat-stop-message.ts:43–105 → J:1131 cancelMessageGeneration，一次 run ID | H handler_message_send.go:440 → A generation_stream.go:98,502 写取消标记、取消运行、更新 pending。返回布尔值，保留原连接等终态。临时模式直接 abort。 |
| 6 重新生成 | use-chat-message-actions.ts:57–103 onRetryAssistantMessage 查父消息，重走 3 | A service_branch.go:124、service_message_preparation.go:47,122 复用父记录并新建助手。用户重试另建消息对。 |
| 7 编辑 | 同文件:122–174 saveMessageInPlace → J:1221 PATCH 单条 | H handler_message_query.go:34 UpdateMessage → A service_conversation.go:408 → P repository.go:1128 事务修改、回读及补齐，单 DTO 替换。临时本地，编辑重发走 3。 |
| 8 删除消息 | 同文件:201–224 onDeleteMessage → J:1252 两个 ID | H handler_message_delete.go:28 DeleteMessage → P repository_message_delete.go:19 递归、重挂和事务，返回计数后 reload。 |
| 9 新建 | W features/shell/components/sections/project-layout.tsx:60 handleCreateConversation 导航，首次持久发送 J:651 创建 | H handler_conversation.go:34 CreateConversation → P repository.go:68，标题、模型、项目换元数据 DTO，插入侧栏再发送。 |
| 10 切换 | use-chat-data.ts:74–165 useChatData 清状态，取尾页，缺元数据加 J:666 | H handler_conversation.go:189 GetConversation 查单条，再按 13 回填。过期结果过滤未取消请求。 |
| 11 删除会话 | W entities/conversation/hooks/use-conversation-sidebar-list.ts:849 deleteByPublicID → J:778 ID 和选项 | H handler_conversation.go:589 DeleteConversation → P repository.go:660，事务软删、按需逐文件核查。成功后移除并刷新收藏。 |
| 12 搜索 | W features/shell/hooks/use-shell-navigation-search.ts:103 → J:488 searchConversations，关键词和页码 | H handler_conversation.go:125 SearchConversations → P repository.go:160，20 条一页，预览独立，旧搜索可取消。 |
| 13 历史 | use-chat-data.ts:119 load → J:1068 listMessagesPage，tail+summary | H handler_message_query.go:164 ListMessages → P repository.go:2357，计数、关联和摘要，最多 30 条及 total，合并渲染。 |
| 14 大历史 | 同文件:180–246 loadOlderMessages，before_id，每页一次 | 同 handler → P repository.go:1464，游标仍计数，去重前插。3000 条可达 100 页。 |
| 15 草稿 | W features/chat/hooks/use-chat-composer-state.ts:8–14,179–199,291–336 useChatComposerState → flushPendingPersistence → ComposerStorageOps.writeEntry | 250 ms 合并及清理时冲刷，账户集合最多 50 项、30 天。本地同步序列化与 localStorage，0 Go。关联 PERF-011。 |
| 16 设置 | W features/settings/hooks/use-settings-chat.ts:79 persistSetting，乐观更新、PATCH 变更键 | G transport/http/usersettings/handler.go:54 PatchSettings → application/usersettings/service.go:163 校验、写入、缓存、重读整份设置，按序合并或回滚。 |
| 17 模型 | use-chat-model-options.ts:443 selectPlatformModelName 只改本地，目录刷新另发两请求 | G transport/http/channel/handler.go:68 ListPublicModels 和 settings/handler.go:230，读锁缓存与在途复用，按目录和策略更新。 |
| 18 图片 | use-chat-attachments.ts:233 onUploadFiles，持久模式每图一次 FormData | H handler_file.go:38 UploadFile → G application/upload/service.go:196，暂存、去重、额度、可选 OCR，返回文件信息。 |
| 19 文件 | 同上，处理中 W shared/api/file.ts:243 批量 ID 轮询 | H handler_file.go:211 → G application/processing/service.go:620 GetFileProcessingStatuses，约 1.5 秒基准，隐藏暂停、失败退避，不重发文件体。 |
| 20 附件 | W entities/file/hooks/use-file-preview-dialog.ts:41 → shared/api/file.ts:200 fetchFileContent | H handler_file.go:489 GetFileContent → G application/upload/service.go:619 查权限、打开并写访问时间，流到 Blob 再预览。临时可读本地。 |
| 21 导入导出 | W entities/conversation/hooks/use-conversation-export.ts:15 → J:679,692 单个或全部 | H handler_conversation.go:223,268 ExportConversation / ExportAllConversations。单个整包 JSON，全部按 50 个会话分批 NDJSON，前端等 Blob 和清单。未定位聊天文件导入入口。 |
| 22 启动 | W features/desktop/components/desktop-bootstrap.tsx:36–38 DesktopBootstrap → shared/platform/desktop-session.ts:19,68 → desktop-shell.ts:29–49,75 getServer/localSignIn | R session.rs:219,340 → sidecar.rs:59–85,115–177 ensure_running/take_grant，锁保护启动与交接，ready 超时 30 秒。G cli/server.go:36–100 新建服务、迁移，回环交换一次性授权，Web 恢复会话。 |
| 23 关闭 | 宿主退出无需 JS 发 Go RPC。R lib.rs:105 RunEvent::Exit → sidecar.rs:104 stop_blocking | try_lock 成功取得子进程时 kill。另一路 G app/app.go:670,762 Serve/Close 处理父进程失联和排空。无返回正文，实际强制退出不可套用 EOF 计时。 |
| 24 恢复 | use-chat-run-state.ts:109 + use-chat-data.ts:290,400 → J:969 活跃 SSE、J:1145 快照与 after | H handler_message_send.go:459,559 StreamActiveMessageGenerations / ResumeMessageGenerationStream → A generation_stream.go:650 校验、窗口和快照、增量，客户端按序恢复。 |
| 25 工具 | use-chat-run-stream.ts:110–184 发送工具配置，模型按需触发 | A service_tool_execution.go:63 executeAssistantToolCalls → service_tool.go:146 通道准入与有限退避 → G infra/mcp/client.go:80 CallTool，成功通常 3 次 RPC，响应限读，续轮和轨迹。 |

## 高频接口统计

下表省略 /api/v1。未实测处列字段量级。JS 裸文件名默认相对 W features/chat/hooks/。高频指在对应场景反复使用，不代表已统计用户行为。

| 调用接口 | JS 调用位置 | Go 实现位置 | 触发条件 | 调用频率 | 参数规模 | 返回规模 | 潜在瓶颈 |
|---|---|---|---|---|---|---|---|
| POST /conversations/:id/messages/stream | J:1448 | H handler_message_send.go:318 | 发送、重试 | 每轮 1 连接，事件多次 | 本轮正文、ID、选项 | 增量、轨迹、终态 | 上游追加、缓存、Flush、解码 |
| POST /temporary-chat/messages/stream | J:1457 | H handler_temporary_chat.go:36 | 临时模式 | 每轮 1 | 近 99 条及文件，JSON 上限 8 MiB | NDJSON | 历史重传、逐事件投影 |
| GET /conversation-runs/stream | J:969 | H handler_message_send.go:459 | 用户活跃运行订阅 | 长连接，变动加 20 秒对账 | 认证 | 活跃集合及变动 | 重连、慢消费者 |
| GET /conversation-runs/:run/stream | J:1145 | H handler_message_send.go:559 | 恢复 | 每运行每次重连 | run、snapshot、after | 快照加未覆盖事件 | 回放与 JS 更新 |
| GET /conversations/:id/messages | J:1068 | H handler_message_query.go:164 | 切换、上翻、重载 | 每页 1 | ID、游标、summary | 30 条及元数据 | 取消、计数、组装 |
| GET /conversations/search | J:488 | H handler_conversation.go:125 | 关键词稳定 | 250 ms 后按页 | 关键词、页码 | 20 条 | 相关子查询 |
| GET /conversations/:id/messages/preview | J:513 | H handler_message_query.go:282 | 悬停、选中 | 240 ms 后，命中缓存省略 | 会话 ID | 至多 10 条 | 分支回溯 |
| GET /conversations | J:452 | H handler_conversation.go:80 | 侧栏、收藏 | 每页 1 | 过滤与页 | 会话元数据页 | 收藏拉全量 |
| POST /files | W shared/api/file.ts:82 | H handler_file.go:38 | 上传 | 每文件 1，通常并发 4 | 文件体 | 元数据、配额 | 暂存、去重 |
| POST /files/processing/statuses | W shared/api/file.ts:243 | H handler_file.go:211 | 文件处理中 | 可见时约 1.5 秒起 | ID 批次 | 状态集 | 慢任务反复查询 |
| GET /files/:file_id/content | W shared/api/file.ts:200 | H handler_file.go:489 | 预览未命中 | 每次打开 | ID | 整文件 | 访问时间写库、Blob |

# 3. Go 后端性能问题清单

P0 冻结、耗尽或崩溃，P1 核心交互明显等待，P2 条件性负担，P3 局部优化。证据 A 为实验或 Profile，B 为明确调用关系，C 为待证假设。所属层级与证据列互相独立。层级 A JS 主线程，B 原生主线程，C Go 计算，D 锁或队列，E 存储，F 通信，G 反馈等待，H 资源争用，I 事件驱动更新，J 多环节。H 与 B 须用跨进程数据确认。

| 问题编号 | 严重程度 | 证据等级 | 涉及功能 | 所属层级 | 源码位置 | 性能根因 | 是否影响UI | 修复风险 | 验证状态 | 修复状态 |
|---|---|---|---|---|---|---|---|---|---|---|
| GO-PERF-009 | P1 | A | 删除及并发读 | D/E/G | P repository_message_delete.go:47,89 | 递归反复扫同会话并占连接 | 结果延迟，未证实掉帧 | 中 | SQLite 实测 | 已验证（SQLite） |
| GO-PERF-001 | P2 | A | 长回复 | C | G infra/llm/openai_responses.go:381 | 反复复制前缀 | 可能拖慢段间隔 | 中 | SSE 与分配已测 | 已验证（五协议） |
| GO-PERF-002 | P2 | A | 历史摘要 | C/G | A message_trace_summary.go:66–124 | 读详情再截断和编解码 | 大轨迹等待 | 低至高 | PERF-018 函数实测 | 已验证（摘要转换），读取投影暂缓修复 |
| GO-PERF-003 | P3 | A | 过程事件 | C | A generation_stream.go:578,1281 | 门限检查后再次编码 | 延后发布 | 中 | 独立发布实测 | 已验证（存储侧） |
| GO-PERF-004 | P2 | A | 上下文压缩 | D/G | G application/compact/service.go:122 | 同槽锁跨模型与 DB | 首段及取消等待 | 中高 | 注入等待复现 | 暂缓修复 |
| GO-PERF-005 | P2 | A | 深分叉 | D/E/G | P repository_fork.go:27–110 | 事务逐条插入 | 并行读等待 | 高 | PERF-020 仓储实测 | 暂缓修复 |
| GO-PERF-006 | P2 | A | 搜索 | E/G | P repository.go:160–245 | 子串检查随正文增长 | 慢出结果 | 高 | PERF-017 SQLite 实测 | 暂缓修复 |
| GO-PERF-007 | P3 | A | 尾页和上翻 | E | P repository.go:1464,2357 | 重复计数、尾页跳行 | 样本未见明显延迟 | 低至中 | PERF-016 仓储实测 | 已验证（尾页），满页和上翻计数保留 |
| GO-PERF-008 | P2 | A | 重复上传 | E/G | G application/upload/service.go:247,403,965 | 复用前已写新对象 | 上传完成推迟 | 中 | 临时对象实测 | 已验证（本地） |
| BRIDGE-PERF-001 | P2 | A | 高频小增量 | F/G | H handler_message_send.go:350–389,424，J:1320 | 每帧封装、写出与解码 | 到达变慢，未证实冻结 | 高 | 回环组件实测 | 暂缓修复 |
| BRIDGE-PERF-002 | P2 | B | Redis 持久流 | C/F/G | G infra/cache/redis/conversation_cache.go:1024,1073 | 取消与追加串行等待 | 可能断续 | 高 | PERF-019 待测 | 待验证 |
| BRIDGE-PERF-003 | P2 | A | 快速切换 | F/C/G | use-chat-data.ts:74–165，J:1089 | 过滤结果但未取消请求 | 可占用带宽和服务 | 中 | 模拟 HTTP 实测 | 已验证（取消与迟到过滤） |
| BRIDGE-PERF-004 | P2 | A | 单会话导出 | F/A | H handler_conversation.go:247，W entities/conversation/lib/conversation-export.ts:35 | 收到整包后再次同步编码 | JS 同步占用已测 | 中 | Chromium 实测 | 暂缓修复 |
| BRIDGE-PERF-005 | P3 | B | 持久助手重试 | F | use-chat-message-actions.ts:76，A service_message_preparation.go:47 | 上传会被父记录替代的数据 | 未证实可感 | 中 | 待协议实测 | 待验证 |
| E2E-PERF-001 | P2 | A | 临时及恢复流 | A/I | use-chat-temporary-runtime.ts:271,497，use-chat-data.ts:400,414 | 每事件映射本地历史 | JS 回调已测，提交未测 | 中 | PERF-010 限定复现 | 暂缓修复 |

# 4. 每个性能问题的详细分析

下列各段给出关键证据及决策，各链接为本报告的专项附录，包含函数行号、分支、测量条件、逐档数据、修复风险和复验步骤。N 为历史或候选数，D 为增量或后代数，L 为正文总字节。没有长期数据支持按运行时长外推。

## 核心事务和存储

- **[GO-PERF-009](go-audit-storage.md#L26)**　onDeleteMessage → DeleteMessageAndReparentChildren 的 `INNER JOIN subtree s ON m.parent_message_id = s.id` 在实测 SQLite 计划按 conversation_id 反复查找，最坏近 O(ND)，收集 ID 占 O(D)。3000 链第二条的子树查询 503.365 ms，对照强制已有父索引 2.156 ms，ID 集一致。另测真实事务与读取共同完成 517.829 ms。先对照 JOIN 次序、统计信息、分支和方言，保留重挂、软删、快照失效、隔离与回滚。对照为只读 SQL，并非已上线改善。
- **[GO-PERF-005](go-audit-storage.md#L52)**　onForkMessage → CreateForkedConversation 逐条 `tx.Create(&entity)`，深度 K 对应 O(K) 顺序写和映射。在 2000 条时并发读等池 104.865 ms。只在能恢复父子映射、附件、轨迹和原子回滚后评估批量写。
- **[GO-PERF-006](go-audit-storage.md#L66)**　SearchConversations → applyConversationSearchFilter 的 `LOWER(messages.content) LIKE ?` 未命中仍检查正文，单 SQL，索引可限定会话。3000 会话每条 1 KiB 与 16 KiB 时为 14.036、54.148 ms。可能争用单连接。先测命中分布、中文及转义，再决定全文索引或查询改写。
- **[GO-PERF-007](go-audit-storage.md#L70)**　ListRecentMessages / ListMessagesBeforeID 都调用 `Count(&total)`，尾页另有 OFFSET，时间可随 N 增长，页内存按页长。3000 条时 0.901/0.803 ms。批查引用和附件，无该样本的逐条 N+1。先对照倒序限量再反转，保留 total、顺序和并发分页契约。
- **[GO-PERF-008](go-audit-storage.md#L74)**　UploadFile → saveUploadedFile 的 `input.Store.Put(...)` 早于 tryReuseExistingFile。8 MiB 重复上传仍新写和读旧各 8388608 B，再删新对象，复用共 15.287 ms。流式缓冲有界，额外 O(文件大小) I/O。考虑暂存后先核验，测同内容闸门、并发配额、损坏对象与失败清理。

## 计算、内存和互斥

- **[GO-PERF-001](go-audit-cpu.md#L5)**　consumeOpenAIGenerateStream → applyResponsesStreamEvent 的 `result.Text += delta` 发生在回调前。固定段长 d 时累计约 dD(D+1)/2 字节复制，最终字符串 O(L)。3000×16 B 采样中该函数占分配样本 96.82%。优先按输出段累积，验证 done 合并、拒答、工具、推理、计费和中断部分结果。其他适配器仅有相似源码，需逐个回放。
- **[GO-PERF-002](go-audit-cpu.md#L32)**　ListMessages → hydrateMessageProcessTraces → SummarizeMessageProcessTraces。`runes := []rune(value)` 全量展开后取 80 字符，工具载荷反复转换。时间与分配随本页载荷线性增长，无新增共享锁。15 条助手约 1.42 ms、758976 B。先验证短前缀扫描与无效 UTF-8 等价，分层裁剪另议权限与失败详情。
- **[GO-PERF-003](go-audit-cpu.md#L53)**　publishWithLease 中 `generationStreamPayloadForStore(actual)` 检查 128 KiB，随后 `marshalStreamPayload(persisted)` 再编码。64 KiB 工具样本整个发布 241169 ns、303404 B，单次编码对照 119698 ns、151384 B。按载荷线性，未含锁、缓存和 HTTP。可复用已编码安全副本，验证截断、脱敏、序号与恢复，不能直接删除处理。
- **[GO-PERF-004](go-audit-concurrency.md#L5)**　MaybeCompactConversation 使用 `compactionLocks[input.ConversationID%uint(len(s.compactionLocks))]`，64 槽，覆盖快照读写、预算与可选远端摘要。默认关闭。1 与 65 同槽，注入 80 ms 摘要时，5 ms 截止的请求实际中位 80.3974 ms 才返回。等待取决于前序持锁和排队。评估可取消的按会话准入，保持同会话串行和回收，实测生产冲突频率后再动。

## 通信与跨端更新

**BRIDGE-PERF-001 · 小事件密集时的传输成本。** 持久生成每次 emitVisibleDelta → H handler_message_send.go:350–389 flushStreamEvent → A generation_stream.go:578 发布副本、返回序号 → `json.Marshal(payload)`、`c.Writer.Write(append(encoded, '\n'))` 和 `c.Writer.Flush()`。J:1320–1375 readConversationStream 读取字节、拆帧、解析、触发回调，回调在普通路径进入帧缓冲。H:424 的 `toSendMessageResponse` 会再次携带本轮最终结果，用于对账。每次正常增量不带累计回复和全部历史。

相同 48000 字节正文，30/300/3000 段在简化终态实验共 97153/107345/211947 B，浏览器开始请求到读完的中位为 5.8/8.1/43.7 ms。事件数增加会放大 O(L + 事件头与序号总长) 的编码、写入和回调，缓冲窗口有界但快照仍随 L 增长。慢写可反压当前流，未证明持锁阻塞所有运行。此项独立于上游字符串复制、过程副本重复编码和旧 PERF-006 拆帧。优先复用兼容表示、量化实际分段，若改协议，明确首字立即交付、最大间隔、停止和工具事件边界、乱序检测、断线回放与终态纠偏，不能直接删除终态或盲目节流。复测见第 5 节。

- **[BRIDGE-PERF-002](go-audit-stream.md#L102)**　handleStreamEvent → isCanceled 的 `Exists` 与 PublishMessageGenerationEvent 的 Redis 脚本追加在 HTTP 发出前。M 个回调、P 个发布对应 O(M+P) 逻辑操作，非固定每 token 两个包。仅 Redis 部署。待注入 RTT，测取消、失租和故障，再考虑合并检查，保留无输出时取消。
- **[BRIDGE-PERF-003](go-audit-bridge.md#L34)**　useChatData 在 `await listMessagesPage(...)` 后才 `if (cancelled) return`。模拟 5 次快速切换，4 份过期 JSON 共 496580 B，末次状态正确。K 页最坏 O(K×页大小)，在途可能争用连接。令牌返回后再检查并透传 signal，保留迟到过滤，验证 A→B→A、刷新令牌和上翻。
- **[BRIDGE-PERF-004](go-audit-bridge.md#L42)**　ExportConversation → downloadConversationExport 在 JS 执行 `JSON.stringify(data, null, 2)` 再建 Blob，时间与临时内存 O(导出字节)。3000 条生成 37015991 B，同步中位 67.5 ms，无额外网络往返。可评估兼容文件响应或独立客户端处理，验证格式、文件名、错误和权限。
- **[BRIDGE-PERF-005](go-audit-stream.md#L108)**　onRetryAssistantMessage 重发父正文和附件 ID，服务端 prepareMessageSendBranch 又 `input.Content = branchState.ReuseUserMessage.Content`。按本次父消息线性增加，非附件二进制。未测延迟。按来源 ID 的新契约须双方兼容，保留授权、分支和内容审核。
- **[E2E-PERF-001](go-audit-stream.md#L112)**　临时 updateMessage 和恢复 onDelta 各走 `messages.map(...)`。1000 个增量、3000 条本地历史分别访问 300 万行，回调累计 19.227/18.609 ms。每次新数组 O(N)，总工作 O(ND)，无关行保持引用。未计 React 调度和绘制，故原 PERF-010 的 P1 暂按 P2 跟踪。先用同序列验证按 run 缓冲、快照切换、取消和终态冲刷，改 Go 无法单独去掉数组遍历。

# 5. Go 性能测试及 Profile 结果

Windows amd64，Ryzen 9 9950X，Go 1.26.11，CGO/MinGW。使用已有工具、本地临时目录和合成数据。基准与其他负载可能并行，短时计时可低于系统分辨率，不能把不同进程或不同批次耗时直接相加。未使用外部性能服务、公开 pprof 端口、真实聊天、付费模型或真实用户库。没有修改 GOGC、GOMEMLIMIT、WAL 或连接数来取得成绩。

## 从 Go 到浏览器的联合试验

[回环测试](../backend/internal/application/conversation/bridge_perf_test.go#L21)显式开启时使用随机 127.0.0.1 端口，真实 generationStreamRegistry + memory.New，包括注册、发布、结束。模拟上游和 HTTP 外壳，按 handler 的 NDJSON 格式写入、Flush。completed 只含 data.content，未包含完整生产 DTO、鉴权、Gin、上游 SSE 解析、DB 或真实网络。

[浏览器脚本](../scripts/go-audit-bridge.cjs#L24)在内存打包时导出真实 readConversationStream，挂载 useChatStreamBuffer 与 ChatArea，使用合成状态连接两者。请求 ID 在每轮内对齐 Go 报告和响应头，跨轮用轮次区分。Go 按 time.Since 量发布到写完，JS 按 performance.now 量 fetch 开始至首段、流读完、最终内容一致后再等待两个动画帧。后者是调度代理值，不能解释为显示器实际呈现时间。两个时钟不相减。正文和字节数、顺序、终态均断言，HTTP chunk 数量与事件数分开统计。

[三轮原始记录](go-audit-loopback.json)仅含合成样本的统计和测试 ID。各时间为三次中位数，单位 ms。事件数不含最后一次 completed，字节仅算 NDJSON 响应体。单段计时可能读到零，原始 publishUs 和 marshalWriteFlushUs 不作精确拆分。

| 增量数 | 正文 B | 增量帧 B | 含终态 B | Go ms | 浏览器块数 | 首段 ms | 读完 ms | 两帧 ms | 缓冲状态提交次数 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 160 | 521 | 733 | 0.517 | 1 | 6.7 | 6.9 | 54 | 1 |
| 100 | 1600 | 5292 | 6945 | 2.112 | 19–23 | 4.2 | 5.5 | 50 | 1 |
| 500 | 8000 | 26892 | 34945 | 5.748 | 9–166 | 4 | 10.4 | 49.4 | 1–2 |
| 1000 | 16000 | 53893 | 69947 | 11.262 | 8–392 | 3.9 | 21.2 | 55 | 1–2 |
| 30 | 48000 | 49101 | 97153 | 1.02 | 1–3 | 5.6 | 5.8 | 42.6 | 1 |
| 300 | 48000 | 59292 | 107345 | 3.614 | 60–97 | 4.1 | 8.1 | 49.1 | 1 |
| 3000 | 48000 | 163893 | 211947 | 32.777 | 287–440 | 4.8 | 43.7 | 83.8 | 2 |
| 600 有节奏 | 9600 | 32292 | 41945 | 1500.437 | 197–228 | 4.1 | 1504.4 | 1538.5 | 24–25 |

无节奏组未观测到超过 50 ms 的主线程长任务。600 段组每 5 段等待 12 ms，约 1.5 秒的服务时间包含注入等待。每轮序号到 601，复制两个按钮各一次，剪贴板替身收到两次正确文本，页面只发一个 /stream 业务请求。每次动作期间序号仍推进。动作至两个动画帧的三次读数如下。

| 操作 | 三轮 ms | 覆盖边界 |
|---|---|---|
| 消息和代码连续复制 | 33.4 / 32.3 / 35.2 | 真实按钮，未写系统剪贴板 |
| 输入 | 32.3 / 32.8 / 30.0 | 合成输入框，未测 IME |
| 滚动 | 33.7 / 34.2 / 34.1 | 设视口 scrollTop，未测完整自动跟随 |
| 切到 10 行 | 50.4 / 51.3 / 50.3 | 仅替换本地夹具，未发历史查询 |
| 切回 30 行 | 101.5 / 93.1 / 94.2 | 重挂当前列表，未测原生标签切换 |

有节奏组每轮全程各有一个 94/87/87 ms 长任务。未做单任务堆栈归因，不把它归给复制、切换或 Go GC。结合旧 PERF-002，应联合录制页面挂载。编辑单条会进入 DB，删除和分叉占连接时有排队条件，未在该流中实测编辑。没有证据表明生成期间复制会等 Go 锁。

## 真实 Go 入口、隔离数据和空闲

[scripts/go-audit-sidecar.py](../scripts/go-audit-sidecar.py#L18)以桌面裁剪标签编译的 cmd/server 启动 --local 子进程，使用全新临时目录、最小子进程环境、一次性本地交接，未复用系统登录。三次启动共享本次临时数据库，分别成功校验列表总数 1/2/3 和新会话的空历史。计时含客户端 JSON 读写，响应大小为字节。

| 轮次 | 启动至 ready ms | 本地授权交换 ms | 创建 ms / B | 列表 ms / B | 空尾页 ms / B | stdin EOF 至退出 ms |
|---|---:|---:|---|---|---|---:|
| 首次建库 | 286.410 | 5.008 | 0.726 / 698 | 0.535 / 722 | 0.718 / 47 | 10.606 |
| 重启 1 | 118.171 | 21.356 | 0.966 / 698 | 0.665 / 1398 | 0.655 / 47 | 8.247 |
| 重启 2 | 113.343 | 2.154 | 0.915 / 698 | 0.775 / 2074 | 0.721 / 47 | 7.910 |

第二轮预热 1 秒后采样 10 秒。进程累计 CPU 140.62 → 140.62 ms，RSS 54988800 → 54996992 B，线程 24、句柄 232、进程读写次数 68/261 未变。未观察到连续忙转，分辨率有限，线程数不等于 goroutine 数。这一窗口不能检验分钟级和更长清扫，也不含真实 UI、Rust 强制终止、慢盘、开机冷缓存或带历史的迁移成本。

## Go 运行时、存储与验证状态

| 专项 | 实测和限制 |
|---|---|
| CPU、heap、allocs、GC | [分档基准](go-audit-cpu.md#L11)覆盖 10/100/500/1000/3000 段与短长文本。3000×16 B 单轮 92490367 ns/op、80746880 B/op、54004 allocs/op。CPU flat 的 runtime.lock2/unlock2 24.84%/24.05% 属运行时。alloc_space 7.56 GiB 样本中字符串追加行 7.29 GiB，结束 inuse_space 约 4107 KiB。10 流平均 30.30 次 GC、累计停顿约 1.455 ms/流，含整个测试进程。没有单次 UI 暂停或泄漏归因。 |
| mutex、block、goroutine、trace | [同槽实验](go-audit-concurrency.md#L17)五轮同一次等待的三种视角为 401.17、401.19、401.18 ms，不能相加。栈采样每次 1 个压缩等待者，goroutine 3→5→3。内存回放 1024 事件取尾 595.4 ns/op、48 B/op、1 alloc/op，存在扫描但不足以定为瓶颈。 |
| 数据库、文件 | [完整计划与 SQL 数](go-audit-storage.md#L5)来自项目迁移后的临时文件 SQLite 3.45.1。WAL、busy_timeout 5000 ms、NORMAL、自动 checkpoint 1000 页、单连接。命中的是池等待，不等于触发 busy_timeout。重复上传用真实本地对象和模拟配额，操作数不等于硬盘物理 I/O。未测 fsync、checkpoint 尖峰或 PostgreSQL。 |
| 验证通过 | go vet -mod=readonly ./...、go mod verify、桌面标签 Go 构建、[定向 race](go-audit-concurrency.md#L57)、[存储常规和 race](go-audit-storage.md#L97)、25 个 Registry 和 9 个临时用例、compact/memory/llm 包常规测试、Node 语法和原夹具 --actions。race 时间未作基线。 |
| 验证例外 | 会话包完整测试在 `service_trace_think_snapshot_test.go:176` 的 TestThinkSnapshotUsesFreshStartedAtPerRound 失败。两轮身份不同但 startedAt 相等，`service_trace.go:395` 使用 time.Now()。单测 10/10 次失败，通过 go test -overlay 排除本轮两个会话诊断文件后仍 10/10 失败。仅跳过该用例后其余会话包通过。与时钟粒度相符，未证实精确成因。未改原用例，不能宣称全绿。 |
| 未覆盖 | 未运行全仓 go test -race、所有平台打包、实际 Redis/PostgreSQL/S3/MCP、真实模型、系统剪贴板或 WebView、长稳和 GC 与帧时间关联。未以逃逸分析或 runtime/metrics 替代已采的 pprof 与 ReadMemStats。 |

## 本地复现

以下适用于 Windows 新 PowerShell 会话和现有编译器。初次 vet 缺 sqlite3.h，按 `apps/desktop/scripts/build-sidecar.mjs:94–121` 使用锁定模块提供的头文件恢复。变量只作用于此进程及子进程。使用无空格的临时目录。Go 二进制与 profile 放在仓库外。

```powershell
$dir = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))).FullName
Push-Location backend
go mod download github.com/mattn/go-sqlite3
$m = go list -mod=readonly -m -f '{{.Dir}}' github.com/mattn/go-sqlite3
Copy-Item -LiteralPath "$m/sqlite3-binding.h" -Destination "$dir/sqlite3.h"
Copy-Item -LiteralPath "$m/sqlite3ext.h" -Destination "$dir/sqlite3ext.h"
$env:CGO_CFLAGS = '-O2 -g -I' + $dir.Replace('\','/')
go vet -mod=readonly ./...
go mod verify
go build -mod=readonly -trimpath -tags 'nopostgres,noredis,nos3,noswagger,nomsgpack,nootlp' -o "$dir/audit-sidecar.exe" ./cmd/server
go test -mod=readonly -count=1 -timeout 150s ./internal/application/compact ./internal/application/conversation ./internal/infra/cache/memory ./internal/infra/llm
go test -mod=readonly -count=10 -run '^TestThinkSnapshotUsesFreshStartedAtPerRound$' ./internal/application/conversation
Pop-Location
python -X utf8 scripts/go-audit-sidecar.py "$dir/audit-sidecar.exe"
```

Python 脚本使用本机已有 psutil 7.2.2 的 Windows 句柄接口。浏览器实验使用本机已有 Node 26、esbuild、Playwright、Chromium、Web 项目依赖和已构建的 `apps/web/out/_next/static`。下列解析命令适用于本地模块可直接解析的环境。若在单独工具目录安装，按[原夹具说明](performance-fixes.md#L85)指定本机路径。仍用上面的 CGO 会话。

```powershell
$esbuild = node -p "require.resolve('esbuild')"
$playwright = node -p "require.resolve('playwright')"
$chromium = node -p "require('playwright').chromium.executablePath()"
node scripts/performance-audit.cjs $esbuild $playwright $chromium --actions
1..3 | ForEach-Object { node scripts/go-audit-bridge.cjs $esbuild $playwright $chromium }
node scripts/go-audit-history.cjs $esbuild
node scripts/go-audit-export.cjs $esbuild $playwright $chromium
node scripts/go-audit-projection.cjs $esbuild
```

压缩锁、存储实验分别通过 perfconcurrency、perfstorage 标签启用，回环流需显式传 -deeix-audit-bridge。原 scripts/performance-audit.cjs:71,888–892 只增加夹具复用入口及直接执行判断。基准及采样的可执行命令分别见[CPU 和内存](go-audit-cpu.md#L69)、[并发与 trace](go-audit-concurrency.md#L57)、[数据库和上传](go-audit-storage.md#L97)、[恢复流](go-audit-stream.md#L128)。长时等待、真实宿主和远端服务尚无可替代的本机测量。运行这些脚本不需要开放 pprof 服务或指定真实数据库。

# 6. 前后端共性性能问题

| 责任边界 | 处理方式 |
|---|---|
| 仅 JS 可先解决 | BRIDGE-PERF-003 取消旧请求，E2E-PERF-001 减少逐事件映射，PERF-006 拆帧，PERF-002 挂载。复制反馈、草稿、Markdown 和 CSV 的本地工作无法靠换数据库消除。 |
| 保持现有契约即可在 Go 内改善 | GO-PERF-001 至 009 的内部算法、SQL 计划、去重顺序、发布编码和准入，BRIDGE-PERF-002 的 Redis 内部往返。涉及 total 语义、轨迹投影或存储结构的扩展方案须单列。 |
| 改变传输契约时须联改 | BRIDGE-PERF-005 按来源 ID 重试、BRIDGE-PERF-004 直接文件响应、BRIDGE-PERF-001 改变增量边界或终态表示。传输优化不必一律改协议，例如导出也可先单独验证 JS 隔离编码。 |
| 可能表现为“点了没反应” | 删除后列表迟迟未刷新、分叉期间读请求等待、长文本搜索延迟、压缩后首段晚到、远端 Redis 逐事件等待。先看连接池、锁、首字和相邻序号间隔，避免将等待误判为界面冻结。 |
| 可能真实占用渲染线程 | 导出同步重编码已实测。恢复/临时回调增加数组工作但未证明每行重绘。过去高亮主线程问题属 PERF-001，标签重排属原生 PERF-022。无证据把复制时的历史卡顿归给 Go。 |

**资源风险观察，暂不升格。** 内存缓存共享锁中每 256 次操作可能清扫，回放窗口 1024 条并不限制完整快照字节。轨迹持久化队列在慢库下可能积压，处理器不响应 context 时可能晚退。idleTimeoutReader 每次底层 Read 可启动 goroutine，依赖关闭 Body 解除慢读，不能按 token 计。流订阅通道 128，活跃事件通道 32，慢订阅者可能被移除。已读路径有取消、退避、定时器关闭、出队清引用、文件和响应体关闭，未证实死锁、无限重试、反馈环、长期 goroutine 或内存泄漏。关闭页面后持久生成允许继续并保留回放，不能直接算作泄漏。

未发现普通正文每段都重写历史、逐 token 写关系库或请求日志、把整会话发给所有窗口的模式。临时历史、多媒体、回放快照、嵌套工具 JSON、终态 DTO 和全量导出有各自契约。上传走 multipart，不能把模型侧 Base64 处理等同于浏览器聊天流。Token 预算、检索、附件整文件读取和并发图像解析仍需有代表性负载，目前没有证据将正则、反射、排序或所有缓存统一归为热点。

# 7. 后续修复计划

1. **先消除长删除对其他请求的阻塞。** GO-PERF-009 单独一批。只改查询计划的候选实现，先做树形、线性、软删除、并发修改、跨租户、回滚和快照一致性对照，再测 10 至 3000 条的计划、事务与并行读等待。不能靠降低可靠性或提高连接数掩盖问题。
2. **长回复和跨端高频工作分批验证。** GO-PERF-001 先做 Responses 适配器等价回放。另批处理 BRIDGE-PERF-003 和 E2E-PERF-001，各自独立回归。固定总字节对照 BRIDGE-PERF-001，只有在实际分段、首字和输入响应数据支持时才改协议。大导出 BRIDGE-PERF-004 单独做格式兼容和主线程验证。
3. **按部署处理数据库、对象和锁。** 优先测 GO-PERF-005、006、008 的真实规模分布。开启压缩才评估 004，启用 Redis 才测 BRIDGE-PERF-002。007 基线很小。先获得 PostgreSQL 计划和真实回环请求时间，再讨论跨方言变化。
4. **内存和长稳。** GO-PERF-002/003 先做不改变输出的微基准。隔离实例在 1/4/8 小时和大量切换、停止、断线后比较堆存活、goroutine 栈、文件句柄、缓存和队列，同一 runID 记录 WebView 长任务、输入、GC 和帧间隔。分开统计冷启动、稳态与取消后回落。
5. **单列高风险方案。** 全文索引迁移、批量分叉映射、按会话重建锁、增量协议与终态压缩、ID 重试、原生多窗口和退出机制均需兼容与回滚方案。未在本轮实施。先补真实桌面多窗口、慢读、恢复、网络延迟和断电边界测试，不能用模拟结果承诺生产收益。
