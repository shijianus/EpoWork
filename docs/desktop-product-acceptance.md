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

## CLOSE-R3B Live：逐 Provider 人工操作与只读证据核验

当前三家均 **BLOCKED：没有真实付费调用授权**。本节是后续获得授权后的操作规程，本次没有执行其中的真实请求、读取真实 key、启动生产 testProvider 或注入调试能力。上面的 R3A FAIL、九项安装门槛及原始 source/artifact manifests 保留，新增 Live 证据不得重绑旧二进制的源码。

`tests/e2e/packaged.spec.ts` 末尾按 Provider × NATIVE/CHAT/WORK 展开为九个独立入口，只消费既有人工证据。路径优先级为 `EPOCANVAS_LIVE_<OPENAI|ANTHROPIC|GEMINI>_<NATIVE|CHAT|WORK>_EVIDENCE`、该家 `EPOCANVAS_LIVE_<OPENAI|ANTHROPIC|GEMINI>_EVIDENCE`、`EPOCANVAS_LIVE_EVIDENCE`。某单元没有路径时，附 BLOCKED 缺项后 skip；显式空路径、文件缺失、损坏、缺目标阶段或与当前 EXE 不一致时失败。仅核验被选 Provider/阶段，其他单元保持 BLOCKED。三个原有打包核心场景不提供 Live 证明。

`scripts/desktop-live-evidence.mjs` 只读取已有材料，重新计算哈希、只读查询 SQLite，并执行固定的只读 Git 查询。它不启动产品、不调用 Provider、不读取 vault/key、不执行项目脚本、不改任何证据文件。结果 `MANUAL_EVIDENCE_VERIFIED` 的含义是人工观察与所提供字节一致；输出始终包含 `automaticLiveExecution: NOT_RUN`、`operatorAuthenticity: NOT_CRYPTOGRAPHICALLY_VERIFIED`、`sourceRebuild: NOT_RUN`。人工签名、JSON 中的 exitCode、保存的日志和服务商导出来源仍需独立审阅，不能宣称该工具自动运行或认证了 Live 流程。仅填写人工 usage 汇总无法通过：计数必须来自产品原始账本，并逐操作对应有原生 ID 和 usage 的 Provider 响应导出。

| Provider                 | NATIVE：原生请求/usage    | CHAT：stream/stop/edit/regenerate/重启 | WORK：工具/审批/取消/构建/交接 |
| ------------------------ | ------------------------- | -------------------------------------- | ------------------------------ |
| OpenAI (`openai`)        | BLOCKED：待独立授权与证据 | BLOCKED                                | BLOCKED                        |
| Anthropic (`anthropic`)  | BLOCKED：待独立授权与证据 | BLOCKED                                | BLOCKED                        |
| Google Gemini (`google`) | BLOCKED：待独立授权与证据 | BLOCKED                                | BLOCKED                        |

三阶段独立核验；某家某阶段完整时只改变该单元。G3 需要该家 NATIVE 与 CHAT 两个独立单元均通过，Work 门槛还需该家 WORK。每份 contribution 仅有一个阶段、一个完整 grant 和独立 project/conversation/authorization ID，不跨授权拼接 feature 来凑齐成功。CLI 选定一个单元通过时，其余矩阵仍为 BLOCKED；NATIVE 不要求桌面安装证明，CHAT/WORK 必须核对来源绑定实际产物。不以单家、单模型、离线 fixture 或历史记录推定其他单元通过。

### 1. 授权、准确产物与隔离准备

