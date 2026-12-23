# OpenCode 功能对等补齐计划

状态：已完成（P0–P5 已落地；P5.1 描述符收口、surface 矩阵、Windows `ocx-router.exe` 与 Windows CI 构建校验已补齐；全量 unit/integration/contract 与 web 测试通过）  
基线：`dev` @ `4fa7041`（`opencode` 核心路由、W8 provider 统一、zen-free 面板与 Rust 错误契约已落地）  
适用目标：让 OpenCode（`opencode-go` / `opencode-zen` / `opencode-zen-free`）在**已有可靠 mock 合同证据**的范围内，与 Codex / Custom 享有同等的入口覆盖、管理体验、可观测性与 Rust 路由语义；不具备上游合同证据的能力继续显式拒绝，不做伪装。

## 0. 原则与边界

1. **能力诚实**：任何新 surface 只有在 mock 合同测试覆盖请求路径、协议转换、错误语义、流式/取消边界后，才加入 `ProviderDescriptor.capabilities.surfaces` 或在 `/models` / 文档中宣称。
2. **不跨供应商静默回退**：OpenCode 显式路由失败不得落入 Codex / Custom；未支持入口继续返回明确的 `provider_unsupported_surface`（或统一后的 provider 错误码）。
3. **响应只提交一次**：SSE/WS 已向客户端提交后不得换 Key、换上游或重放；新入口沿用 `handleOpenCodeDirect` / `openCodePool` 的租约与未提交前重试约束。
4. **本地用量与官方额度分离**：官方余额/配额没有验证字段前仍显示「未知」；本地统计不得含明文 Key、不得把重试计成多次客户端成功。
5. **不破坏既有兼容面**：`ocgo_*` 错误码、`ocgo:` legacy 前缀、既有 Codex/Custom 路由优先级与 Dashboard API 向后兼容；不引入 `upstream.api_key` 固定覆盖或跨供应商自动回退。
6. **Rust 与 TS 同一合同**：每个新 surface 必须明确 Rust 路由的支持状态；不支持时在 `dispatch.ts` 显式回落 TS adapter 并标记，不得默认把所有请求硬编码成 responses。
7. **不调用真实账号/真实供应商**：全部验收使用本地 HTTP/SSE/WS mock；真实供应商行为另需独立授权与取证。

## 1. 当前能力差距清单

| 能力面 | 当前 OpenCode | Codex / Custom 现状 | 计划结论 |
|---|---|---|---|
| `/v1/responses` 生成 | 支持（流式/非流式、工具、字段转发） | 支持 | 已对齐 |
| `/v1/chat/completions` | 支持（bridge） | 支持 | 已对齐 |
| `/v1/messages` | 支持（bridge） | 支持 | 已对齐 |
| `/v1/responses/review` | 显式拒绝 | 复用生成处理器 | 评估后支持或永久保留显式拒绝（见 P2） |
| `/v1/responses/compact` | 显式拒绝 | Codex 原生 compact / API-key 辅助 JSON | 按上游合同决定是否支持（P2） |
| `/v1/alpha/search` | 显式拒绝 | Codex 辅助搜索 | 评估为 Codex 专属；无 OpenCode 合同时保持拒绝（P2） |
| `/v1/messages/count_tokens` | 显式拒绝 | 本地估算 | 支持本地估算，零上游请求（P1） |
| `/v1beta/models/*:generateContent` / `:streamGenerateContent` | 显式拒绝 | 支持 | 支持（P2） |
| `/v1beta/models/*:countTokens` | 显式拒绝 | 本地估算 | 支持本地估算（P1） |
| `/v1/images/generations` / `edits` | 显式拒绝 | API-key/Custom 支持辅助透传 | 有目录/协议合同时支持（P3） |
| `/v1/embeddings` | 显式拒绝 | API-key/Custom 支持 | 有目录/协议合同时支持（P3） |
| Responses WebSocket | 显式拒绝 | 支持（回派 POST） | 支持（P1） |
| 统一 Usage Stats | 仅进程内本地计数、重启清零 | 账号池历史快照/趋势 | 持久化本地用量 + provider 维度统计（P4） |
| Dashboard 管理 | 凭据/zen-free/回退图 | 账号/配额/用量/API Key 完整页 | 增加本地用量趋势、能力矩阵、provider 过滤（P4） |
| Provider 抽象 | OpenCode + codex-fallback 走 provider | Custom/API Key 仍是旧 `api-key`/`adapter`/`codex` | 收口路由 kind 与能力检查（P5） |
| Rust 路由 | 3 固定协议；`dispatch.ts` 硬编码 responses | 不适用 | 按目录协议分派、支持 Gemini/新 wire、重试预算对齐（P5） |

