# 消息生命周期与流式传输审计

本附录对应[主报告](go-performance-audit.md)操作 3、4、5、6、7、24、25。只读审计业务代码。复现使用合成数据。D 表示可见文本增量数，N 表示当前本地消息数，L 为回复总字节。一个上游事件、一个模型 token、一个 HTTP 数据块、一个前端事件和一次 React 提交并非一一对应。

路径简写及深读清单如下。深读指核对下文所列函数的分支与调用关系，未声称整文件逐行检查。

- W 为 `apps/web/features/chat/hooks/`，J 为 `apps/web/shared/api/conversation.ts`，UI 为 `apps/web/features/chat/components/`。
- T 为 `backend/internal/transport/http/conversation/`，深读 `handler_message_send.go`、`handler_temporary_chat.go`、`handler_message_query.go`、`dto_request.go`、`dto_response.go`。
- A 为 `backend/internal/application/conversation/`，深读 `service_message_send.go`、`service_message_preparation.go`、`service_message_send_generation.go`、`service_message_completion.go`、`service_branch.go`、`generation_stream.go`、`service_conversation.go`、`service_temporary_chat.go`、`service_temporary_tools.go`、`service_tool.go`、`service_tool_execution.go`。恢复用例见 `generation_stream_test.go`，临时用例见 `service_temporary_chat_test.go`。
- I 为 `backend/internal/infra/`，深读 `llm/client.go`、`llm/openai.go`、`llm/openai_responses.go`、`cache/memory/generation_stream.go`、`cache/redis/conversation_cache.go`、`mcp/client.go`、R 即 `persistence/postgres/conversation/repository.go`。模型分配细节见[CPU 附录](go-audit-cpu.md)。

## 跨层时序

```mermaid
sequenceDiagram
    participant J as Web
    participant T as Go HTTP
    participant A as Conversation
    participant DB as Repository
    participant P as LLM / MCP
    participant C as 回放缓存
    J->>T: POST 本轮参数或临时历史
    T->>A: 校验、计费授权、取得生成生命周期
    opt 持久会话
        A->>DB: 解析分支、写 pending、加载上下文
    end
    A->>P: 调用模型
    loop 上游事件
        P-->>A: 正文、推理、工具或用量
        opt 持久会话
            A->>C: 检查取消
        end
        A-->>T: 零到多次事件回调
        opt 持久会话且有所有权
            T->>A: PublishMessageGenerationEvent
            A->>C: 校验租约、追加事件和快照增量
            C-->>A: 序号及接受状态
        end
        T-->>J: NDJSON，写入并 Flush
        J->>J: 解码、普通缓冲或直接更新、Markdown
    end
    opt 持久会话
        A->>DB: 更新完成或中断状态、用量等
    end
    A-->>T: 生成结果
    T-->>J: 结算及终态，拦截分支可能提前发终态
    opt 恢复持久会话
        J->>T: GET run stream，snapshot 及可选 after
        T->>A: 订阅并检查活跃状态
        A->>C: 授权、快照、窗口回放与跟读
        T-->>J: NDJSON 快照、未覆盖事件、终态
    end
```

图展示主要成功路径。上游 SSE 与 Web 的 NDJSON 是不同协议。另有运行状态 SSE，不承载正文。工具续轮可再次请求模型。取消、写失败、所有权变化和错误终态详见下文。

### 3、4 · 持久会话发送、流、结算

