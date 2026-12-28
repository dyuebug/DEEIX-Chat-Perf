# DEEIX Chat 性能修复记录

2026-12-27 · 第一轮 · 基线 `dev / 34fe6b5c`。完整复现路径与历史数据见[性能审计](performance-audit.md)。沿用原编号和证据等级。本轮处理 8 个编号，按 7 组独立实施。已验证指下表所列的机制和样本，真实端到端体验仍受设备、会话和服务影响。

**第二轮进度**　[Go 与历史请求优化](#第二轮-go-与历史请求优化)另列 7 个审计编号，含 PERF-016 和 PERF-018 已完成的子项。下表保留第一轮基线。

## 任务追踪

修改文件以 `apps/web/` 为根。未实施项保留原报告定位，所有实施项共用仓库根目录的 `scripts/performance-audit.cjs`。每项只记录本轮测量覆盖的范围。

| PERF 编号 | 原始问题 | 根因 | 修复内容 | 修改文件 | 修复状态 | 测试结果 | 性能对比 | 剩余风险 |
|---|---|---|---|---|---|---|---|---|
| PERF-001 | P0 长行 JS 冻结界面 | 主线程同步语法匹配 | 长行交给同源 Worker，先显示完整源文，再应用高亮 | `shared/components/markdown/{streamdown-render.tsx,long-line-highlight.ts,highlight-worker.ts}` | 已验证 | 静态、流式、最终颜色、延迟旧结果、Worker 被拦截通过 | 4000 字符最长任务 546 ms → 未见超过 50 ms，两帧 548.3 → 32.3 ms | 线程受限时原插件仍可能阻塞，极端任务超时保留源码 |
| PERF-002 | P1 长分支首次挂载重 | 全量挂载动态高度消息 | 单独设计窗口化与锚点恢复 | — | 暂缓修复 | 重测 1000 条 | 列表批次后仍有 2291 ms 挂载长任务 | 选择、定位、复制、自动跟随和截图 |
| PERF-003 | P1 生成开关使全列失效 | busy 传递到每行 | 仅操作区和编辑器订阅，比较状态和运行 ID | `features/chat/components/{sections/chat-area.tsx,message/message-bot.tsx,message/message-meta.tsx}`、`features/chat/model/chat-message-render.ts` | 已验证 | 忙闲切换、编辑、继续、删除入口、复制通过 | 100 行只切 busy 执行 100 → 0 行，开始/结束 100 → 1 行 | 500 行结束生成仍见 71 ms |
| PERF-004 | P2 输入及局部变化重组列表 | 父层遍历、日期格式化、预览回调身份变化 | 隔离历史列表，时间下沉，稳定事件入口 | `features/chat/components/sections/chat-area.tsx` | 已验证 | 稳定历史输入及变动回调通过 | 100 条 5 次输入累计访问 600 → 0，30 条 10 次增量执行 300 → 10 行 | 消息数组或点赞覆盖表变化仍遍历，真实 IME 与点赞回滚未测 |
| PERF-005 | P2 末条更新重扫全部预览 | 依赖整组消息引用 | 按消息键及提取字段复用上一轮结果 | `features/chat/{model/chat-artifacts.ts,hooks/use-chat-artifacts.ts}` | 已验证 | 浅拷贝、编辑、改角色、重排、删除、围栏状态与全量输出一致 | 3000 条中位 17.6 → 0.3 ms | 每轮仍有线性键检查和结果组装 |
| PERF-006 | P2 JSON 残段重复扫描 | 拆帧状态不跨读取保留 | 先建立字节边界与异常流等价测试 | — | 暂缓修复 | 原拆帧基准可复现 | 未改 | 流协议顺序、取消和截断恢复 |
| PERF-007 | P2 详情常驻、全量通知 | 全局无界 Map 和单一订阅集合 | 仅摘要订阅对应 ID，冷项双预算，登出清理与迟到写入保护 | `features/chat/{model/message-trace-detail-store.ts,hooks/use-chat-message-trace-detail.ts}` | 已验证 | GC、退订、活跃和在途保护、淘汰、清空与重试通过 | 500 条详情回读 500 → 63，通知 100000 → 200 | 在屏与在途不受限，超预算回访需重取 |
| PERF-008 | P2 大段 HTML 粘贴阻塞 | 同步 DOM 转换和规范化 | 保留格式，先验证选区、撤销和版本冲突 | — | 暂缓修复 | 函数基准已复现 | 未改 | 异步结果可能覆盖新输入 |
| PERF-009 | P1 稀疏 CSV 放大 | 每行补到最大列数 | 只渲染已有字段，尾部缺列分段跨列，保留网格列定义 | `entities/file/components/file-preview/preview-sheet.tsx` | 已验证 | 引号、换行、显式空字段、1003 列跨度通过 | 300 行 6000 → 618 个 td | 密集表仍全量渲染，缺失尾列合并后的网格需跨内核目视复核 |
| PERF-010 | P1 临时和恢复流逐事件投影 | 每事件遍历历史 | 先录制合成事件序列再评估统一投影 | — | 待验证 | 缺恢复流集成基线 | 未改 | 取消、重连、终态、持久化顺序 |
| PERF-011 | P2 保存重写全部草稿 | 账户单键序列化 | 测量写入字节与恢复路径 | — | 待验证 | 无真实保存计时 | 未改 | 分键迁移或合并写可能丢稿 |
| PERF-012 | P2 PDF 全页绘制 | 远页画布常驻 | 先测缩放时画布与显存 | — | 待验证 | 缺显存数据 | 未改 | 搜索、定位和取消绘制 |
| PERF-013 | P2 收藏分页重复合并 | 逐页重建前缀、排序，关闭仅忽略结果 | 单 Map 后页覆盖，末次排序，透传取消并检查页间状态 | `entities/conversation/{hooks/use-conversation-sidebar-list.ts,types/sidebar-conversations.ts}`、`features/shell/components/navigation/nav-starred.tsx`、`shared/api/conversation.ts` | 已验证 | 模拟重复 ID、同时间、空页、失败和取消通过 | 3000 条 31 → 1 次排序，首请求时关闭 30 → 1 次请求 | 正常打开仍全量请求，真实网络与弹窗重开待测 |
| PERF-014 | P2 侧栏局部状态影响列表 | 编辑和悬停在父级 | 先量挂载行和实际提交 | — | 待验证 | 缺侧栏交互基线 | 未改 | 失焦提交与菜单 |
| PERF-015 | P2 动效关闭也读取坐标 | 为首次转移动画保留起点 | 先采集转移前后布局 | — | 待验证 | 缺布局跟踪 | 未改 | 直接跳过会丢动画起点 |
| PERF-016 | P2 历史分页跳行和计数 | 深偏移和精确总数 | 隔离测试库看查询计划 | — | 待验证 | 仅原缩小模型 | 未改 | 边界重漏与兼容性 |
| PERF-017 | P2 未命中扫描正文 | 任意子串谓词 | 单独评估索引和搜索语义 | — | 暂缓修复 | 缺真实计划 | 未改 | 数据库迁移 |
| PERF-018 | P2 轨迹先读后裁 | 列表读入完整详情 | 分析后端分配与响应字节 | — | 待验证 | 客户端限额不覆盖此项 | 未改 | 列表与详情一致性 |
| PERF-019 | P2 流写出等待 Redis | 串行检查和发布 | 隔离延迟注入 | — | 暂缓修复 | 缺服务实测 | 未改 | 顺序、租约和取消 |
| PERF-020 | P3 深分叉长事务 | 逐条插入 | 单独做锁等待和回滚实验 | — | 暂缓修复 | 缺数据库基线 | 未改 | 事务完整性 |
| PERF-021 | P2 桌面点击疑似重复落盘 | 按下与松开可能均激活 | 计数原生命令和落盘 | — | 待验证 | 未测 Tauri | 未改 | 焦点与恢复 |
| PERF-022 | P2 隐藏视图反复调尺寸 | 所有 WebView 参与 | 分标签数测窗口调整 | — | 待验证 | 未测 Tauri | 未改 | 恢复可见时尺寸 |
| PERF-023 | P3 上传期间继续采集 | 释放晚于上传 | 截图编码结束即在 finally 停止全部轨道 | `features/chat/hooks/use-chat-attachments.ts` | 已验证 | 模拟成功、上传失败、编码失败、拒绝授权、不支持共五条路径 | 上传等待时单轨停止次数 0 → 1，最终仍为 1 | 未实际申请屏幕权限或上传 |
| PERF-024 | P2 长草稿同步预览反复测量 | 全文镜像和锚点 | 先量布局和定位偏差 | — | 待验证 | 缺布局数据 | 未改 | 中文输入与滚动同步 |

## 分批复测与证据边界

本机 Windows，Node 26.12.1、Chromium 147.0.7727.15 无头模式、esbuild 0.25.12。生产模式 React 组件使用本地导出样式、1280 × 820 视口和合成消息。浏览器路由只提供测试页面与本地资源。剪贴板、截图、上传和收藏接口使用替身。未使用真实账号、用户数据库或模型服务。

**A · PERF-001**　沿用原语言、主题和代码插件。任一行达到 768 字符时交给每个 WebView 共用的单个 Worker，普通代码仍走原路径。只传回渲染字段，不改 HTML 安全策略。流式增长时跳过同回答中尚未运行的旧前缀，卸载释放所属任务。空闲 30 秒释放工作线程，单任务 120 秒未返回则保留源码并让出队列。原插件在无 Worker、线程创建或加载失败时可用，性能收益依赖平台支持。

| 单次样本 | 优化前最长主线程任务 | 优化后超过 50 ms 的任务数 | 更新到两帧前 → 后 |
|---|---:|---:|---:|
| JS 2000 字符 | 141 ms | 0 | 143.4 → 33.7 ms |
| JS 4000 字符 | 546 ms | 0 | 548.3 → 32.3 ms |
| 未闭合 JS 1500 字符 | 80 ms | 0 | 81.9 → 34.0 ms |
| 未闭合 JS 2000 字符 | 137 ms | 0 | 139.1 → 33.0 ms |

两帧用 requestAnimationFrame 估计。长任务观察延伸到两帧后静态 450 ms、流式 120 ms，另等着色和内容断言。该窗口不能衡量全部着色时间、后台 CPU 或真实 INP。没有重跑原报告中的极端冻结用例。

**B · PERF-003、004**　100 条消息三轮，每轮最长任务的中位数依次为置忙 82、恢复 79、开始 74、结束 91 ms。优化后对应三轮均未记录超过 50 ms 的任务。只切 busy 时历史行归一化前后均为 0，开始和结束均为 1。复制前后均为 0 行执行，模拟剪贴板只写一次。输入的 600 次访问包括第一轮的两次遍历，前后均未见长任务。

30 行额外用例使预览回调随父组件更新而变化，输入访问 60 → 0，生成开始执行 30 → 1 行，十次增量 300 → 10 行且正文包含十次新增内容。稳定回调下十次增量原先就只执行 10 行，100 条消息仍访问 1000 行。列表比较、行函数执行和 Markdown 归一化是不同计数。500 行基线首次挂载触发脚本保护停止，没有构造同轮交互对比。

**C · PERF-009**　首行 20 列，后续每行一个字段。10、100、300 行分别从 200、2000、6000 个 td 变为 38、218、618 个。300 行首次显示单次 50.0 → 31.3 ms，优先参考节点数。缺列每段最多 1000 列，显式空字段单独保留。

**D · PERF-005**　原全量提取与增量提取交替运行各五次。每轮浅拷贝所有消息、编辑最后一条，使用原单条提取函数生成对照，计时外逐项比对。500、1000、3000 条中位分别为 2.8 → 0.1、5.7 → 0.1、17.6 → 0.3 ms。仅缓存本次挂载的上一轮助手提取结果，依赖 key、publicID、runID、updatedAt、isStreaming、content，角色与顺序重新判定。未缓存 HTML 主题文档。

**E · PERF-023**　直接编译真实回调，用未决 Promise 模拟上传等待。修复前断言失败，成功路径在上传等待时尚未停止轨道。修复后模拟编码结束才停止，文件引用不变，错误提示和释放次数通过。

**F · PERF-007**　100 个订阅分别对应前 100 个 ID，500 个 ID 各写入 loading 和 loaded。冷项至多 64 个，主要正文、片段和载荷合计至多 400 万个 JS 字符，非完整堆字节预算。强制 GC 后 63 条各 4096 字符的详情和 1 个退订测试哨兵占满名额。退订后 0 通知。模拟清空后旧请求不能覆盖重试。跨服务器热切换和真实退出流程仍需集成验证。

**G · PERF-013**　使用真实分页函数和排序函数，替换网络边界，五次中位数。1000 条 12.02 → 5.03 ms，3000 条 67.89 → 17.83 ms。正常读取 30 页，每页 100 条。模拟首个请求期间关闭，原实现继续取完，改后仅调用一次。未计真实网络时间。

### 最终综合复测

全部修改合并后，10 个专项模式和默认组均正常退出。100 条三轮生成切换仍无超过 50 ms 的主线程任务，4000 字符 JS 到两帧为 33.2 ms。3000 条预览全量与增量五次中位为 17.5 和 0.2 ms，稀疏表仍为 618 个单元格。500 条首次挂载、开始和结束生成分别测到 1215、53、80 ms 的最长任务，1000 条初次挂载为 2381 ms。长会话仍需要优化挂载和操作控件更新。

最终 Web 构建生成 38 个静态页面。另在仅允许同源脚本的本地页面直接加载导出的 Turbopack Worker，1000 字符字符串的 JS 示例回传 8 个令牌，拼接原文一致且含深色样式。该实验不覆盖原生 WebView 的协议处理。

## 复现与验收

每批执行 Web 的 lint、类型检查、架构检查、专项回归和生产静态构建。Biome 保留既有 `features/chat/components/sections/chat-model-config.tsx:1248` 冗余 Fragment 提示。按原审计方式提供本机已安装的依赖路径，脚本不安装软件。先生成 Web 导出样式，再从仓库根目录运行脚本，各模式分进程启动。

```powershell
Push-Location apps/web
pnpm lint
pnpm typecheck
pnpm check:arch
node node_modules/next/dist/bin/next build --turbopack
Pop-Location
node --check scripts/performance-audit.cjs
# 将以下三个变量设为本机 esbuild、Playwright 模块路径和 Chromium 可执行文件路径
node scripts/performance-audit.cjs $esbuild $playwright $chromium
foreach ($mode in '--lines','--stream','--worker','--repeat','--actions','--artifacts','--sheet','--capture','--store','--starred') {
  node scripts/performance-audit.cjs $esbuild $playwright $chromium $mode
  if ($LASTEXITCODE) { throw $mode }
}
```

脚本的默认 artifacts 组保留原全量计算供历史比较，增量对照请运行 `--artifacts`。默认组另含表格、公式、混合内容、滚动和切换样本，属于渲染冒烟。未覆盖完整发送、停止重试、真实编辑删除与持久化、历史上翻和自动跟随、系统输入法、原生剪贴板、真实文件传输、主题切换与跨平台像素一致性。

## 高风险工作独立方案

1. **PERF-002** 优先在隔离分支测试按消息块挂载。保存首个可见消息 ID 和偏移，用高度变化、历史前插、分支切换、截图选择、全文定位及流式跟随验收。保留现有全量路径供回退。
2. **PERF-010、006** 先回放临时、正常、断线恢复的同一事件序列，逐字节切分 UTF-8、转义和多文档。比对每条消息、终态、取消、序号和最终落盘，再分别试验保留扫描状态与投影变更。两项独立启用和回退。
3. **PERF-008、011、024** 先测粘贴、保存和布局各自成本。任何异步转换须校验选区与草稿版本。存储迁移须单独验证崩溃恢复、旧数据兼容与回滚。
4. **PERF-016–020、021–022** 后端仅在隔离测试库和缓存中复现计划、延迟和事务行为。原生层另做多窗口事件计数与重启恢复。本轮未调整数据库、协议、状态管理方案或桌面持久化。

## 第二轮 Go 与历史请求优化

2026-12-27 · 基线 `dev / 34fe6b5c` 加审计时已有的 Web 优化和诊断工具。原第一轮及[Go 审计](go-performance-audit.md#L131)保留原始证据。下表“已验证”限定为列出的机制和实验，未声明所有部署上的端到端卡顿均已解决。G 为 `backend/internal/`，P 为 G `infra/persistence/postgres/conversation/`，L 为 G `infra/llm/`，A 为 G `application/conversation/`，U 为 G `application/upload/`，W 为 `apps/web/`。未改数据库结构、连接数、同步配置、锁模型、API 字段和事件顺序。

| PERF 编号 | 原始问题 | 根因 | 修复内容 | 修改文件 | 修复状态 | 测试结果 | 性能对比 | 剩余风险 |
|---|---|---|---|---|---|---|---|---|
| GO-PERF-009 | 长链靠前删除时其他读排队 | SQLite 递归步反复按会话查找 | SQLite 对可见性组合条件执行 IS TRUE，递归使用已有父索引。未改变重挂、快照、事务和锁顺序 | P repository_message_delete.go:89 | 已验证 | 计划、分支、不可见根、跨会话隔离、重挂、快照、回滚、并发读、重启回读通过 | 3000 条第 2 条删除 HTTP 486.609 → 9.836 ms | 数据分布和 SQLite 版本可影响计划。PostgreSQL 未实测 |
| GO-PERF-001 | 细碎增量累计大量复制 | 正文和推理逐段追加不可变串 | 每条流独占正文、思考、摘要缓冲，按当前快照校正，事件回调前立即更新结果 | L stream_text.go:6、openai.go:506、openai_responses.go:381、openai_chat_completions.go:555、anthropic.go:1159、gemini.go:1314、gemini_interactions.go:566 | 已验证 | 五协议合成流、拒答、done、快照替换、取消部分结果及 race 通过 | Responses 3000 段 80,746,942 → 3,013,279 B/op | 未量真实上游间隔、工具参数或 DSML 暂存 |
| GO-PERF-002 / PERF-018 | 历史摘要全串转换并重复解析 | 截 80 字符仍转全部 rune，重复工具载荷重复裁剪 | 仅扫描保留前缀，克隆避免引用整串，保留非法编码语义。同条轨迹完全相同的工具载荷复用裁剪结果 | A message_trace_summary.go:49,125 | 已验证 | 多字节、非法 UTF-8、不同工具与缺块测试通过 | 15 助手摘要 755351 → 265104 B/op | 只解决转换子项，仍先从 DB 读取详情 |
| GO-PERF-003 | 轨迹更新编码两次 | 检查阈值与存储分别编码 | 复用检查用 JSON，超限时用同一份字节做脱敏和裁剪，存储成功后再补实时序号 | A generation_stream.go:584,1275 | 已验证 | 128 KiB 边界 ±1、失败、实时与回放一致性通过 | 64 KiB 过程发布 22 → 12 allocs/op | 带序号 HTTP 仍需编码，网络字节没有因此减少 |
| BRIDGE-PERF-003 | 切走后旧历史请求仍会发出和解码 | 只在返回后过滤旧结果 | 首屏和上翻共用本次加载的 AbortSignal，切换、重载、卸载时中断，令牌返回后检查有效性，保留迟到过滤 | W features/chat/hooks/use-chat-data.ts:60,76,189、shared/api/conversation.ts:1060,1093 | 已验证 | A→B→A、上翻重试、401 刷新中切换、卸载、Node 回环通过 | 5 次切换等待令牌时发出 5 → 1 次，模拟解码 620725 → 124145 B | 已发送请求和已执行 SQL 不保证全部收回 |
| GO-PERF-007 / PERF-016 | 先计数再跳过旧行 | 尾页使用总数计算 OFFSET | 取最新 N 条再反转，未满页直接得到总数，满页保留计数 | P repository.go:2358 | 已验证 | 空页、未满、恰满、超限、软删除、重启遍历 100 页通过 | 10 条 SQL 3 → 2，3000 条仍 4 条，去掉 OFFSET | 上翻和满页仍精确计数，并发增删仍需多客户端对照 |
| GO-PERF-008 | 重复文件先写新对象再删 | 复用校验晚于 Put | 暂存和策略检查后在同内容闸门内核验。命中不创建新对象，替换损坏记录前先成功 Put，失败或冲突清理未提交对象 | U service.go:186,392,958 | 已验证 | 并发同内容、取消、替换失败、重复冲突、额度、临时存储和 race 通过 | 8 MiB 复用 Put/Open/Delete 1/1/1 → 0/1/0 | 首次写入在同内容闸门内，慢 S3 需复测。暂存及完整性读保留 |

### 重复测量和业务边界

同机 Windows amd64、Ryzen 9 9950X、Go 1.26.11。每列独立取中位数，墙钟有其他进程负载影响。CPU、堆、数据库和 HTTP 各自计量，不能相加。未使用真实聊天、生产数据库、付费模型或新依赖。

**删除、分页和重启。** 仓储测试使用临时迁移后的 SQLite 库和 1024 B 正文。三次执行原版与仅改删除查询版。3000 条线性链递归步骤从 `idx_chat_messages_conversation_id` 改为 `idx_chat_messages_parent_message_id`，收集子树中位 497.583 → 2.081 ms，池等待 517.514 → 8.273 ms。每次等待次数仍为 1，减少的是持有唯一连接的时间。另测含尾页改动的最终版为 2.042 和 7.526 ms。尾页 3000 条仓储 0.800 → 0.719 ms，10 条 0.205 → 0.204 ms。未降低事务写入、外键或持久化要求。

`scripts/go-audit-sidecar.py --history` 使用桌面裁剪标签和 -trimpath 的两个版本，交替三次。每次在新目录中创建会话，停服后只向本次空库填充 3000 条合成消息，重启服务，经真实 HTTP 改第 2999 条、删第 2 条，响应成功后关闭 stdin。再次启动后通过 HTTP 逐页核对总数、顺序、正文及父 ID。6 次各 100 页，均为 2999 条，第 3 条重挂至第 1 条，编辑内容一致。这里只测 Go 正常退出，未测 Rust 强杀、断电、系统崩溃。

| HTTP 接口 | 原版三次 ms | 新版三次 ms | 响应体 |
|---|---|---|---|
| 3000 条尾页 | 3.474 / 2.926 / 3.117 | 3.236 / 3.057 / 3.232 | 均 51934 B |
| 编辑单条 | 0.939 / 1.166 / 1.032 | 1.037 / 1.110 / 1.237 | 均 775 B |
| 删除靠前消息 | 486.609 / 490.975 / 485.433 | 10.889 / 9.836 / 7.978 | 均 66 B |

编辑和长尾页 HTTP 未测出明确提速，收益集中在删除。只读 SQL 对照没有用于修改生产索引。测试新增于 P repository_message_delete_test.go:56,87、repository_test.go:1524、repository_perf_storage_test.go，后者受 perfstorage 标签保护。

**流式和轨迹。** 上游模拟整条 SSE 48000 B，3 轮默认并行度。轨迹 5 轮、-cpu=1，函数测试排除 SQL、缓存网络和 HTTP。工具聚合块与事件相同的样本可复用，不同内容仍独立裁剪。

| 基准 | ns/op 前 → 后 | B/op 前 → 后 | allocs/op 前 → 后 |
|---|---:|---:|---:|
| Responses 100 段 | 2296252 → 324691 | 2922518 → 515187 | 1802 → 1717 |
| Responses 500 段 | 11324430 → 819715 | 13652314 → 851766 | 9002 → 8519 |
| Responses 1000 段 | 31951893 → 1400857 | 27073574 → 1283862 | 18003 → 17020 |
| Responses 3000 段 | 93698350 → 4255959 | 80746942 → 3013279 | 54004 → 51022 |
| Chat Completions 3000 段 | 55260183 → 5666485 | 82427996 → 4693695 | 69007 → 66024 |
| Anthropic 3000 段 | 86830560 → 6768158 | 81658888 → 3925609 | 72006 → 69024 |
| Gemini 3000 段 | 101482067 → 12229486 | 84610994 → 6877650 | 102008 → 99025 |
| Gemini Interactions 3000 段 | 72660300 → 6780421 | 82393207 → 4487772 | 84186 → 81034 |
| 15 条混合助手摘要 | 1128161 → 422173 | 755351 → 265104 | 1201 → 630 |
| 10 条思考各 65536 字符 | 6200870 → 7767 | 5253120 → 9920 | 70 → 50 |
| 10 条工具各 65536 字节 | 8254322 → 3826541 | 4462641 → 2233886 | 755 → 392 |
| 16 B 普通增量发布 | 558.5 → 507.9 | 576 → 576 | 9 → 9 |
| 16 B 思考增量发布 | 4595 → 3085 | 3656 → 2760 | 63 → 44 |
| 4 KiB 过程发布 | 7515 → 3633 | 20240 → 10288 | 22 → 12 |
| 64 KiB 过程发布 | 95985 → 45487 | 295710 → 148023 | 22 → 12 |
| 192 KiB 超限过程发布 | 1474459 → 1266945 | 1430126 → 1019736 | 87 → 65 |

Responses 3000 段预编译测试进程交替 3 轮，每轮 20 次，Windows 用户与内核 CPU 时间之和中位 1593.75 → 109.375 ms，包含进程启动和校准。另测每轮 10 流的进程 GC 增量，3 轮中位 31.9 → 1.2 次/流。未将单次停顿、UI 帧或进程 RSS 等同分配量。

L stream_text_test.go:14,50,67 和 A trace_processing_test.go:12,31,63 覆盖新行为。L 下 gemini_test.go、gemini_interactions_test.go、request_params_test.go、request_tools_test.go、usage_test.go、stream_perf_cpu_test.go 只适配内部方法接收者，保留原有断言。

**通信。** `scripts/go-audit-history.cjs` 的五次切换，令牌立即可用时请求 5 → 5，取消 0 → 4，令牌稍后才返回时请求 5 → 1。两种情况过期解码字节均 496580 → 0，最终状态 c5。补测真实 Node fetch 与本机模拟 HTTP，服务端观察到 4 个未写完的响应提前关闭、1 个完成。不能将模拟 JSON 解码量差额直接折算成线上流量或 SQL 次数。

另跑三轮 [Go → Chromium 夹具](go-performance-audit.md#L188)，每轮 8 档，全部通过顺序、最终文本、终态及字节断言。3000 段依旧 211947 B，读完中位 43.7 → 44.2 ms。该夹具不经过上游适配器。600 段组每次 601 个序号、两次剪贴板替身写入和一次业务请求，动作时序号继续推进。复制、输入、滚动、切走、切回的两帧中位分别为 33.3、32.7、33.0、51.4、96.7 ms，仍观测到 90/87/91 ms 长任务。切换为组件夹具，不含真实历史查询，不能据此宣称修复了旧 PERF-002 或系统剪贴板延迟。

**上传。** U service_test.go:57,92,158,176、service_perf_storage_test.go 校验首传、复用、损坏、失败及取消。五次本地 8 MiB 复用中位 16.408 → 11.837 ms。每次少写一个 8388608 B 临时对象和一次删除，旧文件仍完整读回核验。没有减少浏览器上传请求体大小，也没有省略最后访问时间更新或配额检查。

### 验证结果与限制

- Go 1.26.11 的 gofmt 仅用于本轮改动文件。go vet ./...、专项标签 vet、go mod verify、go build ./...、cmd/server 可执行文件、桌面裁剪 sidecar 和 Windows Rust cargo build --locked --release 均通过。没有制作安装包或签名发布。
- 全仓 go test ./... 和 go test -race ./... 各有相同 3 个断言失败，未报告数据竞争。仅排除下列三个用例后两套全仓测试均通过，各 107 个含测试的包。未修改其断言或权限配置。
- Git 基线隔离对照也出现这三项。service_trace_think_snapshot_test.go:176 的 TestThinkSnapshotUsesFreshStartedAtPerRound 依赖两次时间戳不同，20 次基线失败 18 次，当前失败 17 次。infra/config/local_test.go:61 的 TestApplyLocalModeGeneratesPerInstallSecretsOnce 和 infra/persistence/filecache/openrouter_pricing_test.go:33 的 TestOpenRouterPricingCacheStoreAndLoad 在 Windows 分别期待 0600、0644，均读到 0666。未由此判断实际 Windows ACL。
- 受影响包通过定向 race。另用 -count=25 -race 重复运行注册表取消、关闭、读者退出、助手重试分支恢复、中止部分结果和序号回放。A stream_lifecycle_perf_test.go 在同一注册表运行 60 秒、600 次注册/恢复/退订/结束，其中 300 次取消。按 10 秒取样，每次活动运行 0、goroutine 2，HeapAlloc 约 2.06–3.60 MB、自然 GC 4 次。仅测试将保留期设为 1 秒，未覆盖生产默认 15 分钟过期、长时多用户和真实模型端连接。
- Web pnpm check、pnpm build 和恢复构建临时生成声明后的 typecheck 通过，38 个静态页面。保留旧 chat-model-config.tsx:1248 Fragment 提示。原操作夹具 --actions、历史生命周期与回环流通过。桌面脚本显式展开 56 个测试，40 通过、15 平台跳过、1 个 desktop-workflow.test.mjs:70 失败。工作树 CRLF 与该正则的 LF 假设冲突，在 Git 相同版本的 LF 工作流副本上该用例通过。
- 不覆盖真实 WebView2、系统剪贴板、输入法、Rust 退出强杀、真实 Redis/PostgreSQL/S3、付费模型、跨进程文件冲突或多小时资源趋势。未发现需要直接修改的泄漏或空转路径。

### 复测入口

使用 [Go 审计环境准备命令](go-performance-audit.md#L242)设置临时 CGO 头文件，Web 构建后使用本机 esbuild、Playwright 和 Chromium。以下从仓库根目录执行。前后对照需在各自源码下编译，保留审计时的独立基准。新加入的计划及写入次数断言用于新版。

```powershell
Push-Location backend
go test -mod=readonly -count=1 -timeout 180s ./...
go test -mod=readonly -race -count=1 -timeout 240s ./...
go test -mod=readonly -tags perfstorage -v -count=3 -run '^TestAuditStorage$' ./internal/infra/persistence/postgres/conversation
go test -mod=readonly -tags perfstorage -v -count=5 -run '^TestAuditDuplicateUpload$' ./internal/application/upload
go test -mod=readonly -tags perfstorage -race -count=1 ./internal/infra/persistence/postgres/conversation ./internal/application/upload
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditStreamCPU$/^fixed48k$' -benchmem -benchtime=350ms -count=3 ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkStreamTextAdapters$' -benchmem -benchtime=300ms -count=3 ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditGC$' -benchmem -benchtime=10x -count=3 ./internal/infra/llm
go test -mod=readonly -run '^$' -bench '^BenchmarkAuditTraceSummary$/^(items|think|tools)$/^(15|80|4096|65536)$|^BenchmarkAuditTracePublish$/.*/^publish$' -benchmem -benchtime=300ms -count=5 -cpu=1 ./internal/application/conversation
go test -mod=readonly -count=1 -v -tags perfconcurrency -run '^TestAuditRepeatedStreamLifecycle$' -timeout 100s ./internal/application/conversation -args -stream-audit-duration=60s
go build -mod=readonly -trimpath -tags 'nopostgres,noredis,nos3,noswagger,nomsgpack,nootlp' -o "$dir/perf-sidecar.exe" ./cmd/server
Pop-Location
python -X utf8 scripts/go-audit-sidecar.py "$dir/perf-sidecar.exe" --history
node scripts/go-audit-history.cjs $esbuild
node scripts/go-audit-bridge.cjs $esbuild $playwright $chromium
node scripts/performance-audit.cjs $esbuild $playwright $chromium --actions
```

### 保留问题和后续方案

1. GO-PERF-004 压缩默认关闭。按会话可取消准入需要证明同会话快照串行、过期写防护和键回收，保留现有锁。GO-PERF-005 分叉批写须验证父子映射与事务回滚。GO-PERF-006 搜索索引涉及迁移、中文和子串语义。均暂缓。
2. BRIDGE-PERF-001 和 002 先测真实分段、Redis RTT、慢读及取消。BRIDGE-PERF-004 的直接文件下载与 005 的按来源重试需独立兼容协议设计，不能删除当前终态或必填字段。
3. E2E-PERF-001 / PERF-010 临时与恢复流仍按事件遍历本地历史。下一步使用统一录制序列，覆盖快照、取消、重连、流式工具边界与最终提交后再改更新方式。旧 PERF-002 的大列表首次挂载也仍需独立处理。

## 第三轮 本轮回复目录点击掉帧

基线 `ecc76cf4`。仅修改右侧回复目录，保留其他 HoverCard 的文字框选行为。

| PERF 编号 | 原始问题 | 根因 | 修复内容 | 修改文件 | 修复状态 | 测试结果 | 性能对比 | 剩余风险 |
|---|---|---|---|---|---|---|---|---|
| PERF-025 | 代码多的回复点击目录标题掉帧 | 弹层在按下和松开时切换 body 文字选择样式 | 主按钮按下时跳过弹层框选逻辑并保留焦点，原点击跳转不变 | `apps/web/features/chat/components/sections/chat-response-outline-rail.tsx:698`、`scripts/performance-audit.cjs:494` | 已验证 | 标题数、焦点、48 px 定位、当前项、Enter、Escape、外部关闭、消息行与 Markdown 未重跑、pnpm check 通过 | 代码样本样式重算 139.085 → 3.246 ms，超过 25 ms 的帧间隔 2 → 0 次 | 真实 WebView2、触屏和高刷新率未测 |

沿用第一轮的 Chromium 147 生产模式组件和本地 CSS，30 条合成消息，末条含二三级标题。分别测悬停展开、连续划过 10 条短线、点击菜单标题。点击按住 80 ms 并观察随后 1600 ms 的平滑滚动。下表为点击阶段三次独立运行的中位数。样式时间为 CDP 累计值，帧间隔取 requestAnimationFrame，二者不能相加。

| 末条回复 | body 样式写入 | 样式重算 ms | 最大帧间隔 ms |
|---|---:|---:|---:|
| 12 标题普通正文 | 2 → 0 | 29.865 → 3.163 | 16.8 → 16.8 |
| 300 标题普通正文 | 2 → 0 | 41.406 → 5.146 | 16.8 → 16.8 |
| 16 标题各含 65 行 JS，点击前全页 16061 个元素 | 2 → 0 | 139.085 → 3.246 | 66.6 → 16.8 |

展开和划过阶段各组未出现超过 25 ms 的帧间隔。复测使用第一轮工具路径，运行 `node scripts/performance-audit.cjs $esbuild $playwright $chromium --outline`。脚本只在离线测试页监听 body 样式变化，修复后任何样式写入都将触发断言。

## 第四轮 本轮回复目录悬停

基线 `cf496879`。PERF-025 的 hover 阶段曾只划过右侧短线。这次实际移入弹层内标题，独立测量进入、停留、连续移动和上下边缘半行。只使用合成消息。

| PERF 编号 | 原始问题 | 根因 | 修复内容 | 修改文件 | 修复状态 | 测试结果 | 性能对比 | 剩余风险 |
|---|---|---|---|---|---|---|---|---|
| PERF-026 | 鼠标停在目录标题上仍持续滚动和掉帧 | 两个列表同时自动跟随，滑到指针下的下一项再次触发悬停。每次预览变化重建两组按钮的 React 元素 | 进入时停止所在列表的自动跟随，仅同步另一侧。直接切换前后项的预览标记，键盘仍双侧跟随 | `apps/web/features/chat/components/sections/chat-response-outline-rail.tsx:166,517,648,728`、`scripts/performance-audit.cjs:494` | 已验证 | 目录高亮同步、点击、焦点、Enter、Escape、外部关闭、滚轮、关闭清理、pnpm check 和生产构建通过 | 300 标题底边静止 1 秒内 44 → 0 次滚动 | 未测真实 WebView2、触控板、高刷新率及长时间流式更新 |

复用第三轮 `--outline` 命令。附加 `--outline-stress` 可单测 1000 标题，仅在边缘交互时模拟 Chromium 4 倍 CPU 降速。将底部标题露出半行，指针移至离底边 2 px 处停留 1.2 秒，再记录接下来的 1 秒。以下取同机各一轮对照，脚本时间含测试采样，最大帧间隔由 requestAnimationFrame 记录。

| 底边静止 1 秒 | 滚动事件 | 新进入标题 | 脚本累计 ms | 最大帧间隔 ms |
|---|---:|---:|---:|---:|
| 300 标题，正常速度 | 44 → 0 | 9 → 0 | 31.003 → 0.609 | 16.8 → 16.8 |
| 1000 标题，4 倍 CPU 降速 | 43 → 0 | 9 → 0 | 263.728 → 5.445 | 33.4 → 16.7 |

正常速度 300 标题连续划过 10 项的脚本时间 30.259 → 2.190 ms。普通 12 标题和 16 个代码章节在中间标题静止时未复现持续掉帧。测试断言覆盖边缘不自行滚动、指针停住后不换项、双侧唯一预览和短线高亮样式，保留 PERF-025 的全页样式和消息渲染检查。

## 第五轮 目录跳转和消息复制后的系统指针迟滞

2026-12-28 · 基线 `cf496879` 加工作区已有的 PERF-026。实机 WPR 和 CPU 时间见[审计记录](performance-audit.md#L459)。

| PERF 编号 | 原始问题 | 根因 | 修复内容 | 修改文件 | 修复状态 | 测试结果 | 性能对比 | 剩余风险 |
|---|---|---|---|---|---|---|---|---|
| PERF-027 | 目录或复制后整机指针迟滞，代码行辅助功能节点大量更新 | WebView2 事件分发占用 GUI 线程。合成页中通配后代选择器放大悬停和焦点变化 | 构建时将分组状态后代限定为原目标类 | `apps/web/postcss.config.mjs:4`、`scripts/performance-audit.cjs:494` | 已修复待验证 | 两种浏览器回归、前端检查、Windows 打包通过 | 直接复制移除 14,562 → 1，跳转移除 14,614 → 53 | 未验证修复包的实机指针恢复时间、原生读屏和其他 WebView |

只处理完整匹配的单类目标。将 `.target:is(:where(.group):hover *)` 改为 `:where(.group):hover .target`，同样处理命名分组、focus-within 和 focus-visible。保留原优先级、声明、顺序与媒体条件。生效范围包含全站使用同一写法的组件。未增加运行时监听器，未改剪贴板、滚动、Go、Rust、通信或持久化。升级 Tailwind 后需用实际导出的 CSS 重新跑测试。

### 对照结果

30 条合成消息，末条含 16 个章节，每章 65 行高亮 JS。初始 16,041 个 DOM 元素，29,387 个未忽略的辅助功能节点。Chromium 147 使用前后两次生产样式，Edge 159.0.4402.78 在同一构建上将 67 个选择器还原为原写法做对照。两组各一次，结果相同。表格为相邻树快照间消失和新增的 ID，单位为个。

| 操作 | 移除，修复前 → 后 | 新增，修复前 → 后 |
|---|---:|---:|
| 静置 | 0 → 0 | 0 → 0 |
| 直接点消息复制 | 14,562 → 1 | 14,567 → 6 |
| 单纯滚动 | 0 → 0 | 1 → 1 |
| 展开目录 | 14,561 → 0 | 14,614 → 53 |
| 跳转后移回正文 | 14,614 → 53 | 14,561 → 0 |
| 悬停后再点复制 | 14,567 → 6 | 14,567 → 6 |

独立回归命令沿用第三轮三个路径参数，将选项改为 `--outline-ax`。它启用辅助功能树，检查末行行号和高亮文本、模拟剪贴板完整内容以及节点变动上限。采样时机与表中分步对照不同。Chromium 147 与 Edge 159 均通过。Edge 模拟纯鼠标时，历史用户及助手消息工具栏默认透明且不接收点击，悬停或聚焦后均显示并可点击。触摸能力开启时保持常显。

`--outline`、`--actions`、`--worker` 和 `pnpm --dir apps/web check` 通过。高亮压力测试仍有 58–91 ms 长任务。前端生产导出、Go sidecar、Tauri Windows x64 release 构建通过。独立 PERF-027 便携 ZIP 已校验四项内容，两个 EXE 的 SHA-256 均与本轮产物一致。

临时停用渲染器辅助功能的旧程序仅用于诊断。165 秒采样未捕捉到有效操作，不能据此推断改善。正式包未加该开关。未启动新包访问原会话，未测修复后 Windows 事件数量、GUI 线程占用和端到端指针延迟。
