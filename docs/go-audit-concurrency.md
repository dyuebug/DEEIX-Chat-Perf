# Go 并发、资源与后台任务审计附录

2026-12-27，Windows amd64，Go 1.26.11，Ryzen 9 9950X，路径从 `backend/` 起算。下列定位是深入检查的函数及调用方，未宣称逐行审查整个包。实验仅使用合成消息、本地存根与内存缓存，未调用真实摘要服务。

## GO-PERF-004 · 不同会话压缩互相等待

P2，A，D/G，修复风险中高。已确认条件性锁等待。用户可能感到发送后迟迟没有首段内容，或已取消的操作迟迟没有完成清理。锁不在 WebView 线程上。默认 `internal/infra/config/config.go:732`、`internal/application/settings/registry.go:136` 均关闭上下文压缩，实际部署配置未知。

从 `internal/application/conversation/` 的 `service_message_send.go:451–500` 可见，启用压缩且越过输入预算时，同步调用 `MaybeCompactConversation`。结算后 `service_post_billing.go:25–104` 的 `runPostBillingTasks` 也可通过 `background.Go` 在独立 60 秒上下文内执行同一服务。由 `service.go:336` 注入 `callCompactLLM`。关键段位于 `internal/application/compact/service.go:71,122–142,193–249,431–504`。

```go
lock := &s.compactionLocks[input.ConversationID%uint(len(s.compactionLocks))]
lock.Lock()
defer lock.Unlock()
```

64 槽保护同会话快照顺序，临界区跨越 GetLatestContextSnapshot、覆盖范围与 token 计算、buildCompactionSummary 的可选模型调用、CreateContextSnapshot 和 UpdateConversationCompactedAt。不同会话对 64 取模相同也会排队。锁数组 O(1)，计算随覆盖消息和文本增长，等待由前序同槽持锁时间及排队数量决定。没有证据表明运行时长本身会加重等待。请求 context 到期无法打断 Mutex.Lock，获得锁后才能走到可取消的仓储操作。

**实测**　`internal/application/compact/lock_perf_concurrency_test.go` 使用真实服务、六条消息、强制触发压缩、无数据库等待的仓储存根。会话 1 摘要挂起，开启 80 ms 定时放行。对照会话 2 五次返回值均低于本轮时钟分辨率。同槽会话 65 配置 5 ms deadline，观测到期 5.37–5.77 ms，实际返回 80.13–80.51 ms，中位 80.3974 ms，均返回 deadline exceeded。每次 deadline 采样都有一个压缩栈等待 Mutex，goroutine 总数 3 → 5 → 3。五次累计 mutex profile 解锁归因 401.17 ms，block profile 获取锁等待 401.19 ms，执行 trace 同步等待 401.18 ms。三者观测同一等待，不能相加。其他 channel 和 select 等待包含测试门闩。80 ms 来自实验注入，不能据此推出生产发生频率或用户真实延迟。

**建议**　先记录压缩等待分布与同槽不同会话冲突次数，再评估按会话键管理可取消的互斥准入、引用归零后回收。保持同会话顺序与快照复核，不直接删除锁。回归同会话复用、跨会话并行、取消后禁止过期快照写回、失败与重试及大量键回收。无需调整前端即可消除该等待。

## 流、取消、共享资源和背压

| 位置 | 保护范围、退出和风险判断 |
|---|---|
| `internal/application/conversation/generation_stream.go:20–27,318–393,396–526,578–613,982–1042` | registry.mu 保护本地生命周期与登记，注册后每个活跃运行启动独立 worker，10 秒续 30 秒租约，最长 2 小时，退出停 ticker 和 timer。取消先写共享标记成功才进行本机取消，远程缓存慢会推迟停止。关闭先取消生命周期，再分阶段等待登记、运行、事件和完成 worker。等待与主要缓存操作在锁外。 |
| `internal/application/conversation/generation_stream.go:650–762,803–957` | 订阅先读保留窗口及快照，再启动 readStoreEvents，缓冲 128，发送可被 ctx.Done 打断。慢消费者能让自己的读取等待，未发现阻塞持锁扇出。完成失败走退避和共享重试 worker。 |
| `internal/application/conversation/generation_active_stream.go:14–19,119–289` | 活跃事件总线按 registry 初始化，started/finished 经 userID 扇出。持锁 select 非阻塞写 32 项通道，满时关闭并移除慢订阅者。HTTP 对账见 `internal/transport/http/conversation/handler_message_send.go:510`，20 秒一次。 |
| `internal/infra/cache/memory/cache.go:12–40`、`generation_stream.go:157–289,315–389,445–470`、`maintenance.go:5–110` | 单 Cache 互斥锁保护流、设置、队列、RAG、限流等，追加会唤醒流与共享通知。已有流等待专属通知，缺失或过期才等共享通知。select 前已释放锁。每 256 次进入 maybeSweepLocked 会持锁扫描多个表，按操作计数，空闲期间到期条目可能保留到下次清扫。真实规模下的清扫争用未验证。 |
| `internal/application/conversation/service_trace.go:881–957` | persistQueueMu 只保护入队、出队和 worker 状态。I/O 在解锁后，出队清零引用。切片未见硬上限，慢数据库可积压序列化任务。尚未据此证明泄漏。 |
| `internal/infra/llm/client.go:705–739`、`openai.go:133–163` | idleTimeoutReader 每次 Read 启动 goroutine 与容量 1 的结果通道，按底层 Read 计，不能等同逐 token。超时只结束外层等待，依赖响应 Body 关闭解除底层读取；OpenAI 入口已 defer Close。自定义慢 Reader、持续停流和真实连接退出仍需验证。 |
| `internal/application/processing/service.go:1303–1336` | 提取任务先启动 goroutine，等待方 select 可取消，结果通道容量 1。底层解析器若不响应 context 仍可继续消耗资源，未见必现泄漏。 |