1. W/`use-chat-message-submit.ts:285,372,413,456,548,939` 的 onSendMessage → submitMessage 建立 AbortController、取令牌、必要时新建会话并维护本地占位，调用 runStream。W/`use-chat-run-stream.ts:65,110–184,245–269` 传本轮正文、模型与选项、附件 ID、父与来源 ID、clientRunID、工具、知识库与 UI 状态。J:1448 → 1433 → 1378–1410 的 streamMessage → postConversationStream 在 JS 同步编码 JSON 后异步 POST `/api/v1/conversations/{id}/messages/stream`，一般一次发送一条长连接。请求量依赖本轮输入和选项，无普通历史消息列表。
2. T/`handler_message_send.go:93–152,318–350` 的 parseSendMessageInput 绑定 JSON、校验工具并读取会话，StreamMessage 做计费授权，以脱离 HTTP 请求取消的上下文取得生命周期，退出时释放。A/`service_message_send.go:40–47,158–196,339–356,410–510,757,824,885–989,1114–1145` 的 StreamMessage → sendMessageInternal 登记运行、选路、按需检索与工具续轮。A/`service_message_preparation.go:29,73,122–173` 的 prepareMessageSendBranch、createMessagePair → R:940/973 创建助手分支或用户与待回复消息对。A/`service_branch.go:142` 的 loadMessageBranchContext 分页读活动祖先，到有效快照可停止，缺快照可追到根。首字前可能等待 DB、检索和模型，分页不能保证总成本与历史长度无关。
3. A/`service_message_send_generation.go:409,472` 的 generate → I/`llm/client.go:657` 的 GenerateStream，以 OpenAI Responses 为例，I/`llm/openai.go:498–546` 的 consumeOpenAIGenerateStream 扫描 SSE → `llm/openai_responses.go:381` 的 applyResponsesStreamEvent 追加文本再回调。长输出累计分配见 GO-PERF-001。A/`service_message_send_generation.go:315–405,281,229` 的 handleStreamEvent 先查取消，将累计用量转为差值，再按事件处理媒体、工具、推理或由 thinkingRouter 分流可见文本，emitVisibleDelta 调用下游。可见文本可能缓留或拆分。A/`service_message_send.go:80–89` 的 canFailoverMessageRoute 约束尝试次数、模型预算、未发可见增量、无副作用及可切换错误，未发现这里无限重试。
4. T/`handler_message_send.go:350–389` 的 onDelta 发 `{"type":"delta","delta":...}`，OnEvent 发轨迹等事件。flushStreamEvent 先同步调用 PublishMessageGenerationEvent 再 json.Marshal、Write 加换行和 Flush。A/`generation_stream.go:121,547–608,625–636,1067–1087` 检查本机租约，对存储副本编码，接受后可加 seq，拒绝时取消本机执行，部分存储或编码错误仍允许实时写出。快照保存与转发语义不同，不能删除必要编码，轨迹重复编码见 GO-PERF-003。I/`cache/memory/generation_stream.go:206–282` 用 c.mu 保护追加、正文构建和通知，外层注册表锁未包住 HTTP 写入。Redis 另见 BRIDGE-PERF-002。
5. J:1320–1375 循环读到 EOF，通过 TextDecoder、extractJSONDocuments（249）、JSON.parse、归一化（216）及回调分发（321）。W/`use-chat-run-stream.ts:177` 的 enqueueStreamText → `use-chat-stream-buffer.ts:178–207,310` 的帧调度 → `use-chat-submit-stream.ts:116–165` 更新当前运行。UI/`sections/chat-area.tsx:277,529,601` 的 ChatArea、ChatMessageRow → UI/`message/message-bot.tsx:448,461` 的 StreamdownRender → 浏览器布局绘制。普通缓冲可降低更新次数，未减少 Go 的上游回调、缓存读写或 Web 解码次数。
6. A/`service_message_completion.go:98–161,294–320` 的 persistSuccessfulMessageGeneration、finishSuccessfulMessageGeneration → R:1241 更新助手完成信息及关联工具、用量。中断由同文件 325–404 的 persistInterruptedMessageGeneration 视条件在独立限时上下文保留部分结果。T/`handler_message_send.go:391–429,201` 通常先 session.Finish，再用 T/`dto_response.go:1268–1310` 的 toSendMessageResponse 发 completed，含本轮用户、助手及元数据提示。可能再次传完整本轮文本，用于校正 ID、内容、用量和终态。错误或审核拦截另走终态，异步审计，defer FinishMessageGeneration 及生命周期释放。W/`use-chat-message-submit.ts:572–683,751` 按分支合并结果、按需刷新元数据或 reload、异常冲刷、清理。

常规正文回调未发现每个 token 新建 goroutine、逐条写 PostgreSQL、逐条写业务日志、遍历历史或发送全量会话。仅普通 delta 的传输量随 L 和事件头总量增长，恢复快照、终态、媒体与轨迹另算。同步回调背压可让上游读变慢，不能由此断定 UI 线程冻结。HTTP 写失败设置 clientDisconnected，后续跳过写出，生成仍可继续以便恢复。浏览器切会话与服务端停止是两种行为。

### 5 · 停止