1. 由用户另行批准具体 Provider、准确模型 ID、操作人、有效期、请求/Token/工具回合/时长及费用范围。逐家创建独立 `Live acceptance <provider> <date>` 项目和同前缀 Chat 标题，记录真实 `projectId`、`conversationId`；项目模板选择 `node-ts`，不得复用日常项目或其他 Provider 的范围。用产品正式 UI 建立这些对象并记录 ID，不用 renderer evaluate、IPC 注入或修改数据库生成对象。
2. 从独立可信渠道取得完整 source SHA、原始来源绑定 artifact manifest 的 SHA-256，保留其原件。提供 Setup、主 EXE、app.asar、生产 helper 四类实际字节，以及本次运行目录的 EXE/ASAR/helper。核验工具复用 `desktop-independent-verify.mjs` 的四产物及安装三文件核对；仅有下载清单或签字不够。准确新产物必须真实包含相应 Settings/账本功能；旧产物不能因填写新 SHA 而升级为本轮通过。完整构建机来源验证仍使用原 verify 流程。
3. 在正式 Settings 手工保存真实 key，使用 persistent 系统存储；**输入、替换和保存 key 期间停止 trace、屏幕录制和截图**，不把 key 放入终端、环境变量、验收 JSON、Git 或聊天。仅在字段清空后记录不含秘密的保存结果和 `electron_safe_storage` 状态。本规程中的 key 阶段附件仅接收脱敏 txt/log/json，不接收截图。核验工具拒绝 vault、credentials、secrets、.env 等凭证文件作为输入。
4. 在 Settings 的 Live acceptance 授权输入中填写以下完整契约，所有值均来自用户本次明确批准。`id/projectId/conversationId` 为真实标识，不复制示例占位文字；`maxInputTokens` 是**累计输入**，`maxOutputTokens` 是**每次请求输出**，`maxTotalTokens` 为累计输入加输出。Settings 保存须由实际原生 dialog 确认，记录授权 ID、目标 Provider/model/project/conversation 及观察者。不得替换 `dialog.showMessageBox`；fixture 的 `setNativeBuildDecision` 对 packaged 拒绝执行。

```json
{
  "version": 1,
  "id": "USER_APPROVED_AUTHORIZATION_ID",
  "providerId": "openai",
  "modelId": "EXACT_APPROVED_MODEL_ID",
  "projectId": "ACTUAL_PROJECT_ID",
  "conversationId": "ACTUAL_CONVERSATION_ID",
  "approvedBy": "ACTUAL_OPERATOR",
  "approvedAt": "ACTUAL_ISO_TIMESTAMP",
  "expiresAt": "ACTUAL_ISO_TIMESTAMP",
  "maxRequests": "USER_APPROVED_INTEGER_1_TO_100",
  "maxInputTokens": "USER_APPROVED_INTEGER_1_TO_1000000",
  "maxOutputTokens": "USER_APPROVED_INTEGER_1_TO_65536",
  "maxTotalTokens": "USER_APPROVED_INTEGER_1_TO_1000000",
  "maxAgentToolRounds": "USER_APPROVED_INTEGER_0_TO_25",
  "maxDurationMs": "USER_APPROVED_INTEGER_1_TO_900000",
  "cost": {
    "currency": "USD",
    "approvedAmount": "USER_APPROVED_POSITIVE_NUMBER",
    "limitation": "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
    "acknowledged": true
  },
  "retryPolicy": "NO_AUTOMATIC_RETRIES"
}
```

以上是完整保存契约的字段说明，预算和金额须为 JSON number，时间须为真实 ISO 时间。桌面 Settings 表单接受 Provider/model/project/conversation、预算、费用和 scopes，实际产品生成 id/approvedAt/expiresAt；以原生确认后产品保存的契约为准，不能修改账本补出本来没有的授权。费用由用户在 Provider 账号侧管理，Token 限额不是美元硬上限。独立包装为 `{kind:"operator-live-approval",authorization:<产品或原生测试使用的完整契约>,scopes:[<单一阶段及另批本地权限>],operatorRecord:<引用>}`。NATIVE 仅 `["NATIVE"]`；CHAT 仅 `["CHAT"]`；WORK 为 `["WORK","PROJECTS_BUILD"]`，需要自主命令才另批 `WORK_RUN_COMMAND`。用户授权记录须已有明确模型、费用、有效期和范围，不能用验收人自行补签代替。

### 2. NATIVE：先核验最小原生调用

