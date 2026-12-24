import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useI18n } from "../../../shared/i18n/context";
import { Banner, Button, Card, ConfirmDialog, EmptyState, Field, INPUT_CLASS, Modal, PageHeader, SectionHeader, Spinner, Switch } from "../components/ui";

const path = "/admin/opencode/keys";
const zenPath = "/admin/opencode/zen-free";
const button = "rounded-lg border border-gray-200 dark:border-border-dark px-3 py-1.5 text-sm hover:bg-slate-100 dark:hover:bg-bg-dark disabled:opacity-50";
const field = "w-full rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-bg-dark px-3 py-2";

type Tokens = { total: number | null; unknown: number };
interface Credential {
  id: string;
  name: string;
  models: string[];
  enabled: boolean;
  quotaGroup: string | null;
  invalid: boolean;
  deniedModels: string[];
  busy: boolean;
  cooldownUntil: number | null;
  upstreamAttempts: { started: number; succeeded: number; failed: number; cancelled: number; inputTokens: Tokens; outputTokens: Tokens; cachedTokens: Tokens };
}
interface Snapshot {
  enabled: boolean;
  clientRequests: { started: number; succeeded: number; failed: number; cancelled: number };
  credentials: Credential[];
}
interface ZenKey {
  id: string;
  score: number;
  attempts: number;
  successes: number;
  inFlight: boolean;
  cooldownSeconds: number;
  blockedModels: string[];
}
interface ZenSnapshot {
  poolAllKeys: boolean;
  channel: { open: boolean; retryAfterSeconds: number; consecutiveHits: number };
  keys: ZenKey[];
}
interface ZenStatus {
  enabled: boolean;
  pool_all_keys: boolean;
  snapshot: ZenSnapshot | null;
}
interface TokenSummary { total: number | null; reported: number; unknown: number }
interface OpenCodeUsage {
  clientRequests: { total: number; succeeded: number; failed: number; cancelled: number; successRate: number | null };
  upstreamAttempts: { total: number; succeeded: number; failed: number; cancelled: number };
  tokens: { inputTokens: TokenSummary; outputTokens: TokenSummary; cachedTokens: TokenSummary; reasoningTokens: TokenSummary };
  officialQuota: null;
  byProvider: Record<string, { clientRequests: number; succeeded: number; failed: number; cancelled: number; upstreamAttempts: number }>;
  byModel: Record<string, { clientRequests: number; succeeded: number; tokens: { inputTokens: TokenSummary; outputTokens: TokenSummary } }>;
  bySurface: Record<string, { clientRequests: number; succeeded: number; failed: number; cancelled: number }>;
}
interface ProviderStatus {
  surfaces?: string[];
  capability_matrix?: Array<{ surface: string; opencode: boolean; evidence?: string | null }>;
}

