/**
 * Shared interaction primitives for the dashboard.
 *
 * These encode the Apple HIG habits the console relies on: one clear primary
 * action per surface, predictable focus/escape behaviour in sheets, explicit
 * destructive confirmation, and consistent spacing/feedback instead of
 * per-page ad-hoc buttons and browser dialogs.
 */
import { useEffect, useRef } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";

export function cx(...values: unknown[]): string {
  return values.filter((value): value is string => typeof value === "string" && value.length > 0).join(" ");
}

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";
type ButtonSize = "sm" | "md";

const BUTTON_BASE =
  "inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-colors duration-150 " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2 " +
  "dark:focus-visible:ring-offset-card-dark disabled:opacity-45 disabled:cursor-not-allowed disabled:pointer-events-none";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-primary-action text-white shadow-sm hover:bg-primary-action-hover active:bg-primary-action-hover",
  secondary:
    "border border-gray-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-border-dark dark:bg-card-dark dark:text-text-main dark:hover:bg-border-dark/60",
  danger:
    "border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-300 dark:hover:bg-red-950/50",
  ghost:
    "text-slate-600 hover:bg-slate-100 dark:text-text-dim dark:hover:bg-border-dark/60 dark:hover:text-text-main",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "min-h-8 px-2.5 py-1.5 text-xs",
  md: "min-h-9 px-3.5 py-2 text-sm",
};