1. NATIVE 是独立原生测试，不是桌面 Chat。只有用户另行明确批准实际付费执行后，才可为一家设置 `RUN_LIVE_PROVIDER_TESTS=1`、该家 `RUN_LIVE_<OPENAI|ANTHROPIC|GEMINI>_TESTS=I_AUTHORIZE_BILLABLE_REQUESTS`、三个对应 `LIVE_*_MAX_REQUESTS/MAX_OUTPUT_TOKENS/MAX_TOTAL_TOKENS` 及完整 `LIVE_*_AUTHORIZATION_JSON`。凭据必须经另行批准的本地安全注入；本次不取 key、不设置授权开关、不执行请求。契约限单次请求、0工具回合、输入≤256、输出16～128、总量256+输出～512、时长≤15000ms，禁自动重试。它不继承桌面授权。
2. 获授权后的入口为 `pnpm exec vitest run tests/integration/providers-live.test.ts --maxWorkers=1 --no-file-parallelism --retry=0`，提示固定 `Reply with OK only.`。测试留存 `test-results/provider-native-acceptance/<provider>-<authorizationId>.json`，以独占创建拒绝同授权重跑。收据包含协议、精确 scope/limits、实际 attempts、原生 request/response ID、elapsedMs、status、usageKnown 和 usage；不归档 key、正文、授权头或上游错误。协议是 Responses／Messages／streamGenerateContent。
3. 核验原生收据及用户批准记录，另保存 `native-protocol` 的人工观察。NATIVE 不需要桌面 setup、SQLite、Git 或 artifact；其 source SHA 仍须外部固定。它不能证明桌面 Chat/Work。NATIVE correlation 的 operationId 使用 authorizationId，只接受同一实际请求，不以 request+response 两种 ID 计为两次请求。
4. 从服务商控制台、支持渠道或已有无秘密原生响应取得可复核导出，按原生 body response ID 对应收据；request header ID 只是补充。OpenAI 原生 JSON 有 `object:"response"/id/model/usage.input_tokens/usage.output_tokens`；Anthropic 有 `type:"message"/id/model/usage`，输入包括 cache creation/read；Google 有 `responseId/modelVersion/usageMetadata`，输出包括 candidates+thoughts。返回准确版本须与获批 modelId 完全相同，无法对齐别名就 BLOCKED。来源仍须独立人工鉴别，不接受自行编造响应或每日汇总。
5. 原生失败、usage UNKNOWN、导出缺失或不完整都不能判 NATIVE 通过；不以 0 补未知。桌面同样保留原始 `live-acceptance.json` 或 `live-acceptance.json.<grantId>.json` archive，含完整 authorization/scopes/receipts/blocked。每条 receipt 保留 operationId、operationMode/messageId（Chat）、时间、结果、requests、Token、usageKnown、toolRounds 和 nativeResponseIds，不删失败/停止/取消记录。未知 usage 必须锁授权，停止后续请求；补获服务商 usage 不能覆盖产品 UNKNOWN。到期、耗尽或未知后必须停下；历史有效期内的证据可回顾，不延长授权。

### 3. CHAT：流式、停止、编辑/再生成与同 ID 重启

在同一获批 Chat 下分别观察 stream、Stop、编辑用户消息、Regenerate，每项对应独立操作。产品 receipt 的 operationMode 必须分别为 send/send/edit/regenerate，messageId 与 SQLite assistant 行精确一致；content.operationId/mode 存在时也须一致，usage/status/实际正文必须匹配。编辑/再生成会替换旧消息，须在替换前退出并保存关闭快照，以 action.database 引用原行。Stop 可能使 usage UNKNOWN；发生时本授权保持 BLOCKED 并立即停止，不能为了凑齐四项继续请求。所有实际请求包括失败和停止都消耗预算。

在固定的准确 EXE 和同一 userData 完全退出后重启。操作记录须包含每一侧真实 PID、绝对 executable 与 userData；重启前后各留一份已关闭 SQLite 快照与 SHA-256，记录原 conversationId/messageIds 和正文/usage。核验器逐行比较两快照，不能只拿一份 DB 配不同 PID 声明。快照无 `-wal/-shm/-journal`，不改原数据库 journal mode。核验仅读取 projects/conversations/messages/runs/run_events，不查询凭证表。