export function OpenCodeKeysPage({ masterApiKey }: { masterApiKey?: string }) {
  const { lang, t } = useI18n();
  const zh = lang === "zh";
  const label = (english: string, chinese: string) => zh ? chinese : english;
  const unknown = label("Unknown", "未知");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [zen, setZen] = useState<ZenStatus | null>(null);
  const [usage, setUsage] = useState<OpenCodeUsage | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [zenSaving, setZenSaving] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [zenError, setZenError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<Credential | "new" | null>(null);
  const [confirm, setConfirm] = useState<{ action: "verify" | "remove"; entry: Credential } | null>(null);

  const request = useCallback(async (url: string, method: string, body?: object, signal?: AbortSignal) => {
    const headers = new Headers();
    if (masterApiKey && !["Loading...", "any-string"].includes(masterApiKey)) headers.set("Authorization", `Bearer ${masterApiKey}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const res = await fetch(url, {
      method, headers, signal, credentials: "same-origin", redirect: "error", cache: "no-store",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Never display arbitrary response text in a credential form.
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }, [masterApiKey]);
  const call = useCallback((suffix: string, method: string, body?: object, signal?: AbortSignal) =>
    request(path + suffix, method, body, signal), [request]);
  const load = useCallback(async (signal?: AbortSignal) => {
    const data = await (await call("", "GET", undefined, signal)).json() as Snapshot;
    if (!signal?.aborted) setSnapshot(data);
  }, [call]);
  const loadZen = useCallback(async (signal?: AbortSignal) => {
    const data = await (await request(zenPath, "GET", undefined, signal)).json() as ZenStatus;
    if (!signal?.aborted) setZen(data && typeof data === "object" ? data : null);
  }, [request]);
  const loadUsage = useCallback(async (signal?: AbortSignal) => {
    const data = await (await request("/admin/opencode/usage", "GET", undefined, signal)).json() as Partial<OpenCodeUsage>;
    if (!signal?.aborted && data && typeof data === "object" && data.clientRequests && data.tokens) {
      setUsage(data as OpenCodeUsage);
    }
  }, [request]);
  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    const data = await (await request("/admin/opencode/status", "GET", undefined, signal)).json() as ProviderStatus;
    if (!signal?.aborted && data && typeof data === "object" && Array.isArray(data.capability_matrix)) {
      setProviderStatus(data);
    }
  }, [request]);
  async function updateZenSettings(patch: { enabled?: boolean; pool_all_keys?: boolean }) {
    if (zenSaving) return;
    setZenSaving(true);
    setError("");
    setNotice("");
    setZenError("");
    try {
      const res = await request(zenPath, "POST", patch);
      const data = await res.json() as Partial<ZenStatus> & { ok?: boolean };
      if (typeof data.enabled === "boolean") {
        setZen({
          enabled: data.enabled,
          pool_all_keys: typeof data.pool_all_keys === "boolean" ? data.pool_all_keys : Boolean(zen?.pool_all_keys),
          snapshot: data.snapshot ?? null,
        });
      } else {
        await loadZen();
      }
      setNotice(label("Zen free settings saved and applied.", "Zen 免费档设置已保存并生效。"));
    } catch {
      setZenError(label("Could not save Zen free settings. Try again.", "保存 Zen 免费档设置失败，请重试。"));
    } finally {
      setZenSaving(false);
    }
  }

  useEffect(() => {
    if (masterApiKey === "Loading...") return;
    const controller = new AbortController();
    setError("");
    setZenError("");
    void load(controller.signal).catch(() => { if (!controller.signal.aborted) setError("load"); });
    void loadZen(controller.signal).catch(() => { if (!controller.signal.aborted) setZenError("load"); });
    void loadUsage(controller.signal).catch(() => {});
    void loadStatus(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [load, loadZen, loadUsage, loadStatus, masterApiKey]);

  async function run(action: () => Promise<unknown>, onDone?: () => void, message?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      onDone?.();
      if (message) setNotice(message);
      await Promise.all([load(), loadZen().catch(() => {}), loadUsage().catch(() => {}), loadStatus().catch(() => {})]);
      setZenError("");
    } catch (e) {
      setError(e instanceof Error && /^HTTP \d{3}$/.test(e.message) ? e.message : "load");
      // A failed verification can still update the credential health counters.
      await Promise.all([load().catch(() => {}), loadZen().catch(() => {})]);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function save(event: JSX.TargetedEvent<HTMLFormElement, Event>) {
    event.preventDefault();
    if (!editing || pending.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = form.elements.namedItem("apiKey") as HTMLInputElement;
    const apiKey = password.value.trim();
    password.value = "";
    const quotaGroup = String(data.get("quotaGroup") ?? "").trim();
    const body = {
      name: String(data.get("name")).trim(),
      models: [...new Set(String(data.get("models")).split(/[\s,]+/).filter(Boolean))],
      ...(apiKey ? { apiKey } : {}),
      // Do not implicitly reconfirm ownership of a replacement Key.
      ...(editing === "new" || !apiKey ? { quotaGroup: quotaGroup || null } : {}),
    };
    const creating = editing === "new";
    void run(() => call(creating ? "" : `/${encodeURIComponent(editing.id)}`, creating ? "POST" : "PATCH", body), () => setEditing(null));
  }

  const tokenText = (value: Tokens) => value.total === null ? unknown :
    `${value.total.toLocaleString()}${value.unknown ? ` (${value.unknown} ${label("unknown", "次未知")})` : ""}`;
  const requests = snapshot?.clientRequests;

  const activeCredentials = snapshot?.credentials ?? [];
  const verifyModels = confirm?.action === "verify"
    ? confirm.entry.models.filter((model) => !confirm.entry.deniedModels.includes(model))
    : [];

  return (
    <div class="flex flex-col gap-6 text-slate-800 dark:text-text-main">
      <PageHeader
        title="OpenCode"
        description={label(
          "Manage OpenCode credentials, local usage and capability coverage in one place.",
          "在一个页面管理 OpenCode 凭据、本地用量与能力覆盖。",
        )}
        actions={
          <>
            <Button variant="secondary" disabled={busy || masterApiKey === "Loading..."} onClick={() => void run(async () => {})}>
              {label("Refresh", "刷新")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !snapshot}
              onClick={() => { setConfirm(null); setEditing("new"); }}
            >
              <svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                <path stroke-linecap="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              {label("Add Go Key", "新增 Go Key")}
            </Button>
          </>
        }
      />

      {error && (
        <Banner tone="danger" role="alert">
          {label("OpenCode operation failed. Check the administrator session or try again.", "OpenCode 操作失败，请检查管理员会话或重试。")}
          {error !== "load" && <span class="ml-1 font-mono">{error}</span>}
        </Banner>
      )}
      {notice && <Banner tone="success" role="status">{notice}</Banner>}

      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{label("Client requests", "客户端请求")}</div>
          <div class="mt-1 text-2xl font-semibold text-slate-900 dark:text-text-main">{requests?.started ?? usage?.clientRequests.total ?? 0}</div>
          {requests && (
            <div class="mt-1 text-[11px] text-slate-500 dark:text-text-dim">
              {label("Succeeded", "成功")}: {requests.succeeded} · {label("Failed", "失败")}: {requests.failed} · {label("Cancelled", "取消")}: {requests.cancelled}
            </div>
          )}
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{label("Success rate", "成功率")}</div>
          <div class="mt-1 text-2xl font-semibold text-emerald-600 dark:text-emerald-400">
            {usage?.clientRequests.successRate == null ? unknown : `${Math.round(usage.clientRequests.successRate * 100)}%`}
          </div>
          <div class="mt-1 text-[11px] text-slate-500 dark:text-text-dim">{label("Persisted locally across restarts", "本地持久化保存，重启后保留")}</div>
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{label("Upstream attempts", "上游尝试")}</div>
          <div class="mt-1 text-2xl font-semibold text-slate-900 dark:text-text-main">{usage?.upstreamAttempts.total ?? 0}</div>
          <div class="mt-1 text-[11px] text-slate-500 dark:text-text-dim">{label("Retries stay inside one client request", "重试计入同一次客户端请求")}</div>
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{label("Official quota", "官方配额")}</div>
          <div class="mt-1 text-lg font-semibold text-slate-900 dark:text-text-main">{snapshot ? label("Official quota: unknown", "官方配额未知") : "…"}</div>
          <div class="mt-1 text-[11px] text-slate-500 dark:text-text-dim">{label("No verified upstream quota contract", "上游没有可验证的配额字段")}</div>
        </Card>
      </div>

      <section class="flex flex-col gap-3">
        <SectionHeader
          title={label("Credentials", "凭据")}
          description={label(
            "Bound models and per-key health. Keys are stored locally and never shown again after saving.",
            "绑定模型并查看每个 Key 的健康状态。Key 仅保存在本机，保存后不再回显。",
          )}
        />
        {!snapshot && (
          <Card class="flex items-center justify-center p-8"><Spinner label={label("Loading…", "加载中…")} /></Card>
        )}
        {snapshot && activeCredentials.length === 0 && (
          <Card>
            <EmptyState
              title={label("No OpenCode credentials added.", "尚未添加 OpenCode 凭据。")}
              description={label("Add a key before sending opencode:* requests.", "添加 Key 后才能发送 opencode:* 请求。")}
              action={<Button variant="primary" onClick={() => { setConfirm(null); setEditing("new"); }}>{label("Add Go Key", "新增 Go Key")}</Button>}
            />
          </Card>
        )}
        {activeCredentials.map((key) => {
          const attempts = key.upstreamAttempts;
          const cooling = (key.cooldownUntil ?? 0) > Date.now();
          const state = !key.enabled
            ? label("Disabled", "已禁用")
            : key.invalid
              ? label("Invalid", "已失效")
              : cooling
                ? label("Cooling down", "冷却中")
                : key.busy
                  ? label("Busy", "使用中")
                  : label("Enabled", "已启用");
          const stateTone = !key.enabled || key.invalid || cooling
            ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-300"
            : key.busy
              ? "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800/50 dark:bg-sky-950/30 dark:text-sky-300"
              : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-300";
          return (
            <Card key={key.id} class="p-4">
              <div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div class="min-w-0 flex-1 space-y-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="break-all text-sm font-semibold text-slate-900 dark:text-text-main">{key.name}</h3>
                    <span class={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stateTone}`}>{state}</span>
                    <code class="text-[11px] text-slate-400 dark:text-text-dim">{key.id.slice(0, 8)}</code>
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    {key.models.map((model) => (
                      <span key={model} class="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-border-dark dark:text-text-dim">opencode:{model}</span>
                    ))}
                  </div>
                  {!!key.deniedModels.length && (
                    <p class="text-xs text-amber-700 dark:text-amber-300">{label("Models denied", "无模型权限")}: {key.deniedModels.join(", ")}</p>
                  )}
                  <div class="grid gap-x-6 gap-y-1 text-xs text-slate-500 dark:text-text-dim sm:grid-cols-2">
                    <span>{label("Quota group", "额度组")}: {key.quotaGroup ?? unknown}</span>
                    <span>{label("Upstream attempts", "上游尝试")}: {attempts.started} · {label("Succeeded", "成功")}: {attempts.succeeded} · {label("Failed", "失败")}: {attempts.failed} · {label("Cancelled", "取消")}: {attempts.cancelled}</span>
                    <span>{label("Input tokens", "输入 token")}: {tokenText(attempts.inputTokens)}</span>
                    <span>{label("Output tokens", "输出 token")}: {tokenText(attempts.outputTokens)} · {label("Cached input", "缓存输入")}: {tokenText(attempts.cachedTokens)}</span>
                  </div>
                </div>
                <div class="flex flex-wrap gap-2 lg:max-w-[17rem] lg:justify-end">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || !key.enabled || cooling || key.invalid || key.busy || key.models.every((model) => key.deniedModels.includes(model))}
                    onClick={() => { setEditing(null); setConfirm({ action: "verify", entry: key }); }}
                  >
                    {label("Verify", "验证")}
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => { setConfirm(null); setEditing(key); }}>
                    {label("Edit / replace", "编辑 / 替换")}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void run(() => call(`/${encodeURIComponent(key.id)}`, "PATCH", { enabled: !key.enabled }))}
                  >
                    {key.enabled ? label("Disable", "禁用") : label("Enable", "启用")}
                  </Button>
                  <Button variant="danger" size="sm" disabled={busy} onClick={() => { setEditing(null); setConfirm({ action: "remove", entry: key }); }}>
                    {label("Remove", "移除")}
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </section>

      <Card class="p-4">
        <SectionHeader
          title={label("Local usage (persisted)", "本地用量（持久化）")}
          description={label("Client requests are counted once; retries and key switches stay under upstream attempts.", "客户端请求只计一次；重试与换 Key 计入上游尝试。")}
        />
        {!usage ? (
          <p class="mt-3 text-xs text-slate-500 dark:text-text-dim">{label("Usage history is loading or unavailable.", "用量历史正在加载或暂不可用。")}</p>
        ) : (
          <div class="mt-4 space-y-3">
            <p class="text-sm text-slate-700 dark:text-text-main">
              {label("Client requests", "客户端请求")}: {usage.clientRequests.total} · {label("Succeeded", "成功")}: {usage.clientRequests.succeeded} · {label("Failed", "失败")}: {usage.clientRequests.failed} · {label("Cancelled", "取消")}: {usage.clientRequests.cancelled}
            </p>
            <p class="text-xs text-slate-500 dark:text-text-dim">
              {label("Upstream attempts", "上游尝试")}: {usage.upstreamAttempts.total} ({label("ok", "成功")} {usage.upstreamAttempts.succeeded} / {label("failed", "失败")} {usage.upstreamAttempts.failed} / {label("cancelled", "取消")} {usage.upstreamAttempts.cancelled}) · {label("Official quota: unknown", "官方配额未知")}
            </p>
            <div class="grid gap-2 text-xs text-slate-600 dark:text-text-dim sm:grid-cols-2 lg:grid-cols-4">
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">{label("Input tokens", "输入 token")}: <span class="font-semibold text-slate-800 dark:text-text-main">{tokenText(usage.tokens.inputTokens)}</span></div>
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">{label("Output tokens", "输出 token")}: <span class="font-semibold text-slate-800 dark:text-text-main">{tokenText(usage.tokens.outputTokens)}</span></div>
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">{label("Cached input", "缓存输入")}: <span class="font-semibold text-slate-800 dark:text-text-main">{tokenText(usage.tokens.cachedTokens)}</span></div>
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">{label("Reasoning", "推理")}: <span class="font-semibold text-slate-800 dark:text-text-main">{tokenText(usage.tokens.reasoningTokens)}</span></div>
            </div>
            <div class="grid gap-2 text-xs text-slate-500 dark:text-text-dim sm:grid-cols-2">
              <p>
                {label("By model", "按模型")}: {Object.entries(usage.byModel).length === 0 ? label("No persisted requests yet.", "尚无持久化请求。") : Object.entries(usage.byModel).slice(0, 8).map(([model, item]) => `${model} (${item.clientRequests})`).join(" · ")}
              </p>
              <p>
                {label("By provider", "按提供商")}: {Object.entries(usage.byProvider).length === 0 ? "-" : Object.entries(usage.byProvider).map(([id, item]) => `${id} (${item.clientRequests})`).join(" · ")}
              </p>
            </div>
          </div>
        )}
      </Card>

      {providerStatus?.capability_matrix && (
        <Card class="p-4">
          <SectionHeader
            title={label("Capability matrix", "能力矩阵")}
            description={label("Surfaces declared by the provider descriptor and backed by mock contracts.", "由 provider 描述符声明，并有 mock 合同测试覆盖的能力面。")}
          />
          <div class="mt-3 flex flex-wrap gap-1.5">
            {providerStatus.capability_matrix.map((surface) => (
              <span
                key={surface.surface}
                title={surface.evidence ?? undefined}
                class={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium ${
                  surface.opencode
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-300"
                    : "border-gray-200 bg-slate-50 text-slate-400 dark:border-border-dark dark:bg-bg-dark dark:text-text-dim"
                }`}
              >
                <span class={`size-1.5 rounded-full ${surface.opencode ? "bg-emerald-500" : "bg-slate-300 dark:bg-border-dark"}`} aria-hidden="true" />
                {surface.surface}: {surface.opencode ? label("supported", "支持") : label("unsupported", "不支持")}
              </span>
            ))}
          </div>
        </Card>
      )}

      <Card class="p-4">
        <SectionHeader
          title={label("Zen free pool", "Zen 免费档聚合池")}
          description={label(
            "Free-tier models can rotate across enabled OpenCode credentials. Changes save and apply immediately.",
            "免费档模型可在已启用的 OpenCode 凭据之间轮换。修改会立即保存并生效。",
          )}
          actions={
            <span class={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${
              zen?.enabled && zen?.pool_all_keys
                ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-300"
                : zen?.enabled
                  ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-300"
                  : "border-gray-200 bg-slate-50 text-slate-500 dark:border-border-dark dark:bg-bg-dark dark:text-text-dim"
            }`}>
              <span class={`size-1.5 rounded-full ${zen?.enabled && zen?.pool_all_keys ? "bg-emerald-500" : zen?.enabled ? "bg-amber-500" : "bg-slate-400"}`} aria-hidden="true" />
              {zen?.enabled && zen?.pool_all_keys
                ? label("Pool active", "聚合池运行中")
                : zen?.enabled
                  ? label("Free tier on · pooling off", "免费档已启用 · 未全部入池")
                  : label("Disabled", "未启用")}
            </span>
          }
        />

        <div class="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200 dark:divide-border-dark dark:border-border-dark">
          <div class="flex items-center justify-between gap-4 p-3.5">
            <div class="min-w-0">
              <div class="text-sm font-medium text-slate-800 dark:text-text-main">{label("Enable Zen free tier", "启用 Zen 免费档")}</div>
              <p class="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-text-dim">
                {label("Route free-tier models through the OpenCode Zen free channel.", "允许免费档模型走 OpenCode Zen 免费通道。")}
              </p>
            </div>
            <Switch
              checked={Boolean(zen?.enabled)}
              onChange={(next) => void updateZenSettings({ enabled: next })}
              disabled={zenSaving || !zen}
              label={label("Enable Zen free tier", "启用 Zen 免费档")}
            />
          </div>
          <div class="flex items-center justify-between gap-4 p-3.5">
            <div class="min-w-0">
              <div class="text-sm font-medium text-slate-800 dark:text-text-main">{label("Pool all keys", "全部 Key 入池")}</div>
              <p class="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-text-dim">
                {label(
                  "Let every enabled OpenCode credential serve free-tier models with shared rotation and channel protection.",
                  "让所有已启用的 OpenCode 凭据都可服务免费档模型，并共享轮换与通道保护。",
                )}
              </p>
            </div>
            <Switch
              checked={Boolean(zen?.pool_all_keys)}
              onChange={(next) => void updateZenSettings({ pool_all_keys: next })}
              disabled={zenSaving || !zen}
              label={label("Pool all keys", "全部 Key 入池")}
            />
          </div>
        </div>
        {zenSaving && <p class="mt-2 text-xs text-slate-500 dark:text-text-dim">{label("Saving…", "正在保存…")}</p>}
        {zenError && <div class="mt-3"><Banner tone="danger" role="alert">{zenError}</Banner></div>}
        {zen?.enabled && !zen?.pool_all_keys && (
          <p class="mt-3 text-xs leading-relaxed text-slate-500 dark:text-text-dim">
            {label("Turn on Pool all keys above to start aggregated free-tier rotation.", "开启上方「全部 Key 入池」后即可开始聚合免费档轮换。")}
          </p>
        )}
        {!zen && <p class="mt-3 text-xs text-slate-500 dark:text-text-dim">{label("Loading Zen free settings…", "正在加载 Zen 免费档设置…")}</p>}

        {zen?.enabled && zen?.pool_all_keys && !zen.snapshot && (
          <p class="mt-3 text-sm text-slate-500 dark:text-text-dim">{label("Pool snapshot is unavailable.", "聚合池状态暂不可用。")}</p>
        )}
        {zen?.enabled && zen.snapshot && (
          <div class="mt-4 space-y-3">
            <div class="grid gap-2 text-xs text-slate-600 dark:text-text-dim sm:grid-cols-3">
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                {label("Pool all keys", "全部 Key 入池")}: <span class="font-semibold text-slate-800 dark:text-text-main">{zen.pool_all_keys ? label("On", "开启") : label("Off", "关闭")}</span>
              </div>
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                {label("Channel breaker", "通道熔断")}: <span class="font-semibold text-slate-800 dark:text-text-main">{zen.snapshot.channel.open ? `${label("Open", "开启")} (${zen.snapshot.channel.retryAfterSeconds}s)` : label("Closed", "关闭")}</span>
              </div>
              <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                {label("Consecutive hits", "连续触发")}: <span class="font-semibold text-slate-800 dark:text-text-main">{zen.snapshot.channel.consecutiveHits}</span>
              </div>
            </div>
            {zen.snapshot.keys.length === 0 && <p class="text-xs text-slate-500 dark:text-text-dim">{label("No credentials in the pool yet.", "聚合池中还没有凭据。")}</p>}
            {zen.snapshot.keys.map((key) => (
              <p key={key.id} class="break-words text-xs text-slate-500 dark:text-text-dim">
                <code class="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-border-dark">{key.id.slice(0, 8)}</code> · {label("Score", "分值")}: {key.score} · {label("Attempts", "尝试")}: {key.attempts} · {label("Successes", "成功")}: {key.successes} · {label("In flight", "进行中")}: {key.inFlight ? label("Yes", "是") : label("No", "否")} · {label("Cooldown", "冷却")}: {key.cooldownSeconds}s · {label("Blocked models", "禁用模型")}: {key.blockedModels.length > 0 ? key.blockedModels.join(", ") : "-"}
              </p>
            ))}
            <div class="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy || zenSaving}
                onClick={() => void run(() => request(`${zenPath}/reset`, "POST", { scope: "breaker" }), undefined, label("Zen-free breaker reset.", "已重置 Zen 免费档熔断。"))}
              >
                {label("Reset breaker", "重置熔断")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy || zenSaving}
                onClick={() => void run(() => request(`${zenPath}/reset`, "POST", { scope: "all" }), undefined, label("Zen-free pool reset.", "已重置 Zen 免费档池。"))}
              >
                {label("Reset all", "全部重置")}
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Modal
        open={Boolean(editing)}
        onClose={() => { if (!busy) setEditing(null); }}
        title={editing === "new" ? label("Add Go Key", "新增 Go Key") : label("Edit OpenCode Key", "编辑 OpenCode Key")}
        description={editing === "new"
          ? label("Stored locally only. The key stays hidden after saving.", "仅保存在本机，保存后不会再次显示明文 Key。")
          : label("Replacing the key clears its quota group; return to edit to confirm the new group.", "替换 Key 会清除原额度组，请再次编辑确认新的额度组。")}
      >
        {editing && (
          <form key={editing === "new" ? "new" : editing.id} class="space-y-4" onSubmit={save}>
            <Field label={label("Name", "名称")}>
              <input name="name" class={INPUT_CLASS} required maxLength={100} defaultValue={editing === "new" ? "" : editing.name} autoFocus />
            </Field>
            <Field label={label("Models (comma-separated IDs)", "模型（以逗号分隔的 ID）")} hint={label("Example: glm-5.3, kimi-k2.5", "例如：glm-5.3, kimi-k2.5")}>
              <input name="models" class={INPUT_CLASS} required defaultValue={editing === "new" ? "" : editing.models.join(", ")} />
            </Field>
            <div class="grid gap-4 sm:grid-cols-2">
              <Field
                label={editing === "new" ? label("Go API Key", "API Key") : label("Replacement key (optional)", "新 API Key（可选）")}
                hint={editing === "new" ? undefined : label("Leave empty to keep the existing key.", "留空表示保留当前 Key。")}
              >
                <input name="apiKey" type="password" autoComplete="new-password" spellcheck={false} class={INPUT_CLASS} required={editing === "new"} maxLength={4096} />
              </Field>
              <Field label={label("Confirmed quota group (optional)", "已确认的额度组（可选）")} hint={label("Only when ownership of a quota group is confirmed.", "仅在已确认额度组归属时填写。")}>
                <input name="quotaGroup" class={INPUT_CLASS} maxLength={80} pattern="[A-Za-z0-9._\-]+" defaultValue={editing === "new" ? "" : editing.quotaGroup ?? ""} />
              </Field>
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <Button disabled={busy} onClick={() => setEditing(null)}>{t("cancel")}</Button>
              <Button type="submit" variant="primary" disabled={busy}>{label("Save", "保存")}</Button>
            </div>
          </form>
        )}
      </Modal>

      {confirm?.action === "verify" && (
        <Modal
          open
          onClose={() => { if (!busy) setConfirm(null); }}
          title={label("Verify credential", "验证凭据")}
          description={label("Sends one short generation request and may consume quota.", "会发送一次短生成请求，可能消耗额度。")}
          size="sm"
        >
          <form
            key={`verify-${confirm.entry.id}`}
            class="space-y-4"
            onSubmit={(event: JSX.TargetedEvent<HTMLFormElement, Event>) => {
              event.preventDefault();
              const suffix = `/${encodeURIComponent(confirm.entry.id)}`;
              const model = new FormData(event.currentTarget).get("model");
              void run(
                () => call(`${suffix}/verify`, "POST", { model }),
                () => setConfirm(null),
                label("Verification completed.", "验证已完成。"),
              );
            }}
          >
            <Field label={label("Verification model", "验证模型")}>
              <select name="model" class={INPUT_CLASS} disabled={busy} required>
                {verifyModels.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </Field>
            <div class="flex justify-end gap-2">
              <Button disabled={busy} onClick={() => setConfirm(null)}>{t("cancel")}</Button>
              <Button type="submit" variant="primary" disabled={busy}>{label("Confirm", "确认")}</Button>
            </div>
          </form>
        </Modal>
      )}

      <ConfirmDialog
        open={confirm?.action === "remove"}
        title={label("Remove this OpenCode key?", "移除这个 OpenCode Key？")}
        description={label("This removes the key locally. It does not revoke it at the provider.", "仅从本机移除该 Key，不会在供应商端撤销。")}
        confirmLabel={label("Confirm", "确认")}
        cancelLabel={t("cancel")}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (!confirm || confirm.action !== "remove") return;
          const suffix = `/${encodeURIComponent(confirm.entry.id)}`;
          void run(() => call(suffix, "DELETE"), () => setConfirm(null), label("Key removed locally.", "本地 Key 已移除。"));
        }}
      />
    </div>
  );
}
