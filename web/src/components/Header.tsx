import { useState, useEffect, useRef } from "preact/hooks";
import { useI18n } from "../../../shared/i18n/context";
import { translations, type LangCode, type TranslationKey } from "../../../shared/i18n/translations";
import { useTheme } from "../../../shared/theme/context";

const SVG_MOON = (
  <svg class="size-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
    <path stroke-linecap="round" stroke-linejoin="round" d="M21.752 15.002A9.72 9.72 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z" />
  </svg>
);

const SVG_SUN = (
  <svg class="size-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
    <path stroke-linecap="round" stroke-linejoin="round" d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />
  </svg>
);

const LANG_OPTIONS: { id: LangCode; label: string; short: string }[] = [
  { id: "en", label: "English", short: "EN" },
  { id: "zh", label: "简体中文", short: "简" },
];

/** Stable-width text: invisible references for all languages set min-width via grid overlap. */
function StableText({ tKey, children, class: cls }: { tKey: TranslationKey; children: string; class?: string }) {
  return (
    <span class={`inline-grid ${cls ?? ""}`}>
      <span class="invisible col-start-1 row-start-1 whitespace-nowrap">{translations.en[tKey]}</span>
      <span class="invisible col-start-1 row-start-1 whitespace-nowrap">{translations.zh[tKey]}</span>
      <span class="col-start-1 row-start-1 whitespace-nowrap">{children}</span>
    </span>
  );
}

const iconButton =
  "inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-gray-200 text-slate-600 transition-colors " +
  "hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 " +
  "dark:border-border-dark dark:text-text-dim dark:hover:bg-border-dark";

interface HeaderProps {
  onAddAccount: () => void;
  onCheckUpdate: () => void;
  onOpenUpdateModal?: () => void;
  checking: boolean;
  updateStatusMsg: string | null;
  updateStatusColor: string;
  version: string | null;
  commit?: string | null;
  hasUpdate?: boolean;
  onLogout?: () => void;
  showBrand?: boolean;
  onOpenSidebar?: () => void;
}