### 4. WORK：受控改文件、审批、取消、构建与交接

1. 在获批的独立 node-ts 项目准备无网络基线：保留 `src/index.mjs` 中待修复的 `greet`，人工加入下列 Node 断言文件。将 package.json 的 scripts **只**设为 `{"build":"node --test src/index.test.mjs","test":"node --test src/index.test.mjs"}`，不添加 dependencies/devDependencies、不 install。通过另行允许的本地 Git 操作初始化并提交基线，记录完整 baseCommit；先保存源文件 before 副本及哈希。此基线提交只发生在验收临时项目，非 EpoWork 仓库。

```js
import assert from "node:assert/strict";
import test from "node:test";
import { greet } from "./index.mjs";
test("live acceptance greeting", () => assert.equal(greet("acceptance"), "Hello, acceptance!"));
```

2. Work 默认使用 **Controlled**、所有写入逐次审批、禁 Shell。提示真实模型修复 greet，最终源文件限定为下列无网络内容。观察 tool request 与目标路径/参数，批准一次真实写入，再安排独立可拒绝写入并 Reject，确认拒绝没有落盘；另起一个请求在运行时 Cancel，确认真实终态、进程清理与 UI 恢复。分别保留真实 run ID、approval ID/decision、run_events、文件前后哈希、窗口与清理记录。审批通过/拒绝必须在 SQLite 有 `approval.resolved` 的 `approve_once/reject`，取消要有 `run.cancelled` 和同 ID 的 cancelled run。不得凭计划步骤或静态按钮判通过。

```js
export function greet(target = "World") {
  return `Hello, ${target}!`;
}
```

3. 构建走 Projects，将命令精确设为 `node --test src/index.test.mjs`。记录项目根、完整命令、scope=`PROJECTS_EXACT_COMMAND`，由真实 OS 原生 dialog 点击 `Run with my account permissions` 后运行。保存实际 stdout/stderr（stderr 可为空）、开始/结束时间与真实 exitCode=0，stdout 必须有该断言名称、`# pass 1`、`# fail 0`。构建授权只适用于该目录/该命令，不外推为 Work Shell 授权。核验工具只核对这些既有材料，绝不执行该脚本。
4. 若确需 Work `run_command`，必须**另行**批准 `WORK_RUN_COMMAND` scope，使用 `trusted_project`，真实原生确认项目权限，并对每条命令逐次审批。记录每次 runId、projectId、完整命令、决定及附件。此有限规程只接受相同 Node 断言命令，不能借此执行 npm install、网络命令或任意 Shell。若无法完整留证，回到 Controlled 路径或 BLOCKED。
5. 每家单独在 node-ts 验收项目留下已提交基线；保留精确 `baseCommit`、仅 `src/index.mjs` 的 before/after 文件、原始 `git diff --binary --no-ext-diff --no-textconv <baseCommit> --`、哈希及完整文件列表。核验器将完整 diff、Git HEAD、基线 blob、实际工作文件和 before/after bytes 逐一核对，最终源内容固定为本节 greet。项目 scripts 固定为无网络 `node --test src/index.test.mjs`、无依赖的 package.json；核验器只比对 stdout 的真实断言名/pass/fail、exitCode 和授权，不运行 fixture。每家分开保留审批/拒绝/冲突/取消的 SQLite run；approval 必须精确绑定 `approvalId/toolCallId/projectId/path/content/expectedRevision`，revision 来自先前 `read_file` 的真实完成结果。Reject 或 revision conflict 必须有同 ID 的 `tool.failed` 和 run `failed`，实际磁盘字节保持不变；批准写必须有 `tool.completed/file.modified` 且字节和 actual Git diff 一致。真实 handoff 到 Projects 与获批 conversation；Chat 内容需含同一 `sourceRunId/sourceProjectId` 及实际 run 结果。
6. 非法工具失败可引用**同一准确源码 SHA 的离线 fixture**：保留原测试命令、exit0、`tool.failed`、terminal=`failed` 和原始日志/附件，明确 `mode:"OFFLINE_FIXTURE",claimsLive:false`。它补充 G6 的负向行为，永远不标为 Live Provider 产生的非法调用。本轮不为获取这种负向事件额外发真实请求。
7. 在完成任务中观察结果 handoff 到 Chat 和 Projects，打开实际变更文件与结果，检查上下文包含正确 run/project 内容。退出后用同 EXE/userData 重启，原 runId、projectId、conversationId、消息和 diff 仍在；存入重启 before/after ID/PID、SQLite 快照和附件。服务商 correlation 必须覆盖同授权账本的全部操作，包括拒绝/取消阶段产生的请求。

