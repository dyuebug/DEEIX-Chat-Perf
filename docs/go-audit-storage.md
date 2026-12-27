# Go 存储与文件 I/O 专项

2026-12-27。以下定位相对 `backend/`，仓储基路径 **R** 为 `internal/infra/persistence/postgres/conversation/`。该仓储同时服务 SQLite。只运行独立测试库及临时对象目录，未加载本机应用配置、访问真实数据库或调用外部服务。应用层的数据库等待可推迟 HTTP 返回，本文未把它计作 WebView 主线程冻结。

## 驱动、连接与持久化边界

- `internal/infra/config/config.go:657–670` 的普通服务默认 PostgreSQL。桌面 `internal/infra/config/local.go:41–76 ApplyLocalMode` 改为 SQLite，清空 DSN，定位到本地数据目录，使用内存缓存和本地文件对象。后者未强改连接数。测试完全绕开实际数据目录，用结构体显式填入同样的 SQLite 回退值。
- `internal/infra/persistence/open.go:15 Open` 在初始化时分派驱动。`sqlite/sqlite.go:20–57 New` 打开一次 GORM，注册 sqlite-vec、配置连接、执行共享迁移与种子、清理移除列、运行向量表迁移。`schema/schema.go:171–188 Migrate` 检查表、AutoMigrate 并执行回填。`sqlitevec/sqlitevec.go:40–49` 使用 Once 注册扩展。未见复制或切换会话重复打开数据库及重新迁移。
- `sqlite/sqlite.go:61–119` 默认 DSN 写入外键、缓存、busy、WAL 和同步设置，初始化另发 PRAGMA optimize 等。实测驱动内核 SQLite 3.45.1，WAL，busy_timeout 5000 ms，synchronous=1（NORMAL），wal_autocheckpoint=1000 页。测试 MaxOpen=MaxIdle=1，缓存 20480 KiB，mmap 请求 268435456，temp_store MEMORY。自定义 DSN、池大于 1 时逐连接 PRAGMA 状态未测。未观测 checkpoint 周期或 fsync 时长。连接池等待和 SQLite 文件锁忙等待有不同成因。
- `postgres/postgres.go:19–50,71–101,371–411` 默认最大打开 30、空闲 10，可配置寿命及空闲超时，启动补充用户/状态/星标/排序组合索引。未连接 PostgreSQL，也未测 PostgreSQL 行锁、查询计划或 WAL。不要将本机 SQLite 数据外推到云服务。

## 真实仓储读路径及 SQL 计数

`R/repository_perf_storage_test.go:36–150` 使用带完整项目迁移的临时文件库。第一组为一个会话的线性助手消息链，第二组为另一用户的 N 个会话，每个会话一条用户消息。每条 1024 个 ASCII 字符，固定未命中词，空附件和轨迹。查询用预热后的五组均值取中位，每组五次，单位 ms。计数与 EXPLAIN 先用独立 GORM Logger 捕获实际查询，计时用 Discard。记录首次完整分组实测，后续复测在不同背景负载下存在波动。

| N | 最近 30 条 | id 小于末条的 30 条 | 一会话未命中 | N 会话未命中 | 一页祖先至多 256 条 |
|---:|---:|---:|---:|---:|---:|
| 10 | 0.207 | 0.204 | 0.102 | 0.127 | 0.205 |
| 100 | 0.608 | 0.411 | 0.431 | 0.513 | 1.615 |
| 500 | 0.501 | 0.707 | 2.071 | 2.270 | 3.925 |
| 1000 | 0.618 | 0.599 | 4.041 | 4.571 | 3.798 |
| 3000 | 0.901 | 0.803 | 12.667 | 14.036 | 3.730 |

上表只含仓储层，权限、轨迹、反馈、事件、DTO、HTTP 和 React 均未计入。未记录 OS 物理读写次数，热页缓存和 Windows 系统计时粒度会影响小值。3000 个会话未命中，把每条正文增至 16384 字节后升至 **54.148 ms**，补测 55.551 ms。

## GO-PERF-009 · 删除靠前消息的递归计划 · P1 / A · D、E、G