export function Header({ onAddAccount, onCheckUpdate, onOpenUpdateModal, checking, updateStatusMsg, updateStatusColor, version, commit, hasUpdate, onLogout, showBrand = true, onOpenSidebar }: HeaderProps) {
  const { lang, setLang, t } = useI18n();
  const { isDark, toggle: toggleTheme } = useTheme();
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const langMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!langMenuOpen) return;
    const handler = (e: MouseEvent) => {
      if (langMenuRef.current && !langMenuRef.current.contains(e.target as Node)) setLangMenuOpen(false);
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setLangMenuOpen(false); };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", escape);
    };
  }, [langMenuOpen]);

  return (
    <header class="sticky top-0 z-50 w-full border-b border-gray-200 bg-white/95 shadow-sm backdrop-blur transition-colors dark:border-border-dark dark:bg-card-dark/95">
      <div class={`${showBrand ? "px-4 md:px-8 lg:px-40" : "px-4 md:px-8 lg:px-10"} flex h-16 items-center justify-center`}>
        <div class={`flex w-full ${showBrand ? "max-w-[960px] justify-between" : "max-w-none justify-between lg:justify-end"} min-w-0 items-center gap-3`}>
          {showBrand ? (
            <div class="flex min-w-0 items-center gap-2.5">
              <img src="/icon.png" alt="" class="size-8 shrink-0 object-contain" />
              <div class="min-w-0">
                <h1 class="truncate text-sm font-bold tracking-tight text-slate-900 dark:text-text-main">OpenCodeX-Router</h1>
                {version && <div class="truncate text-[10px] font-medium text-slate-400 dark:text-text-dim">v{version}{commit ? ` · ${commit}` : ""}</div>}
              </div>
            </div>
          ) : (
            <div class="flex min-w-0 items-center gap-2 lg:hidden">
              {onOpenSidebar && (
                <button onClick={onOpenSidebar} class={iconButton} aria-label={t("openSidebar")}>
                  <svg class="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                    <path d="M4 6h16M4 12h16M4 18h16" />
                  </svg>
                </button>
              )}
              <img src="/icon.png" alt="" class="size-8 shrink-0 object-contain" />
              <span class="truncate text-sm font-bold tracking-tight">OpenCodeX-Router</span>
            </div>
          )}

          <div class="flex min-w-0 items-center justify-end gap-1.5 sm:gap-2">
            <a
              href="https://github.com/LeonhardtHUST/codex-ocgo-proxy"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub"
              title="GitHub"
              class={`${iconButton} hidden xl:inline-flex`}
            >
              <svg class="size-[17px]" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 .7a11.3 11.3 0 0 0-3.6 22c.6.1.8-.2.8-.5v-2c-3.4.7-4.1-1.4-4.1-1.4-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.3 11.3 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.2c0 .3.2.6.8.5A11.3 11.3 0 0 0 12 .7Z" />
              </svg>
            </a>

            <button
              onClick={onCheckUpdate}
              disabled={checking}
              aria-label={checking ? t("checkingUpdates") : t("checkForUpdates")}
              title={checking ? t("checkingUpdates") : t("checkForUpdates")}
              class={`${iconButton} disabled:opacity-50`}
            >
              <svg class={`size-4 ${checking ? "animate-spin" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.992 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182M20.985 4.356v4.992" />
              </svg>
            </button>

            {updateStatusMsg && !checking && (
              <button
                onClick={updateStatusMsg && hasUpdate && onOpenUpdateModal ? onOpenUpdateModal : onCheckUpdate}
                title={updateStatusMsg}
                class={`hidden max-w-52 items-center gap-1.5 truncate whitespace-nowrap px-2 text-xs font-medium md:inline-flex ${updateStatusColor} hover:underline`}
              >
                <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
                <span class="truncate">{updateStatusMsg}</span>
              </button>
            )}

            {onLogout && (
              <button onClick={onLogout} aria-label={t("dashboardLogout")} title={t("dashboardLogout")} class={iconButton}>
                <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15m3 0l3-3m0 0l-3-3m3 3H9" />
                </svg>
              </button>
            )}

            <div ref={langMenuRef} class="relative">
              <button
                onClick={() => setLangMenuOpen(!langMenuOpen)}
                class={`${iconButton} px-2`}
                aria-label={t("language")}
                aria-haspopup="menu"
                aria-expanded={langMenuOpen}
                title={t("language")}
              >
                <span class="text-[11px] font-semibold">{LANG_OPTIONS.find((o) => o.id === lang)?.short ?? "EN"}</span>
              </button>
              {langMenuOpen && (
                <div role="menu" class="absolute right-0 z-50 mt-1.5 w-44 rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-border-dark dark:bg-card-dark">
                  {LANG_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      role="menuitemradio"
                      aria-checked={lang === opt.id}
                      onClick={() => { setLang(opt.id); setLangMenuOpen(false); }}
                      class={`flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors ${
                        lang === opt.id
                          ? "bg-primary-container font-bold text-primary"
                          : "font-medium text-slate-700 hover:bg-slate-50 dark:text-text-main dark:hover:bg-border-dark"
                      }`}
                    >
                      <span>{opt.label}</span>
                      {lang === opt.id && (
                        <svg class="size-3.5 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                          <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button onClick={toggleTheme} class={iconButton} title={t("toggleTheme")} aria-label={t("toggleTheme")}>
              {isDark ? SVG_SUN : SVG_MOON}
            </button>

            <button
              onClick={onAddAccount}
              aria-label={t("addAccount")}
              class="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-primary-action px-3 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-primary-action-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <svg class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              <span class="hidden sm:inline"><StableText tKey="addAccount">{t("addAccount")}</StableText></span>
            </button>
          </div>
        </div>
      </div>
    </header>
  );
}