### 5. receipt 文件契约、核验命令与判定

所有文件引用均为 `{ "path": "相对 receipt 的路径或明确绝对路径", "sha256": "实际字节的64位小写SHA256" }`，不接受目录、symlink/junction 或硬链接。以已有材料组装 receipt，不能凭填写该文件制造观察、usage 或授权；每个引用都必须对应原件。source/artifact manifests 不改写。顶层结构如下，`providers` 可阶段性只放一家的已有证据，其他矩阵项保持 BLOCKED。

```text
{
  version: 1, kind: "desktop-live-manual-evidence", sourceSha: <完整source SHA>,
  artifact: {manifest: <引用>, artifactRoot: <四产物根>, installedRoot: <实际运行根>},
  providers: [{
    providerId, modelId, authorizationId, projectId, conversationId,
    stages: ["NATIVE", "CHAT", "WORK"],
    operatorApproval: <授权包装JSON引用>, productLedger: <原live-acceptance.json引用>,
    providerUsage: <correlation JSON引用>, database: <完整SQLite快照引用>,
    observations: {NATIVE: <JSON引用>, CHAT: <JSON引用>, WORK: <JSON引用>},
    workChanges: <JSON引用，仅WORK需要>, buildReceipt: <JSON引用，仅WORK需要>
  }]
}
```

共享绑定字段 `providerId/modelId/authorizationId/projectId/conversationId` 在 correlation、observations、workChanges、buildReceipt 内须完全一致。

- `providerUsage.operations[]` 按产品 operationId 对应所有真实 HTTP 请求，逐请求有 `requestId/recordedAt/response:<原生 body+脱敏 headers 引用>/provenance`；provenance 只能是 `PROVIDER_CONSOLE_EXPORT/PROVIDER_SUPPORT_EXPORT/NATIVE_RESPONSE_EXPORT`。requests 数量须精确等于 product receipt.requests，requestId 和 body response ID 唯一且在操作时间内；必须同时匹配产品观测到的 response kind/ID、准确模型和 native usage。OpenAI/Anthropic header request ID 可额外匹配已记录 request kind/ID；Google 导出须有 responseId。nativeResponseIds 的个数不等于请求次数，一个请求可有 request 和 response 两个 ID。known usage 每操作逐项相等。仅哈希一致不能认证导出来源、人工签名或操作人身份。
  action feature 为 `stream/stop/edit/regenerate/native-protocol/restart/tool-request/approve/reject/cancel/conflict/invalid-tool-failed/build/handoff`，`evidence[]` 每项是原始附件 hash 引用。Live 操作 ID 必须是本授权内 receipt；CHAT 四项各有独立 operationId、mode 与 messageId。Work `tool-request/approve/reject/cancel/conflict` 需独立实际 run，事件终态与 ledger outcome 对齐。`restart` 保存同一准确 EXE、userData、不同真实 PID、相同对象 ID，以及 before/after 各自 SQLite snapshot/hash。Handoff target 固定为 `CHAT_AND_PROJECTS`，目标是授权 project/conversation，SQLite 正文的 source run/project ID 与获批成功 run 对应。`invalid-tool-failed` 仅是 `OFFLINE_FIXTURE` 并明确 `claimsLive:false`，不能增加 Live feature。
