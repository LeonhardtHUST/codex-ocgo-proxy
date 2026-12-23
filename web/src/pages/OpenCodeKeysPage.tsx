import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useI18n } from "../../../shared/i18n/context";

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

  return <section class="space-y-4 text-slate-800 dark:text-text-main">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold">OpenCode</h1>
        <p class="text-sm text-slate-500 dark:text-text-dim">{label("Manage OpenCode credentials and route requests as opencode:<model>, opencode-go:<model>, opencode-zen:<model>, or opencode-zen-free:<model> (the legacy ocgo: prefix still works).", "管理 OpenCode 凭据并通过 opencode:<模型>、opencode-go:<模型>、opencode-zen:<模型> 或 opencode-zen-free:<模型> 发起请求（旧的 ocgo: 前缀仍可用）。")}</p>
      </div>
      <div class="flex gap-2">
        <button type="button" class={button} disabled={busy || masterApiKey === "Loading..."} onClick={() => void run(async () => {})}>{label("Refresh", "刷新")}</button>
        <button type="button" class={button} disabled={busy || !snapshot} onClick={() => { setConfirm(null); setEditing("new"); }}>{label("Add Go Key", "新增 Go Key")}</button>
      </div>
    </div>
    {error && <p role="alert" class="text-sm text-red-600 dark:text-red-400">{label("OpenCode operation failed. Check the administrator session and key configuration.", "OpenCode 操作失败，请检查管理员会话和凭据配置。")} {error !== "load" && error}</p>}
    {notice && <p role="status" class="text-sm">{notice}</p>}
    {requests && <p class="text-sm text-slate-500 dark:text-text-dim">
      {label("Client requests", "客户端请求")}: {requests.started} · {label("Succeeded", "成功")}: {requests.succeeded} · {label("Failed", "失败")}: {requests.failed} · {label("Cancelled", "取消")}: {requests.cancelled}. {label("Official quota: unknown. Local usage history is persisted locally.", "官方配额未知。本地用量历史会持久化保存。")}
    </p>}
    <section class="space-y-2 rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-card-dark p-4">
      <h2 class="font-medium">{label("Local usage (persisted)", "本地用量（持久化）")}</h2>
      {!usage && <p class="text-xs text-slate-500 dark:text-text-dim">{label("Usage history is loading or unavailable.", "用量历史正在加载或暂不可用。")}</p>}
      {usage && <>
        <p class="text-sm">
          {label("Client requests", "客户端请求")}: {usage.clientRequests.total} · {label("Succeeded", "成功")}: {usage.clientRequests.succeeded} · {label("Failed", "失败")}: {usage.clientRequests.failed} · {label("Cancelled", "取消")}: {usage.clientRequests.cancelled} · {label("Success rate", "成功率")}: {usage.clientRequests.successRate === null ? unknown : `${Math.round(usage.clientRequests.successRate * 100)}%`}
        </p>
        <p class="text-xs text-slate-500 dark:text-text-dim">
          {label("Upstream attempts", "上游尝试")}: {usage.upstreamAttempts.total} ({label("ok", "成功")} {usage.upstreamAttempts.succeeded} / {label("failed", "失败")} {usage.upstreamAttempts.failed} / {label("cancelled", "取消")} {usage.upstreamAttempts.cancelled}) · {label("Official quota", "官方配额")}: {unknown}
        </p>
        <p class="text-xs text-slate-500 dark:text-text-dim">
          {label("Input tokens", "输入 token")}: {tokenText(usage.tokens.inputTokens)} · {label("Output tokens", "输出 token")}: {tokenText(usage.tokens.outputTokens)} · {label("Cached input", "缓存输入")}: {tokenText(usage.tokens.cachedTokens)} · {label("Reasoning", "推理")}: {tokenText(usage.tokens.reasoningTokens)}
        </p>
        <p class="text-xs text-slate-500 dark:text-text-dim">
          {label("By model", "按模型")}: {Object.entries(usage.byModel).length === 0 ? label("No persisted requests yet.", "尚无持久化请求。") : Object.entries(usage.byModel).slice(0, 8).map(([model, item]) => `${model} (${item.clientRequests})`).join(" · ")}
        </p>
        <p class="text-xs text-slate-500 dark:text-text-dim">
          {label("By provider", "按提供商")}: {Object.entries(usage.byProvider).length === 0 ? "-" : Object.entries(usage.byProvider).map(([id, item]) => `${id} (${item.clientRequests})`).join(" · ")}
        </p>
      </>}
    </section>
    {providerStatus?.capability_matrix && <section class="space-y-2 rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-card-dark p-4">
      <h2 class="font-medium">{label("Capability matrix", "能力矩阵")}</h2>
      <div class="flex flex-wrap gap-1">
        {providerStatus.capability_matrix.map((surface) => (
          <span key={surface.surface} title={surface.evidence ?? undefined} class={`text-xs rounded px-2 py-0.5 border ${surface.opencode ? "border-emerald-300 text-emerald-700 dark:text-emerald-400" : "border-gray-200 dark:border-border-dark text-slate-400 dark:text-text-dim"}`}>
            {surface.surface}: {surface.opencode ? label("supported", "支持") : label("unsupported", "不支持")}
          </span>
        ))}
      </div>
    </section>}
    <section class="space-y-2 rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-card-dark p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="font-medium">{label("Zen free pool", "Zen 免费档聚合池")}</h2>
          <p class="text-xs text-slate-500 dark:text-text-dim">
            {label("Free-tier rotation across enabled credentials. The channel breaker is separate from paid key health and can only be cleared explicitly.", "免费模型在已启用凭据间轮换。通道熔断与付费 Key 健康分隔离，只能在此显式清除。")}
          </p>
        </div>
        <span class="text-xs font-medium">{zen?.enabled ? label("Enabled", "已启用") : label("Disabled", "未启用")}</span>
      </div>
      {zenError && <p role="alert" class="text-sm text-red-600 dark:text-red-400">{label("Zen-free status could not be loaded.", "无法加载 Zen 免费档状态。")}</p>}
      {zen?.enabled && !zen.snapshot && <p class="text-sm text-slate-500 dark:text-text-dim">{label("Pool snapshot is unavailable.", "聚合池状态不可用。")}</p>}
      {zen?.enabled && zen.snapshot && <div class="space-y-2">
        <p class="text-sm">
          {label("Pool all keys", "全部 Key 入池")}: {zen.snapshot.poolAllKeys ? label("On", "开启") : label("Off", "关闭")} · {label("Channel breaker", "通道熔断")}: {zen.snapshot.channel.open ? `${label("Open", "开启")} (${zen.snapshot.channel.retryAfterSeconds}s)` : label("Closed", "关闭")} · {label("Consecutive hits", "连续触发")}: {zen.snapshot.channel.consecutiveHits}
        </p>
        {zen.snapshot.keys.length === 0 && <p class="text-xs text-slate-500 dark:text-text-dim">{label("No credentials configured.", "尚未添加凭据。")}</p>}
        {zen.snapshot.keys.map((key) => (
          <p key={key.id} class="text-xs text-slate-500 dark:text-text-dim break-words">
            <code>{key.id.slice(0, 8)}</code> · {label("Score", "分值")}: {key.score} · {label("Attempts", "尝试")}: {key.attempts} · {label("Successes", "成功")}: {key.successes} · {label("In flight", "进行中")}: {key.inFlight ? label("Yes", "是") : label("No", "否")} · {label("Cooldown", "冷却")}: {key.cooldownSeconds}s · {label("Blocked models", "禁用模型")}: {key.blockedModels.length > 0 ? key.blockedModels.join(", ") : "-"}
          </p>
        ))}
        <div class="flex flex-wrap gap-2">
          <button type="button" class={button} disabled={busy} onClick={() => void run(() => request(`${zenPath}/reset`, "POST", { scope: "breaker" }), undefined, label("Zen-free breaker reset.", "已重置 Zen 免费档熔断。"))}>{label("Reset breaker", "重置熔断")}</button>
          <button type="button" class={button} disabled={busy} onClick={() => void run(() => request(`${zenPath}/reset`, "POST", { scope: "all" }), undefined, label("Zen-free pool reset.", "已重置 Zen 免费档池。"))}>{label("Reset all", "全部重置")}</button>
        </div>
      </div>}
      {!zen?.enabled && <p class="text-xs text-slate-500 dark:text-text-dim">{label("Enable upstreams.zen_free.enabled and pool_all_keys in config to use the aggregated free-tier pool.", "在配置中开启 upstreams.zen_free.enabled 与 pool_all_keys 后启用聚合免费档池。")}</p>}
    </section>
    {editing && <form key={editing === "new" ? "new" : editing.id} class="space-y-3 rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-card-dark p-4" onSubmit={save}>
      <h2 class="font-medium">{editing === "new" ? label("Add Go Key", "新增 Go Key") : label("Edit Go Key", "编辑 Go Key")}</h2>
      <fieldset disabled={busy} class="grid gap-3 sm:grid-cols-2">
        <label class="text-sm">{label("Name", "名称")}<input name="name" class={field} required maxLength={100} defaultValue={editing === "new" ? "" : editing.name} /></label>
        <label class="text-sm">{label("Models (comma-separated IDs)", "模型（以逗号分隔的 ID）")}<input name="models" class={field} required defaultValue={editing === "new" ? "" : editing.models.join(", ")} /></label>
        <label class="text-sm">{label(editing === "new" ? "Go API Key" : "Replacement Go API Key (optional)", editing === "new" ? "Go API Key" : "新 Go API Key（可选）")}<input name="apiKey" type="password" autoComplete="new-password" spellcheck={false} class={field} required={editing === "new"} maxLength={4096} /></label>
        <label class="text-sm">{label("Confirmed quota group (optional)", "已确认的额度组（可选）")}<input name="quotaGroup" class={field} maxLength={80} pattern="[A-Za-z0-9._\-]+" defaultValue={editing === "new" ? "" : editing.quotaGroup ?? ""} /></label>
      </fieldset>
      {editing !== "new" && <p class="text-xs text-slate-500 dark:text-text-dim">{label("Replacing the Key clears its quota group. Confirm the new group in a separate edit.", "替换 Key 会清除原额度组，请另行编辑确认新的额度组。")}</p>}
      <div class="flex gap-2"><button type="submit" class={button} disabled={busy}>{label("Save", "保存")}</button><button type="button" class={button} disabled={busy} onClick={() => setEditing(null)}>{t("cancel")}</button></div>
    </form>}
    {confirm && <form key={confirm.entry.id + confirm.action} class="space-y-3 rounded-lg border border-gray-200 dark:border-border-dark p-4" onSubmit={(event: JSX.TargetedEvent<HTMLFormElement, Event>) => {
      event.preventDefault();
      const suffix = `/${encodeURIComponent(confirm.entry.id)}`;
      const model = new FormData(event.currentTarget).get("model");
      const verify = confirm.action === "verify";
      void run(() => verify ? call(`${suffix}/verify`, "POST", { model }) : call(suffix, "DELETE"), () => setConfirm(null), verify ? label("Verification completed.", "验证已完成。") : label("Key removed locally.", "本地 Key 已移除。"));
    }}>
      <p class="text-sm">{confirm.action === "verify" ? label("Verification sends one short generation request and may consume quota.", "验证会发送一次短生成请求，可能消耗额度。") : label("Remove this stored Key? This does not revoke it at the provider.", "移除此本地 Key？供应商端的 Key 不会被撤销。")}</p>
      {confirm.action === "verify" && <label class="block text-sm">{label("Verification model", "验证模型")}<select name="model" class={field} disabled={busy} required>{confirm.entry.models.filter((model) => !confirm.entry.deniedModels.includes(model)).map((model) => <option key={model} value={model}>{model}</option>)}</select></label>}
      <div class="flex gap-2"><button class={button} disabled={busy} type="submit">{label("Confirm", "确认")}</button><button class={button} disabled={busy} type="button" onClick={() => setConfirm(null)}>{t("cancel")}</button></div>
    </form>}
    {snapshot?.credentials.length === 0 && <p class="text-sm">{label("No OpenCode credentials added.", "尚未添加 OpenCode 凭据。")}</p>}
    {snapshot?.credentials.map((key) => {
      const attempts = key.upstreamAttempts;
      const cooling = (key.cooldownUntil ?? 0) > Date.now();
      const status = !key.enabled ? label("Disabled", "已禁用") : key.invalid ? label("Invalid", "已失效") : cooling ? label("Cooling down", "冷却中") : key.busy ? label("Busy", "使用中") : label("Enabled", "已启用");
      return <article key={key.id} class="space-y-2 rounded-lg border border-gray-200 dark:border-border-dark bg-white dark:bg-card-dark p-4">
        <div class="flex flex-wrap items-center justify-between gap-2"><h2 class="font-semibold break-all">{key.name}</h2><span class="text-xs">{status} · <code>{key.id.slice(0, 8)}</code></span></div>
        <p class="text-sm break-words">{key.models.map((model) => `opencode:${model}`).join(", ")}</p>
        {!!key.deniedModels.length && <p class="text-sm break-words">{label("Models denied", "无模型权限")}: {key.deniedModels.join(", ")}</p>}
        <p class="text-xs text-slate-500 dark:text-text-dim">{label("Quota group", "额度组")}: {key.quotaGroup ?? unknown} · {label("Upstream attempts", "上游尝试")}: {attempts.started} · {label("Succeeded", "成功")}: {attempts.succeeded} · {label("Failed", "失败")}: {attempts.failed} · {label("Cancelled", "取消")}: {attempts.cancelled}</p>
        <p class="text-xs text-slate-500 dark:text-text-dim">{label("Input tokens", "输入 token")}: {tokenText(attempts.inputTokens)} · {label("Output tokens", "输出 token")}: {tokenText(attempts.outputTokens)} · {label("Cached input", "缓存输入")}: {tokenText(attempts.cachedTokens)}</p>
        <div class="flex flex-wrap gap-2">
          <button class={button} disabled={busy} type="button" onClick={() => { setConfirm(null); setEditing(key); }}>{label("Edit / replace", "编辑 / 替换")}</button>
          <button class={button} disabled={busy} type="button" onClick={() => void run(() => call(`/${encodeURIComponent(key.id)}`, "PATCH", { enabled: !key.enabled }))}>{key.enabled ? label("Disable", "禁用") : label("Enable", "启用")}</button>
          <button class={button} disabled={busy || !key.enabled || cooling || key.invalid || key.busy || key.models.every((model) => key.deniedModels.includes(model))} type="button" onClick={() => { setEditing(null); setConfirm({ action: "verify", entry: key }); }}>{label("Verify", "验证")}</button>
          <button class={button} disabled={busy} type="button" onClick={() => { setEditing(null); setConfirm({ action: "remove", entry: key }); }}>{label("Remove", "移除")}</button>
        </div>
      </article>;
    })}
  </section>;
}
