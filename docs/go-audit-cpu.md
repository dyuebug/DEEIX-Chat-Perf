# Go CPU、分配与 GC 证据附录

2026-12-27，主报告见 [Go 性能审计](go-performance-audit.md)。下文路径以 `backend/` 为根，前端例外。Windows amd64，Ryzen 9 9950X、Go 1.26.11，基准进程显示 32 个逻辑处理器。直接编译项目业务包。合成数据在内存中生成，无付费 API、数据库、真实聊天或网络请求。各基准独立运行，机器另有审计负载，跨批次绝对时间波动较大，优先看分配与规模趋势。

## GO-PERF-001 · 上游回复累积 · P2 / A / C，间接 H 待验证

**源码与触发**　`internal/infra/llm/openai.go:498–546` 的 consumeOpenAIGenerateStream 逐行扫描 SSE，按空行拼成事件，JSON 解码后调用 `internal/infra/llm/openai_responses.go:333,376–388` 的 applyResponsesStreamEvent。普通文本执行 `result.Text += delta` 再调用 onEvent，回调只传本次 delta。Chat Completions 的 applyChatStreamEvent → emitChatVisibleDelta（`internal/infra/llm/openai_chat_completions.go:315–333,551–559`）、Gemini 的 applyGeminiInteractionStreamEvent（`internal/infra/llm/gemini_interactions.go:618–653`）、推理增量 mergeReasoningDeltaOutput（`openai_responses.go:629–646`）有同类追加，后三者仅有源码证据。下游 `internal/application/conversation/service_message_send_generation.go:223–248,275–290,315–390` 用 Builder 收集不同语义的可见文本，未消除上游字符串复制。思考路由 `service_trace.go:2339–2387` 缓留标签尾段，正常完成判断后可直接返回增量，不能简单归为同一复杂度。

**实测**　`internal/infra/llm/stream_perf_cpu_test.go:14–79` 使用真实消费函数，输出长度、回调次数和回调字节总和均有断言。每个事件固定 16 字节 ASCII 文本。单次操作为消费整条本地模拟流，包含 scanner、JSON 与回调，不含等待网络和渲染。右栏只运行已解析事件的应用函数，输入 map 重用。单轮，250 ms 目标，长样本迭代少。

| 事件数 | SSE ns/op | SSE B/op | SSE allocs/op | 已解析 B/op |
|---:|---:|---:|---:|---:|
| 10 | 30322 | 75570 | 182 | 2144 |
| 100 | 265137 | 241634 | 1802 | 97648 |
| 500 | 4326563 | 2658562 | 9002 | 2200959 |
| 1000 | 9930101 | 9448038 | 18002 | 8598438 |
| 3000 | 92490367 | 80746880 | 54004 | 78329397 |

超长对照 1000 × 256 字节，70276625 ns/op、133425660 B/op、18003 allocs/op。再固定正文 48000 字节，改变每片大小，三轮各列中位数如下。分片多时 SSE 包装和 JSON 解析次数也增多。

| 事件数 | 每片字节 | ns/op | B/op | allocs/op |
|---:|---:|---:|---:|---:|
| 100 | 480 | 2510076 | 2922543 | 1802 |
| 500 | 96 | 15000279 | 13652321 | 9002 |
| 1000 | 48 | 25461119 | 27073539 | 18002 |
| 3000 | 16 | 85656720 | 80746844 | 54003 |

**Profile 和归因**　3000 × 16 单独采样 4.85 秒，累计样本 6.32 秒。alloc_space 样本合计 7.56 GiB，applyResponsesStreamEvent flat 96.82%，其中第 381 行字符串追加占 7.29 GiB。CPU flat 主要为 runtime.lock2 24.84%、runtime.unlock2 24.05%、runtime.semasleep 5.54%、runtime.memmove 4.27%。这些锁属于运行时，未证明业务锁竞争。inuse_space 结束快照约 4107 KiB，未见该追加占据主要存活样本。10 条背靠背模拟流的 runtime.ReadMemStats 增量平均 30.30 次 GC/流、PauseTotalNs 累计 1454880 ns/流，包含整个基准进程的 GC，不能解读为单次停顿或 UI 停顿。未开启强制 GC、未改变 GOGC。没有长期驻留或泄漏证据。

