# Desktop Stage 1 Product Readiness — 验收与交付记录

日期：2026-12-07（Asia/Taipei）。产品：EpoCanvas AI Workspace；版本沿用 0.1.0 Alpha，未新增正式版本号。

## 总体结论

**CLOSE-R1 IN_PROGRESS / R1-A 证据门槛 BLOCKED / RC 放行 BLOCKED。** 本次继续会话的实际 HEAD 是 `0e4601db337ae9392c1107509de19fe1153afafe`，工作区、索引及 untracked 为空；相对通过回归的源码 `4193c11` 仅五份文档变化。修改前已独立封存223份源码和368份原始证据，630/630 SHA256通过；前两份R1快照432/432及394/394亦重新校验一致。

2026-12-06 从 `48ebbb8` 恢复并建立1023b80、1422344、c3203e6、8032e29、b00af70本地断点；其后9a0b924及4193c11补强测试。在这些未变化的源码上，既有真实执行记录仍有效：smoke25/25、containment20/20 + protocol13/13、真实SQLite40/40、revision/审批78/78 + 实际Executor IPC21/21、取消15/15 + IPC21/21、源码Electron30/30，最终七条串行回归exit0（默认319 passed/3 live-gated skipped）。本次逐字节和哈希核验了这些原始记录，没有重新执行这些测试。原始17 PASS/3 FAIL、24项smoke和后续修复记录均保留。

2026-12-06 的原始 Vitest Worker 日志只有泛化错误，未记录退出code/signal、完整Worker stderr或终止来源。无node/electron崩溃事件不能排除崩溃；旧提交15+10项诊断并非原始Prompt2的20+13源码，注入故障的监视器还改变了异常处理。外部中断/超时只是候选解释，之前“排除原生崩溃/产品或测试原因”的措辞已撤回。按本轮必须取得完整退出原因的明确门槛，R1-A仍BLOCKED，不能宣告CLOSE-R1完成；需原始调用终止记录或同时期进程/崩溃trace才能补足。B~E既有同源PASS保留，本轮不推进后续阶段。完整修正见TEST_REPORT.md。

NSIS 打包运行时、真实原生对话框点击、真实安装与三家 Provider 仍未通过，本轮未开始 R2。DPR-04/05/07/08 保持独立 IN_PROGRESS。

原 Stage 1 初始 HEAD 为 `02b3ea925e00d1afd24d10093dbbd0a8f94ec5e1`。CLOSE-R0 从 `dc1ebe293b3171f3cc5de6850f319359f1d9dd7e` 恢复并建立 `48ebbb8` 本地断点，R1 入口分支 `desktop/stage1-readiness` 工作区干净；R1 不执行 fetch、push、merge main 或部署。环境为 Windows x64、OS build 10.0.26300、Node v24.14.0、pnpm 10.34.5；不外推为 Win10/Win11 全版本覆盖。

旧公开 CI `47533591403` 对应原初始 SHA。本次修改没有对应的远端 CI 通过记录；本次只 fetch 和本地修改、验证、断点提交，不 push、不手动触发 Actions、不合并 main、不创建 Release 或部署。CI 修复允许 `main` / `desktop/**` push、面向 main 的 PR 和手动选择分支；Windows 依序执行 `source → package → verify → 源码E2E → 可弃用宿主安装验收`，由 `package` 负责唯一一次打包与来源绑定。

CI 和来源脚本的 CLOSE-R0 修复包括：打包进程查询排除自身、统一仓库级锁、安装测试失败时不写场景 PASS、生命周期测试先留清理前证据再做应急回收。原生 fd3、启动许可和清理确认，以及 Main/Executor 的队列、超时、revision、终态和退出契约均按实际调用链审查；这些修复的定向检查仍不等同于完整产品验收。

恢复证据：`../EpoWork-recovery-20261206-030923` 的18项SHA256通过；当前未提交内容另存 `../EpoWork-recovery-close-r0-20261206-081914`，30项SHA256通过。两份二进制补丁也在独立临时Git索引上对各自基准通过应用检查；当前索引和工作区未被恢复操作改变。本次原始失败与后续检查日志位于 `test-results/close-r0-20261206-081914/`，精确结果见 TEST_REPORT.md。

CLOSE-R0 本地工程阶段完成：锁定安装、TypeScript、Lint、Format 最终退出码均为0；原生helper编译通过、独立smoke20项、Agent/SQLite39项、protocol/local/真实入口IPC42项、provenance4项通过。IPC首次18/19失败、Lint及Format中途失败均保留后复验，不弱化原断言。新增/修改的三个Electron文件仅列举到20项，未执行窗口验收；完整containment、Electron、NSIS和真实Provider仍属后续门槛。最终本地断点与原始日志封存目录为 `../EpoWork-recovery-close-r0-final-20261206-085733`，精确SHA及校验记录见该目录manifest和接管报告。停止R0新增范围，下一阶段入口为CLOSE-R1。

## 原任务映射与实际修复

`CHECKLIST.log` 仍是唯一任务账本。原 DESK-01～10 的历史验证记录没有删除；本轮用 DPR-01～08 关联新增缺陷与验收。