## 2. 阶段与任务分解

### P0 · 基线、单一能力事实源与 Rust 协议缺口（前置）

目标：先把「哪些 surface 已实现」变成唯一机器可读事实，并修掉 Rust 路径的协议选择缺口，避免后续每个入口重复写特判。

- **P0.1 能力矩阵单一来源**
  - 在 `src/opencode/providers.ts` 维护 `ProviderSurface`（含新 surface：`messages.count_tokens`、`google.count_tokens`、`google.generate` 或拆分明确语义）与每个 provider 的 `surfaces`。
  - `GET /admin/opencode/status` 的 `providers[]` 输出 `surfaces` / `capabilities`（不含密钥）；`/v1/opencode/catalog` 标注模型级可用面。
  - 新增合同测试：路由 handler 的能力拒绝表必须与 descriptor 声明一致；任何 surface 若被声明为支持，必须存在至少一个 mock 合同测试文件引用它。
- **P0.2 修复 Rust 协议选择**
  - `src/opencode/dispatch.ts` 的 Rust 分支目前固定 `protocol: "responses"`；改为按 `resolveEntryForTier` + `resolveWireProtocol` 选 wire，并为 chat/messages 提供 `translateCodexToOpenAIRequest` / `translateCodexToAnthropicRequest` transform；对 Rust 尚不支持的新 wire（如 google / images / embeddings）显式回落 TS adapter 或标记 `rust_unsupported_wire`，不得把错误协议发给上游。
  - Rust 路由与 Node 的重试预算合同化：增加 `OCX_MAX_ATTEMPTS` / `OCX_RETRY_BUDGET_MS` 或 Node 下发头，MVP 默认由 Node 统一控制换 Key/重试，Rust 同请求重试次数明确可测；补双跳 429/5xx/取消合同测试。
- **P0.3 `handleOpenCodeDirect` 通用化**
  - 抽出 `handleOpenCodeWithFormat`（接受任意 `FormatAdapter`、body builder、route surface），让 Gemini / Images / Embeddings / count_tokens 复用同一租约、换 Key、错误归一化、请求日志与 metrics，避免复制 `opencode-bridge.ts`。
  - 明确 bridge 缺失、credential 不可用、surface 不支持三类错误码与 HTTP 状态。

验收：
- `npx tsc --noEmit` 通过；`npx vitest run tests/unit/opencode tests/unit/routes` 通过。
- 新增 `tests/unit/opencode/provider-surfaces.test.ts`（或并入 `providers.test.ts`）锁定声明与路由表一致。
- Rust 协议选择单测 + 回环合同测试通过（无 Rust 工具链时保持显式 skipped，不假通过）。

### P1 · 零上游与传输兼容面：count_tokens、Responses WebSocket

- **P1.1 本地 count_tokens**
  - `/v1/messages/count_tokens` 与 Gemini `:countTokens` 对 OpenCode 模型复用现有本地估算逻辑（`estimateCountTokens` / `estimateGeminiTokens`），不读凭据、不发上游、不计上游尝试；仅校验 App 鉴权与 client key 模型 ACL。
  - 在 `surfaces` 中声明对应 surface；保留 `provider_unsupported_surface` 作为其他未声明 provider 的行为。
  - 更新 `tests/unit/routes/opencode-responses.test.ts`、新增 `/v1/messages/count_tokens` 与 Gemini countTokens 的 OpenCode 成功用例（断言 `store.readCredentials` 未调用、mock 零请求）。
- **P1.2 Responses WebSocket**
  - WebSocket 传输层本身不解析上游协议：升级鉴权后把 `response.create` 回派到 `POST /v1/responses`，让 OpenCode 走 `handleWithFallback`。
  - 将 `websocket` 加入 OpenCode 声明 surface；补充鉴权/客户端 Key ACL/取消/错误帧合同测试：
    - 成功 SSE 帧回传；
    - 未认证/无效 Key 拒绝升级；
    - OpenCode 上游 401 时错误帧格式与普通 HTTP 错误语义一致；
    - 客户端断开触发上游取消、租约释放；
    - 本次不支持 `previous_response_id` 等续接时返回 `ocgo_unsupported_request` 而不是静默丢帧。
  - 增加 `tests/integration` 级 ws + OpenCode bridge mock 测试（不调用真实上游）。