export function Button({
  variant = "secondary",
  size = "md",
  type = "button",
  class: className,
  children,
  ...rest
}: JSX.IntrinsicElements["button"] & { variant?: ButtonVariant; size?: ButtonSize }) {
  return (
    <button
      type={type}
      class={cx(BUTTON_BASE, BUTTON_VARIANTS[variant], BUTTON_SIZES[size], className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export function IconButton({
  label,
  class: className,
  children,
  ...rest
}: JSX.IntrinsicElements["button"] & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      class={cx(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-xl text-slate-500 transition-colors",
        "hover:bg-slate-100 hover:text-slate-800 dark:text-text-dim dark:hover:bg-border-dark dark:hover:text-text-main",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
        "disabled:opacity-45 disabled:cursor-not-allowed",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
}: {
  title: ComponentChildren;
  description?: ComponentChildren;
  eyebrow?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <header class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div class="min-w-0">
        {eyebrow && (
          <div class="mb-1 text-[0.68rem] font-semibold uppercase tracking-[0.14em] text-slate-400 dark:text-text-dim">
            {eyebrow}
          </div>
        )}
        <h1 class="text-xl font-semibold tracking-tight text-slate-900 dark:text-text-main">{title}</h1>
        {description && (
          <p class="mt-1.5 max-w-2xl text-sm leading-relaxed text-slate-500 dark:text-text-dim">
            {description}
          </p>
        )}
      </div>
      {actions && <div class="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Card({
  as: Tag = "section",
  class: className,
  children,
  id,
  "data-testid": testId,
}: {
  as?: "section" | "div" | "article";
  class?: string;
  children: ComponentChildren;
  id?: string;
  "data-testid"?: string;
}) {
  return (
    <Tag
      id={id}
      data-testid={testId}
      class={cx(
        "rounded-2xl border border-gray-200 bg-white shadow-sm transition-colors dark:border-border-dark dark:bg-card-dark",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

export function SectionHeader({
  title,
  description,
  actions,
}: {
  title: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0">
        <h2 class="text-sm font-semibold text-slate-800 dark:text-text-main">{title}</h2>
        {description && <p class="mt-1 text-xs text-slate-500 dark:text-text-dim">{description}</p>}
      </div>
      {actions && <div class="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Banner({
  tone = "info",
  role,
  children,
  action,
}: {
  tone?: "info" | "success" | "warning" | "danger";
  role?: "alert" | "status";
  children: ComponentChildren;
  action?: ComponentChildren;
}) {
  const tones = {
    info: "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-800/50 dark:bg-sky-950/30 dark:text-sky-200",
    success: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/50 dark:bg-emerald-950/30 dark:text-emerald-200",
    warning: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-200",
    danger: "border-red-200 bg-red-50 text-red-700 dark:border-red-800/50 dark:bg-red-950/30 dark:text-red-300",
  };
  return (
    <div role={role ?? (tone === "danger" ? "alert" : "status")} class={cx("flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-sm", tones[tone])}>
      <div class="min-w-0">{children}</div>
      {action && <div class="shrink-0">{action}</div>}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ComponentChildren;
  title: ComponentChildren;
  description?: ComponentChildren;
  action?: ComponentChildren;
}) {
  return (
    <div class="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {icon && <div class="mb-1 flex size-11 items-center justify-center rounded-full bg-slate-100 text-slate-500 dark:bg-border-dark dark:text-text-dim">{icon}</div>}
      <div class="text-sm font-semibold text-slate-800 dark:text-text-main">{title}</div>
      {description && <p class="max-w-md text-xs leading-relaxed text-slate-500 dark:text-text-dim">{description}</p>}
      {action && <div class="mt-2">{action}</div>}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span role="status" class="inline-flex items-center gap-2 text-sm text-slate-500 dark:text-text-dim">
      <span class="size-4 animate-spin rounded-full border-2 border-slate-300 border-t-primary dark:border-border-dark dark:border-t-primary" aria-hidden="true" />
      {label && <span>{label}</span>}
    </span>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: ComponentChildren }>;
  onChange: (value: T) => void;
  label?: string;
}) {
  return (
    <div role="group" aria-label={label} class="inline-flex flex-wrap gap-1 rounded-xl border border-gray-200 bg-slate-100/70 p-1 dark:border-border-dark dark:bg-border-dark/40">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            class={cx(
              "min-h-8 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
              active
                ? "bg-white text-primary shadow-sm dark:bg-card-dark"
                : "text-slate-500 hover:text-slate-800 dark:text-text-dim dark:hover:text-text-main",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({
  open,
  onClose,
  title,
  description,
  size = "md",
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: ComponentChildren;
  description?: ComponentChildren;
  size?: "sm" | "md" | "lg";
  children?: ComponentChildren;
  footer?: ComponentChildren;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusTimer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const target = panel.querySelector<HTMLElement>("[autofocus], " + FOCUSABLE_SELECTOR) ?? panel;
      target.focus?.();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusables = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  const widths = { sm: "max-w-sm", md: "max-w-lg", lg: "max-w-2xl" };
  return (
    <div class="fixed inset-0 z-[80] flex items-end justify-center bg-slate-950/45 p-0 backdrop-blur-sm sm:items-center sm:p-4" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        tabIndex={-1}
        class={cx(
          "flex max-h-[92vh] w-full flex-col overflow-hidden rounded-t-2xl border border-gray-200 bg-white shadow-2xl outline-none dark:border-border-dark dark:bg-card-dark sm:rounded-2xl",
          widths[size],
        )}
      >
        <div class="flex items-start justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-border-dark">
          <div class="min-w-0">
            <h2 class="text-base font-semibold text-slate-900 dark:text-text-main">{title}</h2>
            {description && <p class="mt-1 text-xs leading-relaxed text-slate-500 dark:text-text-dim">{description}</p>}
          </div>
          <IconButton label="Close" onClick={onClose}>
            <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path stroke-linecap="round" d="M6 6l12 12M18 6 6 18" />
            </svg>
          </IconButton>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div class="flex flex-wrap items-center justify-end gap-2 border-t border-gray-100 bg-slate-50/60 px-5 py-3 dark:border-border-dark dark:bg-bg-dark/40">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = "danger",
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: ComponentChildren;
  description?: ComponentChildren;
  confirmLabel: ComponentChildren;
  cancelLabel: ComponentChildren;
  tone?: "danger" | "primary";
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onCancel}
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} disabled={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    >
    </Modal>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: ComponentChildren;
  hint?: ComponentChildren;
  error?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <label class="block">
      <span class="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-text-main">{label}</span>
      {children}
      {hint && <span class="mt-1 block text-[11px] leading-relaxed text-slate-500 dark:text-text-dim">{hint}</span>}
      {error && <span role="alert" class="mt-1 block text-[11px] font-medium text-red-600 dark:text-red-400">{error}</span>}
    </label>
  );
}


export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      class={cx(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-card-dark",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        checked ? "bg-primary-action" : "bg-slate-300 dark:bg-slate-600",
      )}
    >
      <span
        class={cx(
          "block size-5 rounded-full bg-white shadow transition-transform",
          checked ? "translate-x-5" : "translate-x-0",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

export const INPUT_CLASS =
  "w-full min-h-9 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none transition-colors " +
  "placeholder:text-slate-400 focus:border-primary focus:ring-2 focus:ring-primary/25 " +
  "disabled:cursor-not-allowed disabled:opacity-50 dark:border-border-dark dark:bg-bg-dark dark:text-text-main dark:placeholder:text-text-dim";