- `settings-key` 额外记录 `entryMethod:"SETTINGS_UI",recording:"DISABLED_DURING_KEY_ENTRY",storage:"electron_safe_storage"`，附件为保存字段已清空后的脱敏文字。`native-authorization` 记录 `confirmation:"REAL_NATIVE_DIALOG",authorizationId`；`native-protocol` 记录 `protocol:"Responses"|"Messages"|"generateContent"`。
- `restart` 记录不同的 `beforePid/afterPid`、`before/after:{projectId,conversationId}`；WORK 还包含相同的非空 `runIds[]`，均须存在于快照。`handoff` 记录 `target:"CHAT_AND_PROJECTS"` 及完成 run 的 operationId。`invalid-tool-failed` 记录 `sourceSha,claimsLive:false,report:<JSON引用>`；report 含 `sourceSha,exitCode:0,events:["tool.failed"],terminalStatus:"failed",rawLog:<引用>`，原始日志须保留实际命令与输出。
- WORK observations 还记录 `toolRounds`、`runCommandUsed:false,executionMode:"controlled"`；工具同时查询 SQLite 的 `tool.started`，不能隐藏实际 `run_command`。若另批自主命令，则为 `runCommandUsed:true,executionMode:"trusted_project",trustedProjectAuthorization:{<共享绑定字段>,method:"REAL_NATIVE_DIALOG",evidence:<引用>},runCommandApprovals:[{runId,toolCallId,projectId,command,decision:"approved",evidence:<引用>}]`。批准条数/范围必须逐一对应实际命令参数及 SQLite `approve_once`，不以一次签字授权全部命令。
- `workChanges` 含共享绑定、`projectRoot/baseCommit/diff:<引用>/files:[{path,before:<引用>,after:<引用>}]`；file path 为项目内规范相对路径，真实文件和原始 diff 必须仍可读取。
- `buildReceipt` 含共享绑定、`command/cwd/startedAt/endedAt/exitCode/stdout:<引用>/stderr:<引用>`，以及 `authorization:{method:"REAL_NATIVE_DIALOG",button:"Run with my account permissions",projectId,cwd,command,scope:"PROJECTS_EXACT_COMMAND",evidence:<引用>}`。WORK 的 build action 还须有 `buildReceiptSha256`，与该文件引用一致。

在获得真实证据后，仅核验既有材料的调用示例（占位值须从可信渠道取得，本次不执行）为：

```powershell
node scripts/desktop-live-evidence.mjs --evidence <receipt.json> --expect-source-sha <FULL_SOURCE_SHA> --expect-manifest-sha256 <PINNED_MANIFEST_SHA256> --exe <ACTUAL_EXE> --provider openai --stage NATIVE
```

CLI exit0 表示所选单元人工证据一致；缺 Provider/阶段或未提供证据返回 BLOCKED/exit2；显式提供材料但非法/损坏/不一致返回错误/exit1。不加 selector 时要求三家三阶段齐全。所有输出保留全矩阵及自动执行 NOT_RUN，不覆盖 R3A/安装结论。

末尾 Playwright 场景从各家 `EPOCANVAS_LIVE_{OPENAI|ANTHROPIC|GEMINI}_EVIDENCE`（可 fallback `EPOCANVAS_LIVE_EVIDENCE`）读取 receipt，同时要求独立设置 `EPOCANVAS_LIVE_EXPECT_SOURCE_SHA` 和 `EPOCANVAS_LIVE_EXPECT_MANIFEST_SHA256`；`EPOCANVAS_ACCEPTANCE_EXE` 必须与证据内实际运行 EXE 一致。此路径不将真实 key 传给 E2E，证据阶段也不应启动任何模型请求。不要直接重用包含 key 输入的用户数据跑原先三个隔离核心测试。

本驱动的限定验证命令是 `node --test scripts/desktop-live-evidence.test.mjs`。测试材料均为临时 synthetic fixtures，覆盖缺项、篡改、三家协议计数、跨 Provider、unknown usage、成本硬上限虚称、真实只读 SQLite/Git、错误构建记录及 CLI 状态；测试通过不等于任何 Provider 的真实验收通过。真实授权当前仍缺失，所有 Live 单元保持 BLOCKED。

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