**内存流读取微基准**　`internal/infra/cache/memory/stream_perf_concurrency_test.go` 预填后，从倒数第二个游标取末条。真实 ReadGenerationStreamEvents 在锁内由 generationEventsAfter 从头扫描，随保留事件数线性增长。每档三轮中位，含结果切片分配，不含网络和任何等待者。普通生成窗口上限 1024，8192 是活跃导航总线的上限。不能从该基准推定真实锁争用。若未来测出明显占比，可评估用序号二分起点，保持窗口截断、重置后序号连续性及 limit 语义。

| 保留事件 | 10 | 100 | 500 | 1000 | 1024 | 8192 |
|---|---:|---:|---:|---:|---:|---:|
| ns/op | 49.20 | 94.76 | 306.6 | 571.2 | 595.4 | 4295 |
| B/op | 48 | 48 | 48 | 48 | 48 | 48 |
| allocs/op | 1 | 1 | 1 | 1 | 1 | 1 |

## 启动和退出时的任务

`internal/app/app.go:580–597,670–725,762–813` 的 NewAppWithOptions 先同步 ReconcileIndex，再启动以下 worker，调用 LoadModelCatalog。Serve 在信号或父进程退出时 BeginDrain，HTTP 排空超时后强制关闭，随后取消后台 context。Close 先停审核，给 `internal/shared/background/background.go:14–64` 跟踪的分离任务 5 秒排空，再关会话服务、缓存、Geo、空闲 HTTP 连接、SQL、追踪及日志。Wait 的上限只约束等待者，直接 go 启动的任务也不自动加入此 WaitGroup。

| `internal/application/` 下位置 | 启动与空闲行为 |
|---|---|
| `embedding/service.go:82–96,172–205`、`processing/service.go:115–129,823–835,958–968,1062–1070` | 重建派发、每分钟停滞巡检。条件满足时 1 个处理 worker 与 4 个嵌入 worker，任务在途才每 15 秒续租。 |
| `conversation/service_file_pipeline.go:20–50`、`conversation/service_cache.go:20–21,143–160` | 会话服务启动处理队列、上下文产物清理（周期 24 小时）与内存缓存清理（1 分钟）。 |
| `contentmoderation/service.go:23,160–198`、`contentmoderation/cleanup.go:13–40` | 64 个物理 worker，有逻辑并发与队列准入。每 6 小时清理，每 10 秒恢复或重试，ticker 在退出时 Stop。常驻 worker 数量不能直接换算 CPU。 |
| `channel/service_model_icon_asset.go:32,92–104`、`channel/service_model_catalog.go:163–254` | 图标按小时清理，目录过期按需刷新。refreshMu 保护拉取，关注并发刷新排队，不是所有模型读取都要等待拉取锁。 |
| `secretrotation/service.go:66–70` | 有旧密钥配置时启动存量轮换，条件性工作。 |

没有从已读链路看到复制事件与 Go 共用锁，未发现可复现的死锁、持续 Goroutine 增长或无消费者永久阻塞。上述实验只覆盖特定包和窗口，未测长时间空闲 CPU、真实上传中断、网络分区或跨进程退出。建议在隔离实例对 1/4/8 小时的 goroutine 栈、缓存条目、队列深度、活跃连接与 GC 后保留量进行对照。

## 本地复现

在 `backend` 目录用 PowerShell 7.4+ 运行。输出只进入本地临时目录，不开放端口。Windows CGO 编译若缺少 SQLite 头，按项目 sidecar 构建脚本准备匹配头文件，给当前进程的 CGO_CFLAGS 增加其目录。锁实验由 perfconcurrency 构建标签显式启用，包含 profile 采样成本。定向竞态检测在三个包均通过，耗时不作性能基线。

```powershell
$d = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))).FullName
go test -mod=readonly -tags perfconcurrency ./internal/application/compact -run '^TestAuditCompactionShards$' -count=5 -timeout 30s -v -o "$d/compact.test.exe" -mutexprofile "$d/mutex.out" -mutexprofilefraction=1 -blockprofile "$d/block.out" -blockprofilerate=1 -trace "$d/trace.out"
go tool trace -pprof=sync "$d/trace.out" > "$d/sync.out"
foreach ($p in 'sync','block','mutex') { go tool pprof -top "$d/$p.out" }
go test -mod=readonly ./internal/infra/cache/memory -run '^$' -bench '^BenchmarkAuditTail$' -benchmem -benchtime=150ms -count=3
go test -mod=readonly -tags perfconcurrency -race -timeout 90s ./internal/application/compact ./internal/application/conversation ./internal/infra/cache/memory -run 'TestAuditCompactionShards|TestMaybeCompactConversationSerializesSameConversation|TestGenerationStreamRegistry(Close|Cancel|Active|Retries)|Test.*GenerationStream'
```