| 原任务                  | 本轮实际推进                                                                                                              | 仍需满足的门槛                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| DESK-01/02/04/07        | 所有 Work 写入逐次审批；绑定参数的单次授权；默认禁 Shell；统一 Projects/Work 子进程 RPC；IPC sender/frame/document 校验   | Windows Job helper 已有源码与接线；完整产品验收尚未通过             |
| DESK-03                 | 移除可预测 AES 生产 fallback；异步 safeStorage；显式 session-only；损坏与历史弱格式保留；原子写与重授权；SQLite 事务/恢复 | 更广泛磁盘/系统账号异常演练                                         |
| DESK-05/06              | 四页真实 IPC 交互；Chat 编辑/再生成/停止/usage/上下文交接；项目打开与创建分离、保存冲突、授权构建；任务历史与结果交接     | 编辑器仍是 textarea 加 tabs/行号状态；完整 IDE 与高级编辑体验未完成 |
| DESK-08                 | 保留 Web Auth/Chat/Settings/Storage、本地 D1/R2 与共享包方向                                                              | 远端部署 P1-15 继续 BLOCKED                                         |
| DESK-09                 | 从单一 E2E 扩展为安全、凭证、迁移、Chat、Projects、Work、拒绝、取消、崩溃场景                                             | 最终结果见 TEST_REPORT.md；离线不替代 live                          |
| DESK-10/11              | per-user NSIS、asInvoker、卸载保留数据配置；源码/安装包/ASAR 哈希溯源；实际安装验收脚本                                   | 干净 Windows 的安装/首次启动/卸载和 Win10/11 分别验收               |
| P2-02/03/04/19、DESK-12 | 三家原生协议、工具回传、错误/超时/取消/usage 测试；独立付费授权与预算 gate                                                | 三家分别授权后的 live 调用和完整真实 AI 工作流                      |

重要回归修复包括：Windows Git 空配置路径不兼容、Projects 返回值重复包装，以及库和 Electron 入口重复注册执行器导致一次批准执行两次。测试保留副作用计数为一次的断言。模型调用不存在的工具现在必须记录 tool.failed 并以失败收口，不能展示空结果完成。

## 测试证据和判定方式

所有项目、数据库和凭证测试使用独立临时目录；Electron fixture 同时隔离 Chromium profile。Playwright 单 worker、零重试，并显式启用 Chromium sandbox。截图来自实际 Electron 窗口。

- 以下 **205 PASS / 3 live SKIPPED、18/18 Electron PASS** 及专项计数均为上一轮历史记录；本次 WIP 修改不继承这些结论。CLOSE-R0 的实际命令、退出码与未执行项以 TEST_REPORT.md 顶部为准。
- 上一轮默认离线回归 **205 PASS / 3 live SKIPPED**；源码真实 Electron **18/18 PASS**（零重试）。具体历史命令及中途失败修复见 TEST_REPORT.md。
- Provider 本地协议 101 PASS：93 项真实 loopback HTTP 原生协议及 8 项 live 授权/预算检查，不是真实账号验收。
- 真实产品入口的 RPC / 审批 / 取消专项 15 PASS；Agent 策略 27 PASS；文件/Git/进程/真实模板专项 12 PASS。中途旧入口通过记录不用于最终放行。
- 凭证、SQLite/恢复、受控数据库备份还原测试 17 PASS。备份覆盖 SQLite，不包含本机项目源文件或系统绑定凭证。
- 首轮 E2E 9 PASS / 9 FAIL，发现重复执行及测试契约问题；次轮 17 PASS / 1 FAIL，发现未注册工具缺少失败收口。所有失败保留原因，不删除断言、不提高重试。
- 全仓 TypeScript、Lint、Format、本地 D1 迁移、Web/Desktop 构建均实际执行通过；安装产物与 live 结果保持独立，不能由源码测试推定。

报告与截图：`test-results/desktop/results.json`、`test-results/desktop/html/`、`test-results/desktop/artifacts/`。构建输出与测试产物均不提交 Git。

## Provider 独立验收矩阵

| Provider      | 原生本地 HTTP / 错误 / 工具 / usage | 真实账号调用                  | 真实桌面 Agent 闭环 |
| ------------- | ----------------------------------- | ----------------------------- | ------------------- |
| OpenAI        | 自动化通过，Responses API           | BLOCKED：未经付费授权，未执行 | BLOCKED             |
| Anthropic     | 自动化通过，原生 Messages 协议      | BLOCKED：未经付费授权，未执行 | BLOCKED             |
| Google Gemini | 自动化通过，原生协议                | BLOCKED：未经付费授权，未执行 | BLOCKED             |

`RUN_LIVE_PROVIDER_TESTS=1` 和存在 key 都不足以授权请求。还须对目标服务商设置 `RUN_LIVE_OPENAI_TESTS` / `RUN_LIVE_ANTHROPIC_TESTS` / `RUN_LIVE_GEMINI_TESTS=I_AUTHORIZE_BILLABLE_REQUESTS`，并明确对应 `LIVE_*_MAX_REQUESTS`、`LIVE_*_MAX_OUTPUT_TOKENS`、`LIVE_*_MAX_TOTAL_TOKENS`。当前 live 套件每家仅单个有限文本请求，禁透明重试、跳转及额外工具回合；这一步通过后仍需另验真实多轮、工具/多模态和安装产物工作流。Token/请求预算不等同于已核验的美元价格硬上限。