验收：两个入口 mock 测试通过，旧 `provider_unsupported_surface` 断言只保留给仍不支持 provider/surface 的路径；`OCX_LOCAL.md` 能力列表同步。

### P2 · 协议入口补齐：Gemini、review、compact、alpha/search

- **P2.1 Gemini generateContent / streamGenerateContent**
  - `src/routes/gemini.ts` 按 `routeMatch.kind === "provider"` 分派：OpenCode provider 调用通用 direct handler + Gemini `FormatAdapter`；非 OpenCode provider 保持现有路径。
  - 复用 `translateGeminiToCodexRequest` 与 `streamCodexToGemini` / `collectCodexToGeminiResponse`；支持流式与非流式、工具调用、系统指令、reasoning effort 映射（按目录能力降级）、取消、未提交前 401/403/429 换 Key。
  - 协议选择由 OpenCode adapter 的 `resolveWireProtocol` 决定，不强行指定上游 google wire；若目录模型只声明 google wire，则走 GeminiUpstream 并验证路径 `{base}/google/v1beta/models/{id}:streamGenerateContent`（mock fixture 固定）。
  - 加入 ingress/egress 日志与 metrics、client key usage、默认工具与模型 ACL 测试。
- **P2.2 `/v1/responses/review`**
  - 先做合同：确认 OpenCode 生成是否接受 review 对应的 `client_metadata`/工具/指令形态；若只是同一 Responses 生成的附加标记，则允许 `responses.review` surface 并复用 `handleWithFallback`，同时剥离/脱敏内部 review 元数据；若需要 Codex 专属语义（账号/内部工具），保持显式 `provider_unsupported_surface` 并在文档说明原因。
  - 测试：成功时上游请求只包含白名单字段；不支持时零凭据读取。
- **P2.3 `/v1/responses/compact`**
  - 严禁落入普通生成。先验证 OpenCode 上游是否存在可用的 compact 端点或协议等价能力（用本地 mock fixture 固化请求路径、body 与响应形状）。
  - 若合同成立：在 `OpenCodeAdapter` 实现 `forwardCodexJsonRequest("responses/compact")` 或专用 handler，沿用同一 OpenCode 凭据池/会话缓存身份/错误归一化；增加流式无关的 compact JSON mock 测试与取消测试。
  - 若合同不成立：保留 `provider_unsupported_surface`，并在 `docs/OPENCODEX_ROUTER_DESIGN.md` 明确「已识别但上游无合同」；不得用普通生成伪装 compact。
- **P2.4 `/v1/alpha/search`**
  - 评估结论写入设计文档：若 OpenCode 目录无搜索协议，永久标记为 Codex/Codex-fallback 特有能力，返回 `provider_unsupported_surface`，补一条「不得落入 Codex」回归即可，不投入伪实现。

验收：
- Gemini 流式/非流式 mock 合同测试通过；chat/messages/responses 既有回归不退化。
- review/compact 各有一条「成功（若启用）」或「明确拒绝且零凭据/零上游」测试；`provider_unsupported_surface` 语义稳定。
- `tests/contract/opencode-protocol-parity.test.ts` 如新增 Rust wire（P5）同步扩展 fixture。

### P3 · 多模态与检索：Images、Embeddings（目录/协议驱动）

- **P3.1 目录能力建模**
  - `OpenCodeModelEntry` 已有 `outputModalities` / `protocols`；为 images / embeddings 建立明确的模型选择条件（如模型支持 `images` wire 或输出模态含 image；embedding 模型不进入 `/v1/models` 的 chat 列表，但可被 `/v1/embeddings` 查到）。
  - 新增 `OpenCodeAdapter.forwardCodexJsonRequest` 或专用上游方法前，先用 mock 固定 OpenCode 上游路径、鉴权头、body 转换与错误 envelope；路径必须来自配置/目录的 wire 定义，不猜第三方 URL。
- **P3.2 Images**
  - `src/routes/images.ts` 对 OpenCode provider 分支调用通用 direct handler；支持 `images/generations` 与 `images/edits` JSON 透传；multipart edits 在入口复用现有转换后进入同一分支。
  - 仅对目录/配置明确支持 images 的模型放行；模型无能力返回 `provider_unsupported_surface` 或明确的 model capability 错误；不得回退 Codex 账号 image_generation。
  - 测试：mock 上游路径/鉴权/body/返回、客户端 Key ACL、无凭据 503、取消、错误归一化、日志与 clientKeyUsage；若上游只支持某 wire，明确记录映射。
