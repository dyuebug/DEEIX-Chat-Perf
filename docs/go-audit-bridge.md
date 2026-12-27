# 会话、设置、附件与导出跨端调用附录

2026-12-27。下表是重点核对过的函数及调用点清单。为缩短路径，W 指 `apps/web/`，G 指 `backend/internal/`，R 指 `apps/desktop/src-tauri/src/`。C 指 W `shared/api/conversation.ts`，H 指 G `transport/http/conversation/`，S 指 G `application/conversation/service_conversation.go`，P 指 G `infra/persistence/postgres/conversation/repository.go`。P 是代码目录名，不据此推断实例一定使用 PostgreSQL。

## 共同的通信层

W `shared/platform/desktop-session.ts:24` 注册 `readServerOrigin`，`shared/platform/desktop-shell.ts:25–43` 获取服务器信息，本地使用正在运行的 sidecar，远端可指向所选服务器。W `shared/api/http-client.ts:110–171,245–280` 组 URL、设置授权与 signal，通过 fetch 发出 HTTP。普通对象在 buildRequestInit 同步 JSON.stringify，FormData 走 multipart。经 `shared/api/authed-client.ts:30–70` 的 authedRequest / authedFetch 交给 withAuthRetry。普通 JSON 经 await response.json 和 readEnvelope 进入前端状态，文件和导出流另述。HTTP 等待会延长操作完成时间，不能从 Promise 推断 JS 是否在序列化阶段占用主线程，也不能把所有 JSON 解析都认定在 JS 主线程完成。

下表路径均省略 `/api/v1`。频率按一次成功操作、无认证刷新和网络重试计。Go 路由由 H `router.go:10–69` 注册。除特别指出的锁和事务，未在这些控制器的外层看到跨请求全局互斥，数据库池、单连接串行、事务等待及网络带宽仍可能共享。语义规模用于非实测处，不能当作实际传输字节。

## 操作 8–14

