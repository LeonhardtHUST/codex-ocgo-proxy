import { useState } from "preact/hooks";
import type { FunctionalComponent, JSX } from "preact";
import { useClientKeys } from "../../../shared/hooks/use-client-keys";
import { Banner, Button, Card, ConfirmDialog, EmptyState, Field, INPUT_CLASS, Modal, PageHeader, Spinner } from "../components/ui";
import { useT } from "../../../shared/i18n/context";
import { clipboardCopy } from "../../../shared/utils/clipboard";
import type {
  ClientKeyPublicSummary,
  CreateClientKeyInput,
  UpdateClientKeyInput,
} from "../../../shared/types";

interface ClientKeysPageProps {
  masterApiKey?: string;
}

export const ClientKeysPage: FunctionalComponent<ClientKeysPageProps> = ({
  masterApiKey,
}) => {
  const t = useT();
  const {
    keys,
    totalCostUsd,
    totalRequests,
    isLoading,
    error,
    createKey,
    updateKey,
    toggleStatus,
    resetUsage,
    deleteKey,
  } = useClientKeys(masterApiKey);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingKey, setEditingKey] = useState<ClientKeyPublicSummary | null>(null);
  const [createdSecretKey, setCreatedSecretKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{ kind: "reset" | "delete"; key: ClientKeyPublicSummary } | null>(null);

  // Form State
  const [formName, setFormName] = useState("");
  const [formCustomKey, setFormCustomKey] = useState("");
  const [formExpiresAt, setFormExpiresAt] = useState("");
  const [formMaxBudgetUsd, setFormMaxBudgetUsd] = useState("");
  const [formMaxTokens, setFormMaxTokens] = useState("");
  const [formMaxConcurrency, setFormMaxConcurrency] = useState("");
  const [formAllowedModels, setFormAllowedModels] = useState("");
  const [formDefaultTools, setFormDefaultTools] = useState("");
  const [formStatus, setFormStatus] = useState<"active" | "disabled">("active");
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleOpenCreate = () => {
    setFormName("");
    setFormCustomKey("");
    setFormExpiresAt("");
    setFormMaxBudgetUsd("");
    setFormMaxTokens("");
    setFormMaxConcurrency("");
    setFormAllowedModels("");
    setFormDefaultTools("");
    setFormStatus("active");
    setFormError(null);
    setCreatedSecretKey(null);
    setCopiedKey(false);
    setShowCreateModal(true);
  };

  const handleOpenEdit = (key: ClientKeyPublicSummary) => {
    setEditingKey(key);
    setFormName(key.name);
    setFormExpiresAt(key.expires_at ? key.expires_at.slice(0, 16) : "");
    setFormMaxBudgetUsd(key.max_budget_usd != null ? String(key.max_budget_usd) : "");
    setFormMaxTokens(key.max_tokens != null ? String(key.max_tokens) : "");
    setFormMaxConcurrency(key.max_concurrency != null ? String(key.max_concurrency) : "");
    setFormAllowedModels(key.allowed_models ? key.allowed_models.join(", ") : "");
    setFormDefaultTools(
      key.default_tools === null
        ? ""
        : key.default_tools.length === 0
          ? "none"
          : key.default_tools.join(", ")
    );
    setFormStatus(key.status);
    setFormError(null);
  };

  const handleCreateSubmit = async (e: JSX.TargetedEvent<HTMLFormElement, Event>) => {
    e.preventDefault();
    setFormError(null);
    setIsSubmitting(true);

    const input: CreateClientKeyInput = {
      name: formName.trim(),
    };

    if (formCustomKey.trim()) {
      input.key = formCustomKey.trim();
    }
    if (formExpiresAt.trim()) {
      input.expires_at = new Date(formExpiresAt).toISOString();
    }
    if (formMaxBudgetUsd.trim()) {
      const val = parseFloat(formMaxBudgetUsd.trim());
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max budget");
        setIsSubmitting(false);
        return;
      }
      input.max_budget_usd = val;
    }
    if (formMaxTokens.trim()) {
      const val = parseInt(formMaxTokens.trim(), 10);
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max tokens");
        setIsSubmitting(false);
        return;
      }
      input.max_tokens = val;
    }
    if (formMaxConcurrency.trim()) {
      const val = parseInt(formMaxConcurrency.trim(), 10);
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max concurrency");
        setIsSubmitting(false);
        return;
      }
      input.max_concurrency = val;
    }
    if (formAllowedModels.trim()) {
      input.allowed_models = formAllowedModels
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    }
    if (formDefaultTools.trim()) {
      const val = formDefaultTools.trim().toLowerCase();
      if (val === "none" || val === "off" || val === "[]") {
        input.default_tools = [];
      } else {
        input.default_tools = formDefaultTools
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean);
      }
    }

    try {
      const res = await createKey(input);
      setCreatedSecretKey(res.key);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEditSubmit = async (e: JSX.TargetedEvent<HTMLFormElement, Event>) => {
    e.preventDefault();
    if (!editingKey) return;

    setFormError(null);
    setIsSubmitting(true);

    const input: UpdateClientKeyInput = {
      name: formName.trim(),
      status: formStatus,
    };

    if (formExpiresAt.trim()) {
      input.expires_at = new Date(formExpiresAt).toISOString();
    } else {
      input.expires_at = null;
    }

    if (formMaxBudgetUsd.trim()) {
      const val = parseFloat(formMaxBudgetUsd.trim());
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max budget");
        setIsSubmitting(false);
        return;
      }
      input.max_budget_usd = val;
    } else {
      input.max_budget_usd = null;
    }

    if (formMaxTokens.trim()) {
      const val = parseInt(formMaxTokens.trim(), 10);
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max tokens");
        setIsSubmitting(false);
        return;
      }
      input.max_tokens = val;
    } else {
      input.max_tokens = null;
    }

    if (formMaxConcurrency.trim()) {
      const val = parseInt(formMaxConcurrency.trim(), 10);
      if (isNaN(val) || val <= 0) {
        setFormError("Invalid max concurrency");
        setIsSubmitting(false);
        return;
      }
      input.max_concurrency = val;
    } else {
      input.max_concurrency = null;
    }

    if (formAllowedModels.trim()) {
      input.allowed_models = formAllowedModels
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    } else {
      input.allowed_models = null;
    }

    if (formDefaultTools.trim()) {
      const val = formDefaultTools.trim().toLowerCase();
      if (val === "none" || val === "off" || val === "[]") {
        input.default_tools = [];
      } else {
        input.default_tools = formDefaultTools
          .split(",")
          .map((m) => m.trim())
          .filter(Boolean);
      }
    } else {
      input.default_tools = null;
    }

    try {
      await updateKey(editingKey.id, input);
      setEditingKey(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopySecret = async () => {
    if (createdSecretKey) {
      await clipboardCopy(createdSecretKey);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    }
  };

  const formatDate = (value: string | null) => value ? new Date(value).toLocaleString() : "—";

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        title={t("clientKeys")}
        description={t("clientKeysDesc")}
        actions={
          <Button variant="primary" onClick={handleOpenCreate}>
            <svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
              <path stroke-linecap="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            {t("addClientKey")}
          </Button>
        }
      />

      <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{t("totalAll")}</div>
          <div class="mt-1 text-2xl font-semibold text-slate-900 dark:text-text-main">{keys.length}</div>
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{t("active")}</div>
          <div class="mt-1 text-2xl font-semibold text-emerald-600 dark:text-emerald-400">{keys.filter((k) => k.status === "active").length}</div>
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{t("clientKeyUsedCost")}</div>
          <div class="mt-1 text-2xl font-semibold text-amber-600 dark:text-amber-400">${totalCostUsd.toFixed(4)}</div>
        </Card>
        <Card class="p-4">
          <div class="text-xs font-medium text-slate-500 dark:text-text-dim">{t("clientKeyRequests")}</div>
          <div class="mt-1 text-2xl font-semibold text-sky-600 dark:text-sky-400">{totalRequests.toLocaleString()}</div>
        </Card>
      </div>

      {error && <Banner tone="danger" role="alert">{error}</Banner>}

      <section class="flex flex-col gap-3">
        {isLoading && keys.length === 0 ? (
          <Card class="flex items-center justify-center p-10"><Spinner label={t("loading")} /></Card>
        ) : keys.length === 0 ? (
          <Card>
            <EmptyState
              icon={
                <svg class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 5.25a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.5 19.5v-1.125a3.375 3.375 0 0 1 3.375-3.375h8.25a3.375 3.375 0 0 1 3.375 3.375V19.5" />
                </svg>
              }
              title={t("noClientKeys")}
              description={t("clientKeyEmptyDesc")}
              action={<Button variant="primary" onClick={handleOpenCreate}>{t("addClientKey")}</Button>}
            />
          </Card>
        ) : (
          keys.map((k) => {
            const isExpired = Boolean(k.expires_at && new Date(k.expires_at).getTime() < Date.now());
            const isBudgetExhausted = k.max_budget_usd != null && k.used_cost_usd >= k.max_budget_usd;
            const isTokensExhausted = k.max_tokens != null && k.used_tokens >= k.max_tokens;
            const active = k.status === "active";
            return (
              <Card key={k.id} as="article" class="p-4">
                <div class="flex flex-col gap-4">
                  <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <h2 class="break-all text-sm font-semibold text-slate-900 dark:text-text-main">{k.name}</h2>
                        <button
                          type="button"
                          aria-pressed={active}
                          title={t("clientKeyStatusToggleHint")}
                          onClick={() => toggleStatus(k.id)}
                          class={`inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
                            active
                              ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-300"
                              : "border-gray-200 bg-slate-100 text-slate-600 hover:bg-slate-200 dark:border-border-dark dark:bg-border-dark/50 dark:text-text-dim"
                          }`}
                        >
                          <span class={`size-1.5 rounded-full ${active ? "bg-emerald-500" : "bg-slate-400"}`} aria-hidden="true" />
                          {active ? t("clientKeyStatusActive") : t("clientKeyStatusDisabled")}
                        </button>
                      </div>
                      <div class="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-text-dim">
                        <code class="allow-select rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] dark:bg-border-dark">{k.key_masked}</code>
                        {k.allowed_models && k.allowed_models.length > 0 && (
                          <span class="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] dark:bg-border-dark">{k.allowed_models.join(", ")}</span>
                        )}
                        {k.default_tools != null && (
                          <span class="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] dark:bg-border-dark">
                            {k.default_tools.length > 0 ? t("toolsEnabled").replace("{list}", k.default_tools.join(", ")) : t("toolsDisabled")}
                          </span>
                        )}
                        {isExpired && <span class="font-semibold text-red-600 dark:text-red-400">{t("expired")}</span>}
                      </div>
                    </div>
                    <div class="flex flex-wrap gap-2 sm:justify-end">
                      <Button size="sm" onClick={() => handleOpenEdit(k)}>{t("editAction")}</Button>
                      <Button size="sm" onClick={() => setConfirmAction({ kind: "reset", key: k })}>{t("clientKeyResetUsage")}</Button>
                      <Button variant="danger" size="sm" onClick={() => setConfirmAction({ kind: "delete", key: k })}>{t("deleteAction")}</Button>
                    </div>
                  </div>

                  <div class="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                    <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                      <div class="text-[11px] text-slate-500 dark:text-text-dim">{t("clientKeyBudget")}</div>
                      <div class="mt-1 font-semibold text-slate-800 dark:text-text-main">
                        ${k.used_cost_usd.toFixed(4)} <span class="font-normal text-slate-400 dark:text-text-dim">/ {k.max_budget_usd != null ? `$${k.max_budget_usd}` : t("unlimited")}</span>
                      </div>
                      {isBudgetExhausted && <div class="mt-1 text-[10px] font-semibold text-red-600 dark:text-red-400">{t("quotaExhausted")}</div>}
                    </div>
                    <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                      <div class="text-[11px] text-slate-500 dark:text-text-dim">{t("clientKeyTokens")}</div>
                      <div class="mt-1 font-semibold text-slate-800 dark:text-text-main">
                        {k.used_tokens.toLocaleString()} <span class="font-normal text-slate-400 dark:text-text-dim">/ {k.max_tokens != null ? k.max_tokens.toLocaleString() : t("unlimited")}</span>
                      </div>
                      {isTokensExhausted && <div class="mt-1 text-[10px] font-semibold text-red-600 dark:text-red-400">{t("quotaExhausted")}</div>}
                    </div>
                    <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                      <div class="text-[11px] text-slate-500 dark:text-text-dim">{t("clientKeyConcurrency")}</div>
                      <div class="mt-1 font-semibold text-slate-800 dark:text-text-main">{k.max_concurrency != null ? k.max_concurrency : t("unlimited")}</div>
                    </div>
                    <div class="rounded-xl bg-slate-50 p-3 dark:bg-bg-dark">
                      <div class="text-[11px] text-slate-500 dark:text-text-dim">{t("clientKeyExpiresAt")}</div>
                      <div class={`mt-1 font-semibold ${isExpired ? "text-red-600 dark:text-red-400" : "text-slate-800 dark:text-text-main"}`}>
                        {k.expires_at ? formatDate(k.expires_at) : t("clientKeyNeverExpires")}
                      </div>
                    </div>
                  </div>
                </div>
              </Card>
            );
          })
        )}
      </section>

      <Modal
        open={showCreateModal}
        onClose={() => { if (!isSubmitting) setShowCreateModal(false); }}
        title={createdSecretKey ? t("clientKeySecret") : t("addClientKey")}
        description={createdSecretKey ? t("clientKeyCreatedSuccess") : t("clientKeyEmptyDesc")}
        size="lg"
      >
        {createdSecretKey ? (
          <div class="space-y-4">
            <Banner tone="warning">{t("clientKeyCreatedSuccess")}</Banner>
            <Field label={t("clientKeySecret")}>
              <div class="flex gap-2">
                <input type="text" readOnly value={createdSecretKey} class={`${INPUT_CLASS} flex-1 font-mono text-xs`} />
                <Button variant="primary" onClick={handleCopySecret} class="shrink-0">
                  {copiedKey ? t("copied") : t("copy")}
                </Button>
              </div>
            </Field>
            <div class="flex justify-end pt-2">
              <Button variant="primary" onClick={() => setShowCreateModal(false)}>{t("close")}</Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreateSubmit} class="space-y-5">
            {formError && <Banner tone="danger" role="alert">{formError}</Banner>}
            <div class="space-y-3">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormBasics")}</div>
              <Field label={`${t("clientKeyName")} *`}>
                <input type="text" required placeholder="e.g. Frontend Dev Team / Alice" value={formName} onInput={(e) => setFormName((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} autoFocus />
              </Field>
              <Field label={t("clientKeySecret")} hint={t("clientKeyAllowedModelsHint")}>
                <input type="text" placeholder="sk-proxy-custom-secret..." value={formCustomKey} onInput={(e) => setFormCustomKey((e.currentTarget as HTMLInputElement).value)} class={`${INPUT_CLASS} font-mono text-xs`} />
              </Field>
            </div>

            <div class="space-y-3 border-t border-gray-100 pt-4 dark:border-border-dark">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormLimits")}</div>
              <div class="grid gap-3 sm:grid-cols-2">
                <Field label={`${t("clientKeyBudget")} ($)`}>
                  <input type="number" step="0.01" placeholder="e.g. 5.00" value={formMaxBudgetUsd} onInput={(e) => setFormMaxBudgetUsd((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyTokens")}>
                  <input type="number" placeholder="e.g. 100000" value={formMaxTokens} onInput={(e) => setFormMaxTokens((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyConcurrency")}>
                  <input type="number" placeholder="e.g. 2" value={formMaxConcurrency} onInput={(e) => setFormMaxConcurrency((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyExpiresAt")}>
                  <input type="datetime-local" value={formExpiresAt} onInput={(e) => setFormExpiresAt((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
              </div>
            </div>

            <div class="space-y-3 border-t border-gray-100 pt-4 dark:border-border-dark">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormAccess")}</div>
              <Field label={t("clientKeyAllowedModels")} hint={t("clientKeyAllowedModelsHint")}>
                <input type="text" placeholder="gpt-5.4, gpt-5.3-codex" value={formAllowedModels} onInput={(e) => setFormAllowedModels((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
              </Field>
              <Field label={t("clientKeyDefaultTools")} hint={t("clientKeyDefaultToolsHint")}>
                <input type="text" placeholder="web_search, image_generation" value={formDefaultTools} onInput={(e) => setFormDefaultTools((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
              </Field>
            </div>

            <div class="flex justify-end gap-2 border-t border-gray-100 pt-4 dark:border-border-dark">
              <Button onClick={() => setShowCreateModal(false)} disabled={isSubmitting}>{t("cancel")}</Button>
              <Button type="submit" variant="primary" disabled={isSubmitting}>{isSubmitting ? t("settingSaving") : t("submit")}</Button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(editingKey)}
        onClose={() => { if (!isSubmitting) setEditingKey(null); }}
        title={t("clientKeyEditTitle")}
        description={editingKey?.key_masked}
        size="lg"
      >
        {editingKey && (
          <form onSubmit={handleEditSubmit} class="space-y-5">
            {formError && <Banner tone="danger" role="alert">{formError}</Banner>}
            <div class="space-y-3">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormBasics")}</div>
              <Field label={`${t("clientKeyName")} *`}>
                <input type="text" required value={formName} onInput={(e) => setFormName((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} autoFocus />
              </Field>
              <Field label={t("statusLabel")}>
                <select value={formStatus} onChange={(e) => setFormStatus((e.currentTarget as HTMLSelectElement).value as "active" | "disabled")} class={INPUT_CLASS}>
                  <option value="active">{t("clientKeyStatusActive")}</option>
                  <option value="disabled">{t("clientKeyStatusDisabled")}</option>
                </select>
              </Field>
            </div>
            <div class="space-y-3 border-t border-gray-100 pt-4 dark:border-border-dark">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormLimits")}</div>
              <div class="grid gap-3 sm:grid-cols-2">
                <Field label={`${t("clientKeyBudget")} ($)`}>
                  <input type="number" step="0.01" placeholder={t("unlimited")} value={formMaxBudgetUsd} onInput={(e) => setFormMaxBudgetUsd((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyTokens")}>
                  <input type="number" placeholder={t("unlimited")} value={formMaxTokens} onInput={(e) => setFormMaxTokens((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyConcurrency")}>
                  <input type="number" placeholder={t("unlimited")} value={formMaxConcurrency} onInput={(e) => setFormMaxConcurrency((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
                <Field label={t("clientKeyExpiresAt")}>
                  <input type="datetime-local" value={formExpiresAt} onInput={(e) => setFormExpiresAt((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
                </Field>
              </div>
            </div>
            <div class="space-y-3 border-t border-gray-100 pt-4 dark:border-border-dark">
              <div class="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-text-dim">{t("clientKeyFormAccess")}</div>
              <Field label={t("clientKeyAllowedModels")} hint={t("clientKeyAllowedModelsHint")}>
                <input type="text" placeholder="gpt-5.4, gpt-5.3-codex" value={formAllowedModels} onInput={(e) => setFormAllowedModels((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
              </Field>
              <Field label={t("clientKeyDefaultTools")} hint={t("clientKeyDefaultToolsHint")}>
                <input type="text" placeholder="web_search, image_generation" value={formDefaultTools} onInput={(e) => setFormDefaultTools((e.currentTarget as HTMLInputElement).value)} class={INPUT_CLASS} />
              </Field>
            </div>
            <div class="flex justify-end gap-2 border-t border-gray-100 pt-4 dark:border-border-dark">
              <Button onClick={() => setEditingKey(null)} disabled={isSubmitting}>{t("cancel")}</Button>
              <Button type="submit" variant="primary" disabled={isSubmitting}>{isSubmitting ? t("settingSaving") : t("submit")}</Button>
            </div>
          </form>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={confirmAction?.kind === "delete" ? t("deleteClientKey") : t("clientKeyResetUsage")}
        description={confirmAction?.kind === "delete" ? t("deleteClientKeyConfirm") : t("clientKeyResetUsageConfirm")}
        confirmLabel={confirmAction?.kind === "delete" ? t("deleteAction") : t("clientKeyResetUsage")}
        cancelLabel={t("cancel")}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return;
          if (confirmAction.kind === "delete") void deleteKey(confirmAction.key.id);
          else void resetUsage(confirmAction.key.id);
          setConfirmAction(null);
        }}
      />
    </div>
  );
};