W/`use-chat-stop-message.ts:15,43–105` 按可见分支找运行。正常持有令牌时以 cancelRequested 防重复，J:1131 的 cancelMessageGeneration POST `/api/v1/conversation-runs/{run}/cancel`，只带运行 ID 和认证，返回 canceled 布尔值。原连接保留以接收部分内容与计费终态。25 秒保护定时器或异常分支才 abort 并按可见性刷新。无令牌可先中止本地请求，无 active 但可见 pending 则尝试取消并 reload。恢复流停止见 W/`use-chat-data.ts:254–269`，可先 abort 本地订阅再请求取消。临时流走 W/`use-chat-temporary-runtime.ts:351` 的 abort，服务端使用请求上下文。

T/`handler_message_send.go:440` → A/`generation_stream.go:98–118,502–525` 的 CancelMessageGeneration 通过共享取消标记和本机 cancel 传播，再按 run 标记 pending 记录。请求可能等待缓存与 DB，跨进程还取决于取消检查和租约。返回成功不保证所有协程已退出。复制剪贴板不取得此锁，切会话、编辑可并发请求，但共享数据库池、缓存或 CPU 的实际等待须另测。

### 6、7 · 重新生成与编辑

- W/`use-chat-message-actions.ts:57–103` 的 onRetryUserMessage 重发用户正文与附件引用，以来源用户创建新消息对。onRetryAssistantMessage 先在 combinedMessages.find 找父用户，随后同样按当前配置经 submitMessage 发送，服务端可复用父消息。两者均走以上发送长连接与终态，区别见 BRIDGE-PERF-005。继续中断回复使用新的继续提示与 default 分支。
- W/`use-chat-message-actions.ts:122–174` 的 saveMessageInPlace → J:1221 的 updateMessage PATCH `/api/v1/messages/{id}`。每次保存发单条 JSON 正文。T/`handler_message_query.go:34` 的 UpdateMessage → A/`service_conversation.go:408–453` 的 UpdateMessageContent 检查权限及状态，排除 pending，R:1128–1168 事务修改单条、回读，补充附件、反馈与轨迹等。等待返回单条 MessageDTO 后 replaceMessage，成本含事务、读取和解析，未发现重写全会话。用户编辑重发则带 edit 来源走完整生成。
- 临时 W/`use-chat-temporary-runtime.ts:685–763` 的 retryMessage 截至原轮前的历史，复用本地附件并替换尾段，走 submitTurn。原地保存仅更新本地消息与历史，编辑重发走临时流。

### 临时会话的独立边界

W/`use-chat-temporary-runtime.ts:168–225,371,446–509,764` 的 submitTurn → prepareTemporaryRequestHistory 取含本轮在内最后 99 条和限定附件。J:1457–1492 的 streamTemporaryChatMessage 每轮 POST `/api/v1/temporary-chat/messages/stream`，JSON 或携文件的 FormData。临时历史、附件可能跨轮重传，服务端没有普通消息存储可供按 ID 重建，不能直接定为冗余。T/`handler_temporary_chat.go:22,36–149,150–241,273` 的 StreamTemporaryChatMessage、bindTemporaryChatRequest 对 JSON 限 8 MiB，multipart 有额外上传预算。A/`service_temporary_chat.go:18,55,95,170,216,393–446` 校验最多 100 条、合计 100 万字符等，处理请求级附件、临时轨迹与路由。A/`service_temporary_tools.go:34,67–99,164–178` 的 runTemporaryGeneration 调 GenerateStream 和可选工具。这里直接写 NDJSON 并 Flush，绑定请求上下文，无上述普通消息入库和运行回放流程，仍有计费、审计等操作。UI 按本地数组更新，见 E2E-PERF-001。

### 24 · 活跃运行与断线恢复