- **P3.3 Embeddings**
  - `src/routes/embeddings.ts` 在 `resolveMatch` 得到 OpenCode provider 后，改用 OpenCode 池选 Key（不读 ApiKeyPool），按目录/协议拼装 embeddings 请求，返回上游响应形状，支持 `encoding_format`/`dimensions` 透传（按合同）。
  - 错误统一走 `normalizeOpenCodeError`；成功/失败记录日志与本地用量（token 未知时为未知，不伪造 0）。
  - 测试：mock 上游 embeddings 响应、错误 401 换 Key（未提交前）、429 返回 Retry-After、无上游回退；不可用模型返回明确错误。

验收：
- 两组 mock 合同测试通过，且不触碰真实供应商。
- OpenCode 目录没有 images/embeddings 能力时，相关路由仍返回明确 unsupported，不回退 Codex/Custom。
- `docs/OPENCODEX_ROUTER_DESIGN.md` 能力矩阵与 `/models` 目录字段更新；无证据的能力不宣称。

### P4 · 可观测性、本地用量与 Dashboard 对等

- **P4.1 持久化本地用量账本**
  - 新增 provider-agnostic 本地 usage 记录（建议 `src/opencode/usage-store.ts` 或扩展现有 `src/auth/opencode-usage.ts`）：
    - 记录 `requestId`、时间、providerId、model、surface、wire、clientRequest 结果、upstreamAttempt（credentialId 脱敏/index）、status、latency、tokens（input/output/cached/reasoning，缺字段为 unknown）、错误码；
    - 落盘到 `data/opencode-usage.jsonl` 或复用现有 SQLite/日志持久化策略，限制单条大小与文件轮转，原子写、重启恢复；
    - 明确「客户端请求」与「上游尝试」计数口径，重试不增加客户端成功数。
  - 所有入口（responses/chat/messages/Gemini/Images/Embeddings/WebSocket 回派）接入同一记录函数；成功、失败、取消、换 Key 的尝试都归属一次客户端请求。
  - 保留现有 `OpenCodePool.snapshot()` 实时健康字段；账本与其职责分开。
- **P4.2 API 兼容扩展**
  - `GET /admin/usage-stats/summary` 保持现有顶层字段不变（Codex 账号统计兼容），新增 `by_provider`（或 `providers.opencode`）本地用量块；`GET /admin/usage-stats/history` 保持原 `data_points` 语义，新增 provider 维度的可选查询参数/响应块，不破坏旧消费者。
  - 新增 `GET /admin/opencode/usage` 或让 OpenCode 页读取统一 summary；所有返回脱敏，不含 Key。
  - 官方配额字段仍为 `null`/unknown，不编造。
- **P4.3 Dashboard**
  - OpenCode 页面：凭据列表（现有）、zen-free 状态（现有）、本地用量卡片（请求/成功率/tokens/cache/按模型与 provider 分布，重启后保留历史）、能力矩阵（当前 surface 与测试证据）。
  - Usage Stats 页面：增加 provider 维度筛选/分段（Codex 与 OpenCode 分开显示，口径标注清晰），不改变原有 Codex 图表默认行为。
  - Logs 页面：确认 OpenCode 所有新入口的 provider/requestId/usage/trace 字段可筛选；错误码不泄露上游原始正文与 Key。

验收：
- mock 用量测试覆盖：重启恢复、客户端请求 vs 上游尝试、失败/取消不重复计数、token unknown、无明文 Key。
- API 兼容测试：旧 summary/history 响应字段断言不变；Dashboard 组件测试覆盖 OpenCode 用量与能力展示；`web` 测试、`tsc`、`vite build` 通过。

### P5 · Provider 抽象收口与 Rust 全链路对齐

- **P5.1 路由 kind 收口**
  - 在保持外部模型命名与优先级不变的前提下，将 `UpstreamRouter.resolveMatch()` 的 `api-key` / `adapter` / `codex` 旧 kind 逐步映射到 descriptor 驱动路径（先内部适配器，不破坏公开 API 与旧测试）。
  - 所有路由 handler 只通过统一 `providerSupportsSurface` / `isUnsupportedProviderSurface` 判能力；删除剩余按具体 provider 名称的散落特判。
  - 定义 `surface` 的实现矩阵测试：每个声明 surface 至少一条成功 mock 合同、每个未声明 surface 至少一条拒绝测试。