对 n 个等长 d 字节的追加，累计复制量约 d × n(n+1)/2，固定 d 时二次增长，单个最终结果仅 O(nd)。不随历史条数或会话存活时间直接增长。同步发生在发出该段回调前，长回答或并发时可能拉大段间隔、加重同机资源争用。样本没有重传累计正文，没有证明单次点击卡住 JS。建议先按请求或输出段维护累积器，按 done、拒答、工具调用及最终合并语义物化，避免拷贝已写入的 Builder。中风险，需逐个适配器验证取消、错误部分输出、文本去重、DSML、思考、计费与回放；复测等长分片的分配曲线和多流段间隔。

## GO-PERF-002 · 历史摘要转换 · P2 / A / C，原 PERF-018 的 CPU 子项

**源码与触发**　`apps/web/features/chat/hooks/use-chat-data.ts:13,121–123,220–222` 每页 30 条并请求 summary → `internal/transport/http/conversation/handler_message_query.go:164–234` ListMessages → `internal/application/conversation/service_conversation.go:161–174,200,304–317` → `service_message_hydration.go:47–122` hydrateMessageProcessTraces 批取轨迹块与事件、按消息分组、buildMessageProcessTraceDTO → Handler 第 228 行执行 SummarizeMessageProcessTraces → `internal/transport/http/conversation/dto_response.go:653–666,787–808,915–970` 再转响应与处理载荷。仅开启过程轨迹且有数据时进入实际裁剪。成功助手消息才标记 DetailOmitted，失败、中断、进行中保留原语义。

`internal/application/conversation/message_trace_summary.go:23–54,66–124` 先处理聚合块，再处理逐事件数据。truncateTraceRunes 执行 `runes := []rune(value)` 后只取前 80 个字符。slimToolTracePayload 两次 Unmarshal 读对象和 tool_calls，删除大字段后两次 Marshal。耗时和临时分配随本页思考和工具总字节线性增长。无额外共享锁，实际查询延迟独立计算。前端 PERF-007 只限制已展开详情在客户端的留存，无法减少这些转换。

**实测**　`internal/application/conversation/trace_perf_cpu_test.go:13–51`，每条成功助手含 2048 个汉字思考、4096 字节工具输出，聚合块和事件均有对应内容。共享只读输入，计时含重置每条指针，未计构造原始 DTO、SQL、序列化响应。15 条模拟 30 条交替消息里的助手部分，采用三轮中位数。其余为单轮函数压力测试，3000 条仅完成一次迭代。

| 助手消息 | ns/op | B/op | allocs/op |
|---:|---:|---:|---:|
| 10 | 919091 | 506077 | 804 |
| 15 | 1422096 | 758976 | 1206 |
| 100 | 9802106 | 5058490 | 8036 |
| 500 | 47351100 | 25275312 | 40162 |
| 1000 | 77153433 | 50514024 | 80267 |
| 3000 | 226344200 | 151358960 | 240456 |

10 条仅思考，80 → 65536 字符时 14027 → 7703527 ns/op、11520 → 5253130 B/op，输出均保留 80 个字符。仅工具的 65536 字节样本为 9737288 ns/op、4480735 B/op。100 条 Profile 的 alloc_space flat 主要为 RawMessage.UnmarshalJSON 37.28%、truncateTraceRunes 34.10%、slimToolTracePayload 20.03%。CPU flat 中 json.checkValid 15.75%、json.stateInString 8.40%、runtime.decoderune 7.61%。该实验确认转换成本；默认页模拟约 1.42 ms，无法单凭此项断言明显切换卡顿。

建议优先用 UTF-8 边界扫描到第 80 字符即止并独立复制短前缀，避免切片持有长串。检查无效 UTF-8 和恰好 80 的兼容性。工具摘要可考虑在读取层区分已完成与仍需详情的轨迹，单独评审投影、错误回退、历史兼容与脱敏。前者低风险，后者高风险。比较同一页展开前后 JSON、响应字节、查询行宽与分配；重访可能重复支付该成本，未证实随运行时长持续增长。

## GO-PERF-003 · 轨迹发布重复编码 · P3 / A / C

`internal/application/conversation/service_trace.go:1264–1349` liveSnapshot 已移除累计思考正文，emitProcessUpdate、emitToolUpdate、emitUpstreamThinkDelta 等仍发布结构信息。经 `internal/transport/http/conversation/handler_message_send.go:368` → `internal/application/conversation/generation_stream.go:121–122,559–567,578–605` PublishMessageGenerationEvent → publishWithLease 调用 `generationStreamPayloadForStore(actual)` 后再执行 `marshalStreamPayload(persisted)`。第 1281–1308 行只针对 process_update 和 upstream_think_delta 先编码判 128 KiB 阈值，未超限时仍在调用方重新编码。思考还会按第 1207–1234 行另编码元数据。超限时第 1310–1414 行再编码、解码和递归清理，必要时保留最小摘要。普通 delta 不做上述大小预编码。

