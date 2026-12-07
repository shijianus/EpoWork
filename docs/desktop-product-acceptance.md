# Desktop Stage 1 Product Readiness — 验收与交付记录

日期：2026-12-08（Asia/Taipei）。产品：EpoCanvas AI Workspace；版本沿用 0.1.0 Alpha，未新增正式版本号。

## CLOSE-R3A 当前独立验收

指定运行 [47866047463](https://github.com/shijianus/EpoWork/actions/runs/47866047463) 的源码是 `2b22a9a7b2e24999dc5fa33325d3808f1661087c`，分支为 `desktop/stage1-readiness`。Ubuntu verify 通过；Windows Server 2025 x64、Node22.23.5 上 smoke、单 worker 零重试离线测试、来源绑定构建、NSIS verify 和源码 Electron30/30通过。已安装核心套件3失败/2授权跳过，整个运行FAIL；上传成功不能改变此结论。日志中的首个错误是验收 fixture 拒绝保留数据目录不在 Node `os.tmpdir()` 下，随后缺 SQLite/vault 是下游结果。脚本原用 .NET 临时目录创建路径，本轮统一为 Node 临时目录来源，fixture 的边界检查保留。修复后的远端安装结果须由后续准确SHA的运行给出。

R2 内部 Setup 的构建来源仍是 `3489c72bdcc8fa22d1648163a88c3562c010b8f5`，SHA256 `07a3930ba79e313dee88924acb29271444b370703e28354acef8a7248077a990`；原 ZIP SHA256 `f9c5f5e931e416f9abf8654b03bed80b350267e8db10af2463441769227542d8`。当前 CI 的另一次 Setup SHA256 是 `adb1e00b9a0edbb82ed703ff1837baa3212206e373fc51b1cd22743998dbcfdc`，绑定 `2b22a9a…`。它来自失败运行，不能替换内部候选或重写其构建来源。

| 门槛                     | 当前结果及独立证据                                                            |
| ------------------------ | ----------------------------------------------------------------------------- |
| REMOTE_CI                | FAIL：指定run安装验收step13退出1，其余相关测试通过                            |
| CI_PACKAGE               | BUILD_VERIFY_PASS：实际Setup哈希见上；该run整体失败，非成功发布               |
| SERVER_INSTALLED_CORE    | FAIL：NSIS安装和文件核对成功，3核心测试在fixture初始化被拒绝，未证明产品启动  |
| WIN11_INSTALLED_PRODUCT  | BLOCKED：本地为Win11 x64，Sandbox HypervisorPresent=false；未在日常主机安装   |
| WIN10_INSTALLED_PRODUCT  | BLOCKED：无授权Win10 x64验收机                                                |
| INTERACTIVE_INSTALL      | BLOCKED：未观察可见NSIS向导、默认安装目录和实际快捷方式启动                   |
| UPGRADE_MIGRATION        | BLOCKED：无真实可追溯的更旧版本基线；新脚本只接受本轮创建并登记身份的隔离安装 |
| UNINSTALL_RETENTION      | BLOCKED：指定CI未产生实际DB/vault保留证据，未执行成功的保留/重装验证          |
| INSTALL_FAILURE_RECOVERY | BLOCKED：未实际执行受控中断与重试恢复                                         |

新安装脚本单独记录15个场景。中文/空格路径的静默安装不覆盖可见向导或默认目录；覆盖到独立路径的测试数据不证明默认APPDATA/LOCALAPPDATA行为；提权runner不证明普通用户启动。仅在对应实际场景观察通过后才改变各门槛。`PASS_WITH_MANUAL_SCENARIOS` 仅表示脚本覆盖的核心通过，手工门槛仍保留。

来源验证分三层：

1. 构建机使用原 `scripts/desktop-acceptance.mjs verify`，需要精确 Git 工作树快照及 NSIS、主EXE、ASAR、原生helper四类产物，全部安全检查维持原样。仅下载旧CI的Setup和manifest无法执行这层完整验证。
2. 独立验收机使用 `scripts/desktop-independent-verify.mjs verify`，显式提供可信来源的完整source SHA、Setup SHA256、manifest SHA256，核对四类产物及可选已安装目录的三文件size/hash。该工具验证所pin字节的一致性，不重建源码、不证明manifest真实性或Authenticode。新CI成功候选上传这四类文件、受控manifest、验证工具和有限验收摘要；失败仅上传固定结构的失败摘要。
3. 普通用户使用 PowerShell `Get-FileHash -Algorithm SHA256`，将下载Setup/ZIP与独立可信渠道的预期SHA256比较；仅证明下载完整性。产品使用内置Electron/Node运行时，启动设计不要求另装Node、pnpm或MSVC；无开发工具的干净环境行为待R3B实测。独立验证工具自身使用Node。Git/Node/npm等项目构建工具链另行检测，缺少时应明确列出，不能宣称所有项目无需外部工具即可构建。

已观察的开发/验收工具运行版本为 CI Node22.23.5、pnpm10.34.5，以及本地 Node24.14.0；未升级依赖，不据此推定所有22/24小版本或无开发工具的系统都已实测。Actions内部运行其JavaScript action的Node24与setup-node提供的项目Node22是两层版本。

CLOSE-R3B入口：用户批准后推送本轮本地准确提交，核对新run的head_sha与安装步骤；在授权干净Win11/Win10 x64环境分别补可见向导、默认目录、普通用户、实际快捷方式、默认数据目录、无开发工具启动、DPAPI/SQLite/helper与授权构建取消。升级必须先提供真实旧产物及manifest，使用单独Create/Upgrade收据流程；中断恢复、卸载保留、重装恢复分别留证。历史Worker原因继续UNKNOWN，live Provider全部关闭。不得通过静态脚本、Server结果或旧main CI代替这些环境门槛。

证据：`test-results/close-r3a-20261208/`。最终本地脚本115 PASS/1平台SKIP；真实DPAPI收据往返及Node原始临时路径的session创建通过。Typecheck/lint/format/diff通过；三次固定完整containment/protocol各33/33，3x23报告均无标记残留或清理错误。没有本地实际安装，修复后的远端结果待R3B。

完整下载的CI验收ZIP（189条目）SHA256为`be3d5b6564400e522ad7d2bd18734df6eba794c820c376713022b990f765daab`，其中原manifest证实source before/after均2b22a9a，三安装文件hash/size与包记录一致。大安装包ZIP只下载78168064/124773347 bytes后按预算停止，不宣称本地完整下载核验。当前旧上传缺主EXE、ASAR、helper，因此不能用于完整独立verify；新CI上传清单已补足四类字节。CI签名探测出现Microsoft.PowerShell.Security模块加载失败，签名状态NOT_VERIFIED，不以shell退出0当作签名检查通过。

以下R2历史记录保留其原有时间和结论。

## 总体结论

**CLOSE-R2 内部测试候选已交付 / CLOSE_R1=PASS（功能证据及负责人裁决）/ Stage1 RC=BLOCKED。** 二进制的准确源码为 `3489c72bdcc8fa22d1648163a88c3562c010b8f5`；干净源码上来源绑定 `source → package → verify` 全退出0，构建前后树哈希一致。NSIS Setup SHA256 为 `07a3930ba79e313dee88924acb29271444b370703e28354acef8a7248077a990`，124723878 bytes，未签名。没有重复打包或覆盖原始manifest。

本轮十条串行回归在 `121b5a8391db2d8a33210153d816cb5093d1da4d` 全exit0：319 PASS/3 live SKIP、30/30源码E2E、25/25 Smoke，与基线一致；构建SHA仅后补四份文档。23当前Job场景无残留或清理错误，无Worker异常。实际win-unpacked EXE验收及修正驱动后的仓库入口复验均3 PASS/2授权BLOCKED skip，app.isPackaged=true，覆盖窗口/sandbox/IPC、SQLite/DPAPI重启、Projects revision、真实原生确认构建、取消和detached后代清理，后续进程残留0。此结果不代表NSIS实际安装或完整模型Chat/Work通过。证据目录 `test-results/close-r2-final-20261207T031517Z/`，交付目录 `delivery/EpoWork-Stage1-win-x64/`。

构建后仅同步两份打包验收测试驱动并补文档；typecheck/lint/format及真实打包入口复验均通过。原生按钮操作期望由仅InvokePattern扩为允许BM_CLICK，保留实际授权目标和产品行为断言。历史Worker原始原因/code/signal仍未知，负责人接受保留进入R2，不重新归因。真实安装、Win10/11分别覆盖、三家live和当前远端CI仍BLOCKED；DPR-04/05/07/08及原P3～P10、ADR-009保留。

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
| 中文和空格的数据/项目目录                | source30及packaged3使用实际中文/空格数据与项目目录                                  | 源码及打包核心通过；安装目录待验                     |
| Windows x64 NSIS                         | source→package→verify绑定3489c72，真实Setup及四产物哈希核验                         | PASS，未签名内部候选                                 |
| 实际安装后 EXE、非管理员启动、DPAPI 重启 | 非管理员win-unpacked EXE的DPAPI/SQLite重启已通过；Setup未运行                       | 打包核心PASS；实际安装BLOCKED                        |
| 全新安装、旧版安装升级、异常安装、卸载   | 需要干净系统及旧安装基线；不能据打包结果推定                                        | BLOCKED                                              |
| Windows 10 与 Windows 11 分别安装        | 当前仅一台宿主的源码窗口自动化                                                      | BLOCKED                                              |
| 安装包签名                               | 未配置正式签名或公开发布                                                            | 仅内部未签名候选产物                                 |

`desktop-acceptance.ps1` 默认仅记录阻塞，必须显式指定安装与干净隔离宿主开关；卸载还需独立开关。它拒绝现有 EpoCanvas 注册项、快捷方式与进程，使用临时中文/空格安装目录，比较安装后的 EXE/ASAR 哈希，并在卸载前后核对测试实际 SQLite/vault 文件哈希。脚本语法验证不等于实际安装通过。

## 安全边界与尚未放行项

- 独立 Executor、路径规范化、最小环境和审批不是 OS 命令沙箱。默认受控模式不开放自主 Shell；用户授权的项目脚本仍可用本机账户权限访问项目外数据和网络。
- 旧 taskkill 路径的历史探测证实父进程先退出时 detached 后代可能存活，探测后已独立清理。当前实际实现为 `windows-job.cpp`、`windows-job.ts` 与 ProcessSupervisor：目标挂入 Job 后再恢复，禁 breakaway，owner/ancestor 退出时清理并要求空 Job 确认。2026-12-07 在当前源码已验证的层级：已编译（MSVC 生产 helper、测试 helper 与 probe）、原生专项通过（smoke 25、containment 20 + protocol 13）、产品入口通过（真实 Executor IPC 21）、Electron 窗口通过（30 项，含 Main 正常/强制退出时的进程树回收）。未验证层级：真实安装路径/升级/卸载及安装后的生命周期；R2已在打包EXE核心3场景中验证真实原生按钮、包内helper和detached取消，仓库入口复验通过。不能宣称全部后代在任何环境下均可回收。Job 不隔离文件、网络或账号权限。
- 文件检查拒绝路径穿越、UNC/ADS/特殊路径、junction/symlink、硬链接及受保护文件；仍不证明能够防御同账户恶意进程在校验与操作间替换目录的所有竞态。
- Windows DPAPI 不防御同一用户权限下所有恶意进程。系统存储不可用时拒绝持久化；不会启用可预测软件密钥 fallback。
- 任务中断后仅恢复历史和 interrupted 状态，不自动重放副作用。数据维护恢复到新目录，原数据保留。
- Desktop 附件、图片输入、联网搜索、完整编辑器语法能力、长时间压力和更广故障矩阵没有被本轮基础回归自动视为完成；未显示为可用功能的保留原计划。
- P1-15、云端 P3–P10、独立 Codex/Claude/Gemini CLI Harness、正式签名、许可证、正式版本号及公开发布均未擅自推进。

## 最少后续操作

1. 内部候选交付已完成：`delivery/EpoWork-Stage1-win-x64/`及ZIP，Setup SHA256 `07a3930ba79e313dee88924acb29271444b370703e28354acef8a7248077a990`；ZIP SHA256 `f9c5f5e931e416f9abf8654b03bed80b350267e8db10af2463441769227542d8`，71文件逐项核验。仅用户批准后push当前desktop分支，再核对准确head_sha的CI，不能借用旧main。
2. 在另行安排的可弃用干净 Windows 环境，对准确源码 SHA/安装包 manifest 执行实际安装验收；另补 Windows 10、升级、异常退出/安装与卸载覆盖。保留 `source → package → verify` 来源绑定流程，不能复用旧安装包生成新manifest。
3. 分别批准三家 Provider 的凭证、请求/Token/费用预算，再执行 live 小额协议验收及完整安装产物 AI 编程工作流。不要把真实 key 写入日志、Git 或聊天内容。
4. 只有剩余门槛都有当前源码对应证据后才评估 Stage 1 RC；原始 P3–P10 后续路线继续保留。

最终独立哈希复核（2026-12-07）：原始18a4e6c3仍在提交链中；四份实际产物、原始source/artifact manifest、70个交付清单文件与ZIP内71条目重新核验一致；159份当时已索引命令日志digest一致。最终进程扫描无候选/测试/helper/构建残留。详见test-results/closure-final-20261207/，本次只读复核没有重复测试或打包。二进制来源仍为3489c72；上一轮无NSIS/最终退出码的打包不补写为成功；安装、跨Windows版本、真实Provider与Stage1 RC仍BLOCKED。
