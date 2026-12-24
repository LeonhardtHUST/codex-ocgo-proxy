/** @vitest-environment jsdom */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/preact";
import { I18nProvider } from "../../shared/i18n/context";

let TabBarComponent: typeof import("./App").TabBar;
let SidebarComponent: typeof import("./components/Sidebar").Sidebar;
let navigation: typeof import("./navigation");

beforeAll(async () => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });

  const app = await import("./App");
  TabBarComponent = app.TabBar;
  SidebarComponent = (await import("./components/Sidebar")).Sidebar;
  navigation = await import("./navigation");
});

afterEach(() => {
  cleanup();
});

describe("TabBar", () => {
  it("wraps dashboard tabs instead of forcing horizontal overflow on mobile", () => {
    const { container } = render(
      <I18nProvider>
        <TabBarComponent activeHash="#/accounts" />
      </I18nProvider>,
    );

    const tabBar = container.firstElementChild;
    expect(tabBar?.className).toContain("flex-wrap");
    expect(navigation.NAV_ITEMS).toHaveLength(navigation.NAV_GROUPS.reduce((sum, group) => sum + group.items.length, 0));
    expect(screen.getByText("Workspace")).toBeTruthy();
    const accountsLink = screen.getByText("Manage Accounts").closest("a");
    expect(accountsLink?.getAttribute("aria-current")).toBe("page");
  });

  it("groups sidebar navigation and marks the current destination", () => {
    render(
      <I18nProvider>
        <SidebarComponent activeHash="#/client-keys" />
      </I18nProvider>,
    );
    for (const label of ["Workspace", "Providers", "Observe", "System"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    const clientKeysLink = screen.getAllByText("Client Keys").map((node) => node.closest("a")).find((link) => link?.getAttribute("aria-current") === "page");
    expect(clientKeysLink?.getAttribute("href")).toBe("#/client-keys");
    const logsLinks = screen.getAllByText("Logs").map((node) => node.closest("a")).filter(Boolean);
    expect(logsLinks.every((link) => link?.getAttribute("aria-current") === null)).toBe(true);
  });
});