- **P5.2 Rust 路由扩展与降级策略**
  - Rust 支持 responses/chat/messages 的协议选择与 transform；对 google / images / embeddings 等新 wire，先明确「Node TS 执行」或扩展 `ocx-router`（需对应 Rust 合同测试），禁止把不支持协议静默按 responses 发送。
  - `ocx-router` 重试/取消/错误分类与 Node 预算对齐；在 `/admin/opencode/status` 暴露 Rust 支持 wire 列表与降级原因。
  - CI 构建并运行 Rust 合同（当前本地已构建；确保 Windows `ocx-router.exe` 随包重新构建并验证 `packages/electron/native/ocx-router` 产物）。
- **P5.3 文档与发布**
  - 更新 `docs/OPENCODEX_ROUTER_DESIGN.md`、`docs/OPENCODE_CONTRACT.md`、`OCX_LOCAL.md`、`README.md`、`CHANGELOG.md`：能力矩阵、支持入口、Rust 支持范围、回滚方式（`opencode.enabled` 已废弃的事实）。
  - CI 增加：`npm run typecheck`、`vitest run tests/unit tests/integration tests/contract`、`web` 测试/构建、Rust 合同（构建失败则显式标红而非静默 skip）。
  - 保留逐 surface 的发布顺序与回滚：新 surface 先以能力声明 + mock 合同合并，再加 UI 宣称；出现回归时从 `surfaces` 移除即对该入口显式拒绝，不影响已有三协议。

验收：
- 全量 `tests/unit tests/integration tests/contract` 通过（仅允许记录并确认与环境相关的既有失败，不新增失败）。
- `web` 全量测试 + `tsc --noEmit` + `vite build` 通过；Rust 集成/合同测试在构建环境中真实执行并记录结果。
- 能力矩阵文档、`/admin/opencode/status`、`/v1/models`、路由行为四者一致。

## 3. 推荐执行顺序与里程碑

| 里程碑 | 内容 | 依赖 | 退出条件 |
|---|---|---|---|
| M1 | P0 能力矩阵 + 通用 handler + Rust 协议选择修复 | — | 能力声明一致测试通过；Rust 不再硬编码 responses |
| M2 | P1 count_tokens + WebSocket | M1 | 两入口 mock 合同通过；现有拒绝测试按能力声明更新 |
| M3 | P2 Gemini + review/compact/search 合同裁决 | M1 | Gemini 合同通过；compact/review 有明确支持或拒绝证据 |
| M4 | P3 Images + Embeddings 合同落地 | M1、P0 目录建模 | 能力 gate 生效；无能力模型明确拒绝 |
| M5 | P4 用量账本 + Dashboard/Usage 页面 | 各入口已稳定 | 重启恢复与统计口径测试通过；Web 构建通过 |
| M6 | P5 provider 收口 + Rust 扩展 + 文档/CI | M2–M5 | 全量回归、Rust 合同、文档矩阵一致 |

## 4. 风险与未决项

1. **上游协议未取证**：OpenCode 的 compact / review / images / embeddings / google wire 真实路径和参数只能先用 mock 固定合同；没有 mock 证据时不得上线宣称。需要独立授权的真实供应商验证时再补齐取证。
2. **协议/模型双维度能力**：images / embeddings 可能受模型级 `outputModalities` / `protocols` 限制，不能仅按 provider 级 `capabilities.images` 放行；P0 需定义模型级 gate。
3. **WebSocket 与 opencode 会话续接**：OpenCode 支持非 `previous_response_id` 生成；WS 多轮如依赖服务端续接仍应明确返回 `ocgo_unsupported_request`，不得伪造本地上下文。
4. **统计双口径**：客户端请求与上游尝试必须分开，重试/换 Key/fallback 不能重复计成功；持久化实现需限制敏感字段与文件大小。
5. **Rust 双跳重试放大**：Node 换 Key 重试与 Rust 同请求重试若同时开启可能放大次数；P0/P5 用总预算与测试锁死。
6. **兼容面**：`/admin/usage-stats/*` 旧响应、`ocgo_*` 错误码、legacy `ocgo:` 前缀与 Custom 优先级不得被新增 provider 字段或路由收口破坏。
7. **Windows 打包**：Rust 源码变更后需更新/重新构建随包 `ocx-router.exe`，避免桌面包仍携带旧二进制。