- W/`use-chat-run-state.ts:109–204` → J:969 的 streamActiveConversationRuns → T/`handler_message_send.go:459–542` 的 StreamActiveMessageGenerations。GET `/api/v1/conversation-runs/stream` 使用 SSE，订阅时发活跃运行快照，增量通知外每 20 秒补快照。开销随活跃数增长。前端重连带退避、抖动、focus/online 和清理逻辑。不能把它计作每段正文的二次广播。
- W/`use-chat-data.ts:290–357,400–456,498–534` 发现待恢复运行 → J:1145 的 resumeMessageGenerationStream GET `/api/v1/conversation-runs/{run}/stream?snapshot=true`，有断点时附 after。T/`handler_message_send.go:559–644` 的 ResumeMessageGenerationStream 写 NDJSON，每 5 秒检查活跃状态。A/`generation_stream.go:21–33,650–762,1120–1206` 的 subscribeStore、readStoreEvents 校验所有者，读窗口及正文、思考快照，复核所有者，过滤已覆盖事件后按序跟读。默认事件窗口 1024、订阅通道 128、阻塞读 5 秒、保留 15 分钟，租约 30 秒且每 10 秒续期。慢消费者会反压跟读，事件数上限不能约束完整快照字节。一次恢复可传累计正文、思考及窗口事件，随后主要传增量。
- 前端 onTextSnapshot 替换基线，onDelta 累加内容，以关闭、abort 和会话 ID 保护 UI。正常完成或未中止异常均可能 reload。effect 退出 abort 并清理断点。此处没有重新发起模型生成。长对话 reload 的历史读取成本与回调成本应分开采集。

### 25 · 工具与插件

W/`use-chat-run-stream.ts:110–184` 发送选中工具，模型请求工具后，A/`service_tool_execution.go:63–218,273,295,489` 的 executeAssistantToolCalls 依次校验、依据 ledger 复用匹配结果、限制结果预算并按分支持久化。A/`service_tool.go:26–55,146–216` 的 executeToolCall、executeWithToolLimiter、callMCPWithRetry 通过通道限并发并可等 ctx，重试有次数限制及按尝试次数增加的 100 ms 退避。I/`mcp/client.go:80–125,134–202` 的 CallTool 在成功路径发 initialize、notifications/initialized、tools/call 三次 JSON-RPC HTTP 请求，参数含工具名、参数和上下文元数据，读取有 8 MiB 限制并关闭响应体。工具结果返回模型，轨迹经 OnEvent → 前端 onProcessUpdate，详情可另取 J:1042 的 getConversationToolCallDetail。此链可能延长续答，未证实用户可感卡顿。未调用真实 MCP。会话复用需证明认证、状态隔离、取消、副作用和服务端协议兼容，仅作观察。

## 三项发现

| 问题编号 | 严重程度 | 证据等级 | 涉及功能 | 所属层级 | 源码位置 | 性能根因 | 是否影响 UI | 修复风险 | 验证状态 |
|---|---|---|---|---|---|---|---|---|---|
| BRIDGE-PERF-002 | P2 | B | Redis 持久流 | C/F/G | A/service_message_send_generation.go:323，I/cache/redis/conversation_cache.go:1024,1073 | 写出前串行等取消检查和事件追加 | 间隔可能拉长，不直接占 JS | 高 | PERF-019，待独立 Redis |
| BRIDGE-PERF-005 | P3 | B | 持久助手重试 | F | W/use-chat-message-actions.ts:76，A/service_message_preparation.go:47 | 重发会被父记录覆盖的字段 | 长输入增加编解码，卡顿未证实 | 中 | 待兼容协议测量 |
| E2E-PERF-001 | P2 | A | 临时与恢复 | A/I | W/use-chat-temporary-runtime.ts:271,497，W/use-chat-data.ts:400,414 | 每次文本事件重建消息数组 | 同步 JS 工作已测，绘制影响未测 | 中 | PERF-010，函数级已测 |

### BRIDGE-PERF-002 · 持久流 Redis 等待

`handleStreamEvent → isMessageGenerationCanceled → IsGenerationStreamCanceled` 使用 `c.client.Exists(ctx, generationStreamCancelKey(runID)).Result()`。产生可见事件后 `publishWithLease → AppendGenerationStreamEvent` 再等 `appendGenerationStreamEventScript.Run(...)`。I/`cache/redis/conversation_cache.go:87–143,1024–1073` 的脚本用 APPEND 维护增量正文，以 XADD 保留事件，校验租约。以回调数 M、发布数 P 计，此路径对应 O(M + P) 次逻辑缓存操作，正文快照空间 O(L)。不能将其换算成固定每 token 两个网络包。并发分流还受连接池、Redis 排队和客户端写速度影响。未见等待随进程存活时间必然累积。

