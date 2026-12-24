import type { TranslationKey } from "../../shared/i18n/translations";

export type IconName =
  | "home"
  | "users"
  | "key"
  | "api"
  | "route"
  | "chart"
  | "document"
  | "alert"
  | "info"
  | "settings";

export interface NavItem {
  hash: string;
  label: TranslationKey;
  icon: IconName;
}

export interface NavGroup {
  id: "workspace" | "providers" | "insights" | "system";
  label: TranslationKey;
  items: NavItem[];
}

/**
 * Grouped information architecture: users think in tasks ("manage access",
 * "configure upstreams", "inspect traffic") rather than in a flat list of
 * twelve equal destinations. `NAV_ITEMS` stays as the flattened compatibility
 * view for keyboard navigation and tests.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    id: "workspace",
    label: "navGroupWorkspace",
    items: [
      { hash: "", label: "overview", icon: "home" },
      { hash: "#/accounts", label: "manageAccounts", icon: "users" },
      { hash: "#/client-keys", label: "clientKeys", icon: "key" },
      { hash: "#/opencode", label: "openCodeKeys", icon: "api" },
    ],
  },
  {
    id: "providers",
    label: "navGroupProviders",
    items: [
      { hash: "#/api-keys", label: "apiKeys", icon: "api" },
      { hash: "#/fallback-graph", label: "fallbackGraph", icon: "route" },
      { hash: "#/proxies", label: "proxySettings", icon: "route" },
    ],
  },
  {
    id: "insights",
    label: "navGroupInsights",
    items: [
      { hash: "#/usage-stats", label: "usageStats", icon: "chart" },
      { hash: "#/logs", label: "logs", icon: "document" },
      { hash: "#/errors", label: "errorsTab", icon: "alert" },
    ],
  },
  {
    id: "system",
    label: "navGroupSystem",
    items: [
      { hash: "#/info", label: "infoTab", icon: "info" },
      { hash: "#/settings", label: "settings", icon: "settings" },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);