`apps/web/features/chat/hooks/use-chat-message-actions.ts:201–217 onDeleteMessage` → `apps/web/shared/api/conversation.ts:1252 deleteConversationMessage` → `internal/transport/http/conversation/handler_message_delete.go:28 DeleteMessage` → `internal/application/conversation/service_message_delete.go:20,59` → `R/repository_message_delete.go:19,47,89,113`。一次点击只传两个公开 ID，客户端等待完成才 reload。事务按会话、消息顺序锁定，复核根节点与 pending 状态。重接直接子项前收集全部可见后代，后续将目标软删、清除 UI 状态、减计数，并按子树 ID 失效压缩快照。

```sql
SELECT m.id FROM chat_messages m
INNER JOIN subtree s ON m.parent_message_id = s.id
WHERE m.conversation_id = ? AND m.deleted_at IS NULL
```

测试对同一 SQL、同一临时库做只读计划对照，不修改索引或配置。原始递归步骤 `SEARCH m USING INDEX idx_chat_messages_conversation_id (conversation_id=?)` 随后 `SCAN s`。限定已存在的父索引后为 `SCAN s` 随后 `SEARCH m USING INDEX idx_chat_messages_parent_message_id (parent_message_id=?)`。两索引均来自 `internal/infra/persistence/models/chat.go:113–116`。所有规模均核对返回 ID 集合。以下为删除第 2 条前单独收集后代，五次中位数，毫秒。低于计时粒度用“低于分辨率”。

| 线性链长 | 原递归 CTE | 仅对照用 INDEXED BY 父索引 |
|---:|---:|---:|
| 10 | 低于分辨率 | 低于分辨率 |
| 100 | 0.518 | 低于分辨率 |
| 500 | 13.473 | 0.509 |
| 1000 | 52.120 | 0.514 |
| 3000 | 503.365 | 2.156 |

此计划下 N 条会话、D 个后代，重复访问成本约 O(ND)，线性链靠前删除近二次。ID 切片与快照失效 IN 参数 O(D)。短分支、末端删除及有不同统计信息的库不能直接套用该曲线。运行时长本身不决定成本。

另在真实 `DeleteMessageAndReparentChildren` 进入递归查询时并发 `GetMessageByID` 读取第 3000 条。两者总耗时 517.829 ms，读取耗时 517.314 ms，连接池 WaitCount 增加 1，WaitDuration 增加 **516.801 ms**。确认直接子项第 3 条重接至 1，未复现 UI 线程阻塞。等待来自唯一连接被事务占用，其他依赖该库的请求也有排队风险，纯本地复制无需这条连接。

建议先在 SQLite 专项分支验证可移植 JOIN 改写或 SQLite 专用计划约束，结合有统计信息的库和不同内核比较。中风险，需保持租户/会话过滤、软删除、跨分支重接、快照失效以及回滚。对照使用 GORM 渲染后的测试 SQL，原查询使用参数绑定，未在业务中替换，不承诺所有数据均选择同一计划。PostgreSQL 分开执行 EXPLAIN。

## GO-PERF-005 · 深分叉事务 · 对应 PERF-020 · P2 / A · D、E、G

`apps/web/features/chat/hooks/use-chat-message-actions.ts:176–193 onForkMessage` 等待 `forkConversationFromMessage` 后切换。`internal/application/conversation/service_fork.go:14,20,57,109` 检查目标且读取最多 2000 条祖先。随后 `R/repository_fork.go:27–110 CreateForkedConversation` 事务锁定来源、逐条执行 `tx.Create(&entity)`，维护父子 ID 映射，复制附件引用、UI 状态和展示轨迹。祖先读取在事务之前，以下测量只从写仓储开始，计入同时完成的一次读，未计组装 HTTP 响应。

| 条数 | 分叉与读共同完成 ms | 首次写入后并发读耗时 ms | WaitDuration 增量 ms |
|---:|---:|---:|---:|
| 10 | 1.543 | 1.029 | 0.517 |
| 100 | 5.252 | 4.219 | 4.219 |
| 500 | 35.423 | 33.362 | 33.362 |
| 1000 | 54.193 | 50.598 | 50.085 |
| 2000 | 111.886 | 104.865 | 104.865 |