| 操作 | JS 入口、请求频率与发送规模 | Go 方法、数据访问及并发边界 | 响应、刷新与影响 |
|---|---|---|---|
| 8 删除消息 | W `features/chat/hooks/use-chat-message-actions.ts:201–224` onDeleteMessage → C:1252 deleteConversationMessage。DELETE /conversations/:id/messages/:message_id，仅两个 ID | H `handler_message_delete.go:28` DeleteMessage → G `application/conversation/service_message_delete.go:20–70` 查会话与消息、拒绝 pending 和根消息 → G `infra/persistence/postgres/conversation/repository_message_delete.go:19–113` DeleteMessageAndReparentChildren 在事务中申请 UPDATE 锁、收集子树、重挂、删除及失效快照。锁效果取决于 SQL 方言 | 返回重挂计数。await 后 reload 触发第 13 项，成功路径通常再取一次尾页。没有上传全部消息。长子树影响事务，入口未见直接阻塞 UI。需要回归删除已加载旧页中的消息后局部状态是否收敛 |
| 9 新建会话 | W `features/shell/components/sections/project-layout.tsx:60–66` handleCreateConversation 先导航 /chat。首次持久发送 `features/chat/hooks/use-chat-message-submit.ts:456` → `entities/conversation/hooks/use-conversation-sidebar-list.ts:487–501` prependNewConversation → C:651 createConversation，POST /conversations 一次，title、model、projectID。无显式模型时 `entities/conversation/lib/conversation-default-model.ts:35–70` 可能依次取目录、设置和默认候选 | H `handler_conversation.go:34–59,164–173` CreateConversation / GetConversationDefaultModelCandidate → S:53–107 校验项目/默认模型，P:68 CreateConversation 插入元数据 | 单条 DTO → upsertConversation → 继续提交。首次发送等待创建成功，点击空白页本身不等于发出 POST |
| 10 切换会话 | W `features/shell/hooks/use-shell-sidebar-navigation.ts:23–37` 导航，`features/chat/hooks/use-chat-data.ts:31,74–165` useChatData 清空切换状态并发出一次尾页。未在侧栏找到元数据时 `features/chat/hooks/use-chat-loaded-conversation.ts:13–40` loadConversation → C:666 getConversation，GET /conversations/:id | H `handler_conversation.go:189–207` GetConversation → S:341 GetConversationByPublicID → P:377 单条查询。消息页另走第 13 项。未见此处与运行注册表共同持锁 | 元数据和尾页分别回填，当前页渲染。旧结果被过滤，旧请求仍在，见 BRIDGE-PERF-003 |
| 11 删除会话 | W `features/shell/components/navigation/nav-recents.tsx:179` 或 `features/chat/hooks/use-chat-conversation-actions.ts:129` → `entities/conversation/hooks/use-conversation-sidebar-list.ts:849–870` deleteByPublicID → C:778 deleteConversation，DELETE /conversations/:id，附删除文件选项 | H `handler_conversation.go:589–620` DeleteConversation → S:499 → P:660 DeleteConversationByPublicID。选删除文件时 G `application/conversation/service_file_cleanup.go:12–41` deleteConversationFiles 对每个候选串行调用 `application/upload/service.go:514–565` DeleteFileIfUnreferenced | 回删除标记、文件计数与配额。前端等待成功才移除列表项、发送文件失效和 sidebar change，并异步 refreshStarredWindow。请求小，候选文件多时可能慢，不意味着同步卡死 |
| 12 搜索会话 | W `features/shell/hooks/use-shell-navigation-search.ts:22–23,103–215` 250 ms 后 C:488 searchConversations，GET /conversations/search，关键词与分页。每页 20（W `features/shell/model/navigation-search.ts:11`），空查询有短期缓存，清理时 abort；`use-shell-search-preview.ts:9–10,50–102` 240 ms、24 项缓存、C:513 GET /conversations/:id/messages/preview | H `handler_conversation.go:125–148` SearchConversations → S:128–158 → P:160 ListConversationsForSearch 取 limit+1 判 hasMore。H `handler_message_query.go:282` ListConversationPreviewMessages → S:17–18,327–337 → P:2276 ListLatestBranchPreviewMessages，最多回溯 100 层展示 10 条 | 结果页和预览独立刷新。非每个字符都拉全量聊天记录。PERF-017 的正文搜索成本与缓存命中率需单独测量 |
| 13 首屏和普通历史 | W `features/chat/hooks/use-chat-data.ts:13,119–145` load → C:1068–1098 listMessagesPage，GET /conversations/:id/messages，page=1、page_size=30、tail=true、trace=summary | H `handler_message_query.go:164–235` ListMessages → S:341 查公开 ID → S:304–324 ListRecentMessages 再按用户/内 ID 校验，P:2357 计数和尾页，批量补反馈、过程及 UI。存在 runID 时 S:615 再校验归属并 P:2169 查运行，handler 末端才 SummarizeMessageProcessTraces | total + 最多 30 条 DTO，含完整正文。setState 拼接保留的旧范围并刷新消息。多次归属校验属于可测重复查询，不能直接删除鉴权。关联 PERF-016/018 |
| 14 大历史上翻 | W 同文件 :180–246 loadOlderMessages，最旧 ID 作 before_id，页长 30，trace=summary，loadingOlder 阻止并行重复加载 | H 同一 ListMessages 优先 beforeID → S:184–207 ListMessagesBeforeID → P:1464，重复计数、关联补齐和归属校验同上 | 逐页 Set 去重、数组前插，客户端每轮处理已加载范围。线性上翻 3000 条可达 100 页，不计重载及分支变化。前端 DOM 见 PERF-002，服务端页查询 PERF-016，详情裁剪 PERF-018 |

## 操作 16–21