**实测**　`trace_perf_cpu_test.go:55` 在空存储注册表测实际发布，保留 clone、脱敏、条件分支和返回值，排除租约获取、缓存往返、HTTP 序列化、锁等待。嵌套 payloadJSON 中构造合成 output，超限样本检查 payloadTruncated。对照列仅测单次编码的成本，未模拟完整修复。

| 事件或 output 大小 | 发布 ns/op | 发布 B/op | 发布 allocs/op | 单次编码 ns/op | 单次编码 B/op |
|---|---:|---:|---:|---:|---:|
| delta 16 B | 906.5 | 577 | 9 | 362.2 | 240 |
| think 16 B 含元数据 | 5532 | 3664 | 63 | 1317 | 897 |
| process 4 KiB | 18057 | 20320 | 22 | 6515 | 9976 |
| process 64 KiB | 241169 | 303404 | 22 | 119698 | 151384 |
| process 192 KiB | 1849780 | 1626512 | 91 | 439637 | 435036 |

每事件 O(载荷大小)，事件多时累积，未证明每个 token 都有完整过程事件。这个阶段延后事件可见时间，未证实客户端线程卡顿或随会话时长持续积累。建议让阈值检查直接交还可复用的已编码结果，超限继续全量安全清理。中风险，测门限上下、嵌套工具、不可编码载荷、序号和实时/恢复一致性。与 PERF-019 的 Redis 等待分开计量。

## 复现

在仓库根目录启动新 PowerShell，使用具备 CGO 编译器的 Go 环境。临时头文件取自项目指定依赖，沿用 `apps/desktop/scripts/build-sidecar.mjs:98–121`。目录需无空格。所有 profile 和测试二进制写到本机临时目录，未开启 HTTP 服务。

```powershell
Set-Location backend
$dir = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("deeix-cpu-" + [guid]::NewGuid()))).FullName
go mod download github.com/mattn/go-sqlite3
$mod = go list -m -f '{{.Dir}}' github.com/mattn/go-sqlite3
Copy-Item (Join-Path $mod 'sqlite3-binding.h') (Join-Path $dir 'sqlite3.h')
Copy-Item (Join-Path $mod 'sqlite3ext.h') (Join-Path $dir 'sqlite3ext.h')
$env:CGO_CFLAGS = '-O2 -g -I' + $dir.Replace('\','/')
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditStreamCPU$' -benchmem -benchtime=250ms -count=1 ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditStreamCPU$/^fixed48k$' -benchmem -benchtime=350ms -count=3 ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditGC$' -benchtime=10x -benchmem ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditTrace' -benchmem -benchtime=200ms -count=1 ./internal/application/conversation
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditTraceSummary$/^items$/^15$' -benchmem -benchtime=300ms -count=3 ./internal/application/conversation
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditStreamCPU$/^sse$/^3000$' -benchtime=3s -o "$dir/llm-audit.test.exe" -cpuprofile "$dir/llm-cpu.pprof" -memprofile "$dir/llm-heap.pprof" ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditTraceSummary$/^items$/^100$' -benchtime=2s -o "$dir/summary-audit.test.exe" -cpuprofile "$dir/summary-cpu.pprof" -memprofile "$dir/summary-heap.pprof" ./internal/application/conversation
foreach ($tag in 'llm','summary') {
  go tool pprof -top "$dir/$tag-audit.test.exe" "$dir/$tag-cpu.pprof"
  go tool pprof -sample_index=alloc_space -top "$dir/$tag-audit.test.exe" "$dir/$tag-heap.pprof"
  go tool pprof -sample_index=inuse_space -top "$dir/$tag-audit.test.exe" "$dir/$tag-heap.pprof"
}
go tool pprof -sample_index=alloc_space -list applyResponsesStreamEvent "$dir/llm-audit.test.exe" "$dir/llm-heap.pprof"
```

上述定位所列文件均按函数段核读，正文增量、服务层可见文本、思考路由、摘要构造及发布清理为深读路径，未逐行检查各适配器无关的多媒体与模型管理分支。Profile 使用默认内存采样率，百分比为独立采样进程内部结果；采样开销、并行编译和 Windows 调度可改变绝对时长，不与 race 测试比较。