每档一次实测，WaitCount 各增 1，2000 条复测 99.193 ms 池等待。线性路径 K 个顺序 INSERT，O(K) 路径映射，随分叉深度增长。建议保留原子事务，验证批量插入后按公开 ID 建映射、分批更新父关系的适用性，先测多分支、附件、轨迹、跨事务并发和回滚。高风险，禁止简单拆开事务或直接提高写并发。

## GO-PERF-006 · 搜索未命中 · 对应 PERF-017 · P2 / A · E、G

`internal/application/conversation/service_conversation.go:128–155 SearchConversations` 取 limit+1，无精确计数。`R/repository.go:160–245 ListConversationsForSearch / applyConversationSearchFilter` 检查标题等字段、项目和用户/助手正文。查询包含 `LOWER(messages.content) LIKE ? ESCAPE '!'`，参数两侧加百分号。一次未命中仅 1 条 SQL。实测 SQLite 计划按 user_id 查会话，两个相关标量子查询，项目走主键、消息按 conversation_id 定位，ORDER BY 使用临时 B 树。索引能定位会话，但不能排除会话内的子串检查。最坏成本随候选正文总字节和会话数量增长，排序有额外空间，未确认全库无索引扫描。正文增长实测见上表。高风险改造应保留任意子串、转义、中文、权限与删除语义，先对照取消旧请求、命中与未命中、历史统计、独立 PostgreSQL 查询计划，再决定是否需要索引迁移。

## GO-PERF-007 · 尾页与上翻 · 对应 PERF-016 · P3 / A · E

`internal/transport/http/conversation/handler_message_query.go:164,195–197 ListMessages` → `internal/application/conversation/service_conversation.go:184,304` → `R/repository.go:1464–1500,2357–2393`。两者每次都 `Count(&total)`，尾页另按 `id ASC OFFSET total-limit`，上翻按 `id < ? ORDER BY id DESC` 后反转。前者计数和跳行随 N 增长，后者游标查询仍有计数成本，应用内存按页大小增长。实测两种查询在 10 条为 3 次 SQL，其余为 4 次。计数与选择均命中 conversation_id 索引，上翻还使用 rowid 范围。页外引用由 `R/repository.go:3675 hydrateMessageRefs` 按主键 IN 批查，`:3753 hydrateMessageAttachments` 按 message_id IN 与 file_objects 联接，计划显示临时排序；没有按每行分别加载附件。普通 3000 条样本仍不到 1 ms，确认重复计数和跳行，未证实为可感知 UI 卡顿。建议低风险先对照尾页降序限量后反转，计数契约另议，验证分支、并发写入、软删除和分页边界。

## GO-PERF-008 · 重复上传先写新对象 · P2 / A · E、G

`internal/transport/http/conversation/handler_file.go:38–55 UploadFile` → `internal/application/upload/service.go:196,247–295 UploadFile` → `:965–1002 saveUploadedFile` → `temporary_file.go:105–146 stageUploadedFile`。先在系统临时目录随机文件中以 `io.MultiWriter(tmpFile, hasher)` 限量暂存并计算摘要，随后重新打开并执行 `input.Store.Put(...)`。在此之后才检查类型、取得去重闸门并尝试复用。`service.go:369–402` 只短暂持有 map 互斥锁，按用户、摘要及大小串行校验。等待允许 ctx 取消，计数归零删除条目。实际校验 `:403–491 tryReuseExistingFile / objectMatchesContent` 打开旧对象完整读回哈希，成功后删除刚写的新对象，最后释放去重闸门。

`internal/application/upload/service_perf_storage_test.go:57` 复用现有测试模拟用户与配额仓储，用真实 UploadFile、NewLocal 和临时目录，记录对象接口而非硬盘扇区。单次样本，首轮初始化及文件系统缓存影响耗时。每档首次 Put 一次，复用仍 Put/Open/Delete 各一次，返回原文件 ID。

| 大小 | 首次 ms | 复用 ms | 复用时新写 / 旧读字节 |
|---:|---:|---:|---:|
| 1 KiB | 5.195 | 1.030 | 1024 / 1024 |
| 1 MiB | 2.044 | 2.549 | 1048576 / 1048576 |
| 8 MiB | 11.341 | 15.287 | 8388608 / 8388608 |