| 操作 | JS 入口、请求频率与发送规模 | Go 方法、数据访问及并发边界 | 响应、刷新与影响 |
|---|---|---|---|
| 16 修改聊天设置 | W `features/settings/hooks/use-settings-chat.ts:79–103` persistSetting → `entities/user-settings/model/user-settings-store.ts:216–277` updateUserSettings，乐观更新并通知 → `shared/api/user-settings.ts:14–25` patchUserSettings，PATCH /user/settings 一次，发送变更键值 | G `transport/http/usersettings/handler.go:54–71` PatchSettings → `application/usersettings/service.go:163–211` 校验、Upsert、条件刷新缓存后 ListSettings → `infra/persistence/postgres/usersettings/repository.go:24,46` | 成功回整份设置映射，按请求序号合并再通知，失败按键回滚。改单项会重读全量设置，但规模与会话正文无关。W `features/chat/hooks/use-chat-model-control-placements.ts:31` 某些值先转 JSON 字符串再装进 settings，兼容字符串契约，未证实明显成本 |
| 17 切模型 | W `features/chat/components/app-chat-area.tsx:906` → `features/chat/hooks/use-chat-model-options.ts:443–472` selectPlatformModelName 本地设置，普通切换无独立 PATCH。loadModelCatalog 复用在途 Promise，并行 `shared/api/model.ts:4` GET /models、`shared/api/settings.ts:32` GET /settings/model-option-policy | G `transport/http/channel/handler.go:68–89` ListPublicModels → `application/channel/service_model.go:70–121,174–199` ListActiveModels，读锁命中时克隆；未命中按 mode、generation 合并在途刷新，独立 10 秒 context，`infra/persistence/postgres/channel/repository.go:475` ListModels。另补个人模型，策略由 `transport/http/settings/handler.go:230` 处理 | 目录随可见模型数量增长。选择立即更新控件，创建或发送携带所选模型。设置默认模型另走 16。目录慢主要影响初始化和刷新 |
| 18 上传图片 | W `features/chat/hooks/use-chat-attachments.ts:233–300,327–382` onUploadFiles → `shared/api/file.ts:82–119` uploadFile。持久会话每图一次 POST /files，FormData file + purpose，`shared/lib/bulk-action.ts:179–186` 默认并发 4。网络错误最多两次额外尝试，不含鉴权 | H `handler_file.go:38–102` UploadFile 限请求体、打开后 defer Close → G `application/upload/service.go:196–354,965–1002` UploadFile / saveUploadedFile 先落临时文件、Store.Put，随后按用户、摘要与大小准入复用，P:2766 记录对象和额度。图像 OCR 关闭时可直接 ready | 返回文件信息、复用和配额，appendAttachmentsForKey。截图上传沿用同路径，PERF-023 只缩短采集占用。临时模式选择时保留 localFile 和对象 URL，发送时才附文件 |
| 19 上传其他文件 | 持久同 18。W `features/chat/hooks/use-chat-attachments.ts:86–157` 对处理中的 ID 以 1500 ms 基准轮询，`entities/file/hooks/use-file-processing-status-polling.ts:56–143` 防重、隐藏暂停、失败退避，`shared/api/file.ts:243–267` POST /files/processing/statuses | G `application/upload/service.go:369–399,706–710` 同内容 gate 可取消，`application/processing/service.go:309,620` 初始化处理、GetFileProcessingStatuses，H `handler_file.go:211–231` 批量状态接口 | 文件本体不随状态轮询重发，按返回状态更新。临时发送 W `features/chat/hooks/use-chat-temporary-runtime.ts:185–196` → C:1461–1480 multipart 内有 payload、索引和文件 → H `handler_temporary_chat.go:150–241` 解析及清理。临时请求可能附选中的历史文件，不能按持久模式只传 ID 估算 |
| 20 打开附件 | W `entities/file/hooks/use-file-preview-dialog.ts:41–99` 打开预览，默认 `shared/api/file.ts:200–218,68–78` fetchFileContent → GET /files/:file_id/content，未用自定义 loader 时一次。临时本地文件可走 W `features/chat/hooks/use-chat-temporary-runtime.ts:355–359` loadAttachmentContent | H `handler_file.go:489–512` GetFileContent → G `application/upload/service.go:619–670` OpenFileContent → P:2523 查授权对象、store.Open、P:2577 TouchFileObjectLastAccessedAt 同步 UPDATE；G `transport/http/filecontent/writer.go:16–39` io.Copy 流出，defer Close，私有缓存 60 秒 | 前端 await 整个 Blob，文本再读 text()，创建 URL 后设置 ready，过期时 abort/revoke。服务端每次实际到达的打开有写库成本；此 writer 未见按 Range 分段。PERF-009 与 012 属于载入后的渲染 |
| 21 导出与导入 | W `entities/conversation/hooks/use-conversation-export.ts:15–28` 或 `features/recent/hooks/use-recent-page.ts:482` → C:679 exportConversation，GET /conversations/:id/export。批量 `use-recent-page.ts:309–331` onExportAll → C:692 exportAllConversations，GET /conversations/export | H `handler_conversation.go:223–247,268–325` ExportConversation / ExportAllConversations → S:210–295 → P:1536 全消息及 P:2169 批量运行。全量导出按 50 个会话分批 P:887，逐会话编码 NDJSON、Flush，末尾 manifest | 单会话 JSON 再格式化见 BRIDGE-PERF-004。全部导出等 response.blob()，W `shared/lib/export-download.ts:12–47` 最多读取末 1 MiB 清单，展示部分失败或成功。R `downloads.rs:17–53` on_download 持短锁记录文件名，向来源 WebView 发 downloads:finished，未见把整个导出再经 invoke 发给 Go。路由和客户端未找到聊天 JSON/JSONL 文件导入入口。分享克隆 H router.go:37 与导入文件不同 |