本机未找到独立 redis-server，未测 Redis RTT。后续以隔离缓存和合成流对比内存、Redis 加 0/1/5 ms 延迟、单流和多流，用同一 runID 记录回调、取消查询、追加、Flush 和浏览器收到各序号的间隔及 P95。各进程分别测时，禁止直接相减异源时钟。检查取消、失租、快照、重放、连接故障与拒写。若等待占比高，再评估在原子追加中校验取消，同时保留无输出回调的及时取消。不得直接去掉检查或更改顺序。

### BRIDGE-PERF-005 · 已存储助手重试的重复入参

W 的 `content: parentUser.content.trim()` 和 `currentAttachments: toPendingAttachments(parentUser)` 经常规发送上传正文、附件 ID。T/`dto_request.go:114–124` 要求 content。A/`service_branch.go:124–131` 识别来源为助手时设置 ReuseUserMessage，A/`service_message_preparation.go:47–50,122–127` 执行 `input.Content = branchState.ReuseUserMessage.Content` 并从存储快照还原 FileIDs，只创建新助手。每次重试有一次最多 O(N) 的本地查找，正文与 ID 编解码随父消息大小线性增加，不传完整附件二进制。没有逐增量、随在线时间累加的证据。未测实际字节与延迟。仅可考虑前后端同时支持按来源 ID 重试，保留旧客户端、权限、原文校验、附件、审核、计费与模型设置。对比短文、长文、多附件、来源已删除及越权拒绝分支的请求字节和结果，不能直接删必填字段。

### E2E-PERF-001 · 临时及恢复流的增量更新

临时 `updateMessage → replaceMessages(messagesRef.current.map(...))`，恢复 `onDelta → updateResumeState → prev.messages.map(...)`。Go 传来的每个可见 delta 都可触发一次新数组，其他消息保留引用。同步执行所有 updater 时 O(ND) 遍历，单次新数组 O(N)，不代表 O(ND) 常驻内存，也不代表历史行全部重绘。N 为本地数组大小，临时传给 Go 的 99 条限制不能约束本地数组。旧 PERF-010 评为 P1，此处按压力样本回调累计耗时及尚无真实绘制证据暂评 P2。

Node v22.22.0、esbuild 0.25.12，`scripts/go-audit-projection.cjs` 在本地从上述 TS 按锚点提取实际回调，模拟 useCallback 及立即执行 setter。每条路径预热后，每规模 5 轮计时取中位，另一次独立计数。1,000 个不同 16 B ASCII 增量连续送入，恢复在计时前发基线快照。断言内容、顺序、未更改消息引用、恢复中止与跨会话保护。没有模拟 React 批处理、DOM、UI 调度、浏览器网络或真实会话，没有将 3,000 条样本当作默认打开规模。

| 本地消息含尾行 | 每路径实测访问数 | 临时累计 ms | 恢复累计 ms |
|---:|---:|---:|---:|
| 10 | 10,000 | 0.202 | 0.293 |
| 100 | 100,000 | 0.682 | 0.659 |
| 500 | 500,000 | 3.129 | 3.312 |
| 1,000 | 1,000,000 | 6.181 | 6.859 |
| 3,000 | 3,000,000 | 19.227 | 18.609 |

这只证明累计更新工作。可先在 JS 端按 run 复用普通流的帧缓冲，保证快照替换、增量顺序、终态冲刷、取消和切换隔离，后续同序列浏览器回放核对内容与提交次数、输入响应、长任务和绘制。仅优化 Go 不会删除该数组遍历。

## 复现和验证边界

在仓库根使用已有的 esbuild 模块目录或在可解析该模块时省略参数。Go 环境见 [CPU 附录](go-audit-cpu.md)。

```powershell
node --check scripts/go-audit-projection.cjs
node scripts/go-audit-projection.cjs $esbuild
Set-Location backend
go test -mod=readonly -count=1 -run '^TestGenerationStreamRegistry|^Test(Validate|Stream|Strip|Enforce|Resolve)Temporary' -v ./internal/application/conversation
```

Go 25 个 Registry 和 9 个临时顶层用例通过，包耗时 0.574 s。覆盖窗口截断后快照、旧协议、快照接实时的顺序和去重、所有权、关闭、取消、临时图片和文档释放与用量。它们验证服务及替身的行为，不能替代实际 Redis、真实浏览器与 Go 联合恢复、数据库事务或付费模型延迟测量。
