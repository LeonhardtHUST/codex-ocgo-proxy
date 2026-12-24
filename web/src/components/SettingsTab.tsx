import { useState } from "preact/hooks";
import { GeneralSettings } from "./GeneralSettings";
import { AutostartSettings } from "./AutostartSettings";
import { LogsSettings } from "./LogsSettings";
import { ModelAliasSettings } from "./ModelAliasSettings";
import { OllamaBridgeSettings } from "./OllamaBridgeSettings";
import { PolicyGuardSettings } from "./PolicyGuardSettings";
import { QuotaSettings } from "./QuotaSettings";
import { RotationSettings } from "./RotationSettings";
import { SettingsPanel } from "./SettingsPanel";
import { PageHeader, SegmentedControl } from "./ui";
import { useT } from "../../../shared/i18n/context";
import type { LayoutMode } from "../lib/layout-preferences";

type SettingsSection = "general" | "models" | "automation" | "logs";

interface SettingsTabProps {
  models: string[];
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  isDesktop?: boolean;
}

export function SettingsTab(props: SettingsTabProps) {
  const t = useT();
  const [section, setSection] = useState<SettingsSection>("general");

  return (
    <div class="flex flex-col gap-5">
      <PageHeader title={t("settings")} description={t("settingsPageDesc")} />
      <div class="sticky top-16 z-30 -mx-1 overflow-x-auto bg-slate-50/95 px-1 py-1 backdrop-blur dark:bg-bg-dark/95">
        <SegmentedControl
          label={t("settingsNavLabel")}
          value={section}
          onChange={setSection}
          options={[
            { value: "general", label: t("settingsTabGeneral") },
            { value: "models", label: t("settingsTabModels") },
            { value: "automation", label: t("settingsTabAutomation") },
            { value: "logs", label: t("settingsTabLogs") },
          ]}
        />
      </div>
      <div class="flex flex-col gap-5">
        {section === "general" && (
          <>
            <SettingsPanel />
            <GeneralSettings layoutMode={props.layoutMode} onLayoutModeChange={props.onLayoutModeChange} isDesktop={props.isDesktop} />
          </>
        )}
        {section === "models" && (
          <>
            <ModelAliasSettings models={props.models} />
            <QuotaSettings />
            <RotationSettings />
          </>
        )}
        {section === "automation" && (
          <>
            <PolicyGuardSettings />
            <AutostartSettings />
            <OllamaBridgeSettings />
          </>
        )}
        {section === "logs" && <LogsSettings />}
      </div>
    </div>
  );
}