## BRIDGE-PERF-003 · 切换会话后的旧历史请求

P2，A，F/C/G，修复风险中。W `features/chat/hooks/use-chat-data.ts:74–165` 中 `const token = await resolveAccessToken()` 后直接进入 `await listMessagesPage(...)`，只在返回后判断 `if (cancelled) return`。C:1089–1095 仅传 accessToken。已离开的页面不会把迟到结果覆盖到当前页，但令牌解析时已经切换的请求依然能发出。上翻 :219–228 也只在返回后校验会话 ID。该问题和 PERF-016/018 单页成本叠加。

**实验**　`scripts/go-audit-history.cjs` 提取真实加载 effect 和请求构造，模拟 React 调度、凭证与 HTTP 解码。5 次挂载，前一 effect 均先清理，按相反顺序返回，每页 30 条消息、每条 4096 个 ASCII 字符。凭证即刻可用与五次切换后再放行两组均发出 5 次，合成 JSON 620725 字节，其中过期四页 496580 字节。最终状态均为 c5。字节是无信封、无压缩的夹具大小，未连接 Go；仅证实额外请求与解码机制，未测真实带宽、SQL 执行数或 UI 阻塞。

若 K 次快速切换、每页 B 字节，最坏累计 O(KB)，同时在途可放大临时占用，未见长期泄漏。建议令牌返回后检查取消状态，并给首屏和上翻分别透传 AbortSignal，保留旧结果过滤防竞态。已有 Go handler 使用请求 context。按慢网、身份刷新、A→B→A、断线恢复与上翻锚点验证。取消传播不能保证已执行的数据库工作全部回收。

## BRIDGE-PERF-004 · 大型单会话导出重复编码

P2，A，F/A，修复风险中。S:210–247 装配完整导出，H handler_conversation.go:247 以 JSON 信封返回，经 http-client.ts:279 解码。W `entities/conversation/lib/conversation-export.ts:35–47` downloadConversationExport 又同步 `JSON.stringify(data, null, 2)`、构造 Blob 与下载链接。成本随单次消息总字节 O(B) 增长，临时同时持有对象、格式化字符串及 Blob。没有额外 Go 互斥锁证据，也没有第二次网络往返。用户可能在收到响应后短时无法交互。

**实验**　`scripts/go-audit-export.cjs` 在 Chromium 147.0.7727.15 无头独立页面执行真实函数，禁用链接导航，使用每条 4096 个中文字符的合成消息。预热一次后五次，输入 JSON.parse 在计时外。同步函数中位和生成字节分别为 10 条 0.8 ms / 123459，100 条 2.8 ms / 1233790，500 条 28 ms / 6168990，1000 条 25.2 ms / 12337991，3000 条 67.5 ms / 37015991。最大档五次 65.2、67.5、72.6、65.2、79.2 ms。中间档存在抖动，不外推精确斜率。未测实际 Go 生成、下载或原生写盘。

优先评估保留旧 JSON 路由并增加直接返回相同导出文件语义的下载模式，客户端读二进制响应，避免再次解析和序列化。也可先隔离客户端格式化，需计入结构化克隆。必须核对导出版本、字段、时间、转义、权限、失败响应、文件名和原生通知。全量导出的 NDJSON 流已分批，不能套用单会话计时结论。

## 离线复现

从仓库根目录运行，Node 26.12.1、esbuild 0.25.12。三个路径参数指向已有本地模块和 Chromium 可执行文件，不传时尝试按环境解析默认依赖。不会请求生产服务。

```powershell
node scripts/go-audit-history.cjs $esbuild
node scripts/go-audit-export.cjs $esbuild $playwright $chromium
```