额外暂存及哈希为 O(F)，文件流复制使用有界缓冲，不随会话历史或运行时长增长。未测试 S3，不能将本机耗时外推到跨网对象存储。建议在暂存完成后先做策略与去重校验，确认必须新建才 Put，保留旧对象内容核验、并发冲突重试、配额、超时和失败清理。中风险，同内容闸门内新增存储操作会改变并发等待，必须测并发同内容、不同行为、对象缺失与取消。

## 其他读写与审查范围

上述引用覆盖深入分析的函数与文件，另检查以下具体路径。只对所列调用链负责，不代表整包逐行检查。

- `R/repository.go:659–724,913–1038,1241–1418` 会话删除在事务内软删，按选项查候选文件；新发一对消息按会话、父消息和附件保护顺序插入两条消息、批量附件并增计数；完成时按消息 ID 更新。未见单条保存重写所有聊天记录。这些方法的存在不能推论每个 token 的调用频率。
- `internal/application/conversation/service_branch.go:142–203` 每页 256 条逐步回溯直至边界。`R/repository.go:2230–2275 ListMessageAncestors` 递归 SELECT * 包含推理内容，真实计划按消息主键回溯并临时排序。单页 2–3 条 SQL，表内仅一页。长生成上下文可读多页。
- `internal/infra/objectstorage/local.go:25–102` 本地 Put 使用临时文件、io.Copy、关闭和重命名。Open 返回读句柄。`internal/transport/http/filecontent/writer.go:16–34` 复制到响应并 defer Close。`internal/infra/objectstorage/s3.go:98–131,163–211` 远端 Materialize 下载到临时文件并提供清理回调。`internal/application/extraction/service.go:137–164,652–687` 调用后 defer cleanup，内置 text/word/excel 分支整文件 os.ReadFile，内存随单文件大小及并发增长，尚无泄漏证据。
- 初查 `internal/application/conversation/service_image_attachment_processor.go:204–239` 图片有限量读取；`internal/infra/persistence/filecache/catalog_file.go:45–77,98–144` 目录缓存读取有限额、写入临时文件再重命名。后台提取、文件句柄峰值、S3、实际断电可靠性及长期空闲日志写入未做耐久实测。

## 复现

在仓库根目录打开 PowerShell，使用已有 Go 1.26.11、CGO、MinGW GCC。下例按 `apps/desktop/scripts/build-sidecar.mjs:94–121` 从锁定模块取得头文件。仅传给子进程。测试以构建标签隔离，使用 t.TempDir、合成输入、随机系统临时文件和已有测试替身，不使用真实应用数据目录。以下 Python 辅助只调用本机 Go，不安装依赖。首次缺少模块时按项目锁定版本下载。

```powershell
Push-Location backend
@'
import os, pathlib, shutil, subprocess, tempfile
module = "github.com/mattn/go-sqlite3"
subprocess.run(["go","mod","download",module],check=True)
src = pathlib.Path(subprocess.check_output(["go","list","-mod=readonly","-m","-f","{{.Dir}}",module]).decode().strip())
with tempfile.TemporaryDirectory(prefix="deeix-storage-") as d:
    shutil.copyfile(src/"sqlite3-binding.h", pathlib.Path(d)/"sqlite3.h")
    shutil.copyfile(src/"sqlite3ext.h", pathlib.Path(d)/"sqlite3ext.h")
    env = dict(os.environ, CGO_CFLAGS='-O2 -g "-I'+pathlib.Path(d).as_posix()+'"')
    for opts in [[],["-race"]]:
        subprocess.run(["go","test","-mod=readonly","-tags","perfstorage","-v","-count=1","-timeout","120s","-run","^TestAudit(Storage|DuplicateUpload)$",*opts,"./internal/infra/persistence/postgres/conversation","./internal/application/upload"],env=env,check=True)
'@ | python -X utf8 -
Pop-Location
```

两个专项均在常规与 race 模式通过，race 数值不进入性能基线。GORM 移除测试回调的 warn 属于测试收尾。连接池等待为隔离库同一时间段的累计差值，测试仅主动安排一读一写。未验证真实用户分布、ANALYZE 统计、终端 CPU 竞争或 JS 交互时序。