模型能力目录记录官方来源及核验日期。已 deprecated 的 Argon 不在默认可选目录；当前 SDK 无法可靠映射 Terra/Luna reasoning 控制，故不向 UI 宣称该参数可用。不将 key-ready 标签视为模型连接成功。

## Windows 安装与运行矩阵

| 项目                                     | 当前证据                                                                            | 结论                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Windows 本机源码构建后的真实 Electron    | 2026-12-07 当前源码：sandbox、凭证、项目、任务、取消/崩溃/重启及 Job 生命周期自动化 | 30 PASS，0 failed/skipped/flaky（单 worker、零重试） |
| 中文和空格的数据/项目目录                | fixture 使用真实中文及空格的数据/项目目录，已随上述 30 项执行                       | 源码通过；打包产物待复验                             |
| Windows x64 NSIS                         | 尚未生成来源绑定的候选产物                                                          | R0/R1 不打包，待 R2 验收                             |
| 实际安装后 EXE、非管理员启动、DPAPI 重启 | 验收脚本具备实际产物路径及 app.isPackaged 断言                                      | 尚未运行，BLOCKED                                    |
| 全新安装、旧版安装升级、异常安装、卸载   | 需要干净系统及旧安装基线；不能据打包结果推定                                        | BLOCKED                                              |
| Windows 10 与 Windows 11 分别安装        | 当前仅一台宿主的源码窗口自动化                                                      | BLOCKED                                              |
| 安装包签名                               | 未配置正式签名或公开发布                                                            | 仅内部未签名候选产物                                 |

`desktop-acceptance.ps1` 默认仅记录阻塞，必须显式指定安装与干净隔离宿主开关；卸载还需独立开关。它拒绝现有 EpoCanvas 注册项、快捷方式与进程，使用临时中文/空格安装目录，比较安装后的 EXE/ASAR 哈希，并在卸载前后核对测试实际 SQLite/vault 文件哈希。脚本语法验证不等于实际安装通过。

## 安全边界与尚未放行项

- 独立 Executor、路径规范化、最小环境和审批不是 OS 命令沙箱。默认受控模式不开放自主 Shell；用户授权的项目脚本仍可用本机账户权限访问项目外数据和网络。
- 旧 taskkill 路径的历史探测证实父进程先退出时 detached 后代可能存活，探测后已独立清理。当前实际实现为 `windows-job.cpp`、`windows-job.ts` 与 ProcessSupervisor：目标挂入 Job 后再恢复，禁 breakaway，owner/ancestor 退出时清理并要求空 Job 确认。2026-12-07 在当前源码已验证的层级：已编译（MSVC 生产 helper、测试 helper 与 probe）、原生专项通过（smoke 25、containment 20 + protocol 13）、产品入口通过（真实 Executor IPC 21）、Electron 窗口通过（30 项，含 Main 正常/强制退出时的进程树回收）。未验证层级：NSIS 打包运行时中的 Job 生命周期、真实原生对话框点击、安装路径；不能宣称全部后代在任何环境下均可回收。Job 不隔离文件、网络或账号权限。
- 文件检查拒绝路径穿越、UNC/ADS/特殊路径、junction/symlink、硬链接及受保护文件；仍不证明能够防御同账户恶意进程在校验与操作间替换目录的所有竞态。
- Windows DPAPI 不防御同一用户权限下所有恶意进程。系统存储不可用时拒绝持久化；不会启用可预测软件密钥 fallback。
- 任务中断后仅恢复历史和 interrupted 状态，不自动重放副作用。数据维护恢复到新目录，原数据保留。
- Desktop 附件、图片输入、联网搜索、完整编辑器语法能力、长时间压力和更广故障矩阵没有被本轮基础回归自动视为完成；未显示为可用功能的保留原计划。
- P1-15、云端 P3–P10、独立 Codex/Claude/Gemini CLI Harness、正式签名、许可证、正式版本号及公开发布均未擅自推进。

## 最少后续操作

1. CLOSE-R1 保持 IN_PROGRESS：先补足原始 Worker 退出原因的直接证据；现存通过记录不替代此项调查。R2 本轮不开始。
2. 在另行安排的可弃用干净 Windows 环境，对准确源码 SHA/安装包 manifest 执行实际安装验收；另补 Windows 10、升级、异常退出/安装与卸载覆盖。保留 `source → package → verify` 来源绑定流程，不能复用旧安装包生成新manifest。
3. 分别批准三家 Provider 的凭证、请求/Token/费用预算，再执行 live 小额协议验收及完整安装产物 AI 编程工作流。不要把真实 key 写入日志、Git 或聊天内容。
4. 只有剩余门槛都有当前源码对应证据后才评估 Stage 1 RC；原始 P3–P10 后续路线继续保留。
