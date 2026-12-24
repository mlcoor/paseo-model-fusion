import type {
  PluginClientContext,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useComposer, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { guidanceSource, pendingGuidanceReminder } from "./shared/guidance-sync";
import { Toggle, useToast } from "@getpaseo/plugin/client/ui";
import { settingsRpc } from "@getpaseo/plugin";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";
import {
  FusionActivityPanel,
  FusionComposerPill,
  fusionActivityPanelParams,
} from "./client/activity/entries";
import { FUSION_ACTIVITY_PANEL_ID } from "./client/activity/model";
import { fusionMessages } from "./client/i18n/messages";
import {
  ROUTER_LABELS,
  ROUTER_SLASH_COMMAND_NAME,
  buildSlashCommandPrompt,
  parseRouterSettingsOrDefault,
} from "./shared/instructions";
import {
  DEFAULT_ROUTER_SETTINGS,
  routerSettings,
} from "./shared/settings";
import { guidancePatch, resolveGuidance } from "./shared/metadata";
import { resolveAppLocale } from "./shared/locale";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

function RouterComposerControls() {
  const composer = useComposer();
  const toast = useToast();
  const { t, locale } = useTranslation(fusionMessages);
  const appLocale = resolveAppLocale(locale);
  const settings = useSettings(routerSettings);
  const metadata = composer.agent.metadata;
  if (metadata[ROUTER_LABELS.delegated] !== undefined) return null;
  const defaults = settings.status === "ready" ? settings.values : DEFAULT_ROUTER_SETTINGS;
  const enabled = resolveGuidance(defaults, metadata) === "on";
  return (
    <Toggle
      title={t("contribution.toggleTitle")}
      icon="Route"
      value={enabled}
      onValueChange={async ({ value }) => {
        if (value === enabled) return;
        await composer.setMetadata(guidancePatch(defaults, value ? "on" : "off"));
        const reminder = pendingGuidanceReminder(composer.context, composer.attachments, appLocale);
        if (!reminder) return;
        try {
          composer.addAttachment(reminder);
        } catch {
          toast.show(t("contribution.guidanceSwitchAttachmentFailed"), { variant: "warning" });
        }
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeGuidanceSource = client.addAttachmentSource({
    ...guidanceSource,
    title: fusionMessages.message("contribution.guidanceSyncTitle"),
    pickerTitle: fusionMessages.message("contribution.guidanceSyncTitle"),
    searchPlaceholder: fusionMessages.message("contribution.guidanceSearchPlaceholder"),
  });
  const removeSettingsScreen = client.addSettingsScreen({
    id: "fusion-settings",
    title: fusionMessages.message("contribution.settingsTitle"),
    icon: "Route",
    Component: SettingsScreen,
  });
  const removeSlashCommand = client.addSlashCommand({
    name: ROUTER_SLASH_COMMAND_NAME,
    description: fusionMessages.message("contribution.slashDescription"),
    argumentHint: fusionMessages.message("contribution.slashArgumentHint"),
    context: "agent",
    async onSubmit({ args, paseo, rpc, agent }) {
      let settings = DEFAULT_ROUTER_SETTINGS;
      try {
        const raw = await rpc(settingsRpc(routerSettings.id).read, {});
        settings = parseRouterSettingsOrDefault(raw);
      } catch (error) {
        console.warn("paseo-model-fusion slash command settings read failed", error);
      }
      try {
        const promptLocale = resolveAppLocale(client.i18n.locale);
        await paseo.agents
          .ref(agent.id)
          .send(buildSlashCommandPrompt(settings, args, promptLocale), {
            activeTurnBehavior: "queue",
          });
      } catch (error) {
        console.error("paseo-model-fusion slash command send failed", error);
      }
    },
  });
  const removeComposerItem = client.addComposerItem({
    id: "fusion-composer-controls",
    Component: RouterComposerControls,
  });
  const removeComposerPillItem = client.addComposerPillItem({
    id: "fusion-activity-pill",
    title: fusionMessages.message("contribution.panelTitle"),
    Component: FusionComposerPill,
  });
  const removeActivityPanel = client.addWorkspacePanel({
    id: FUSION_ACTIVITY_PANEL_ID,
    title: fusionMessages.message("contribution.panelTitle"),
    icon: "Users",
    locations: ["explorer"],
    minWidth: 420,
    params: fusionActivityPanelParams,
    Component: FusionActivityPanel,
  });
  const removeOpenPanelCommand = client.addCommandCenterItem({
    id: "open-fusion-activity",
    title: fusionMessages.message("contribution.commandOpenActivity"),
    icon: "Users",
    context: "agent",
    keywords: ["fusion", "router", "ticket", "sidekick", "sidebar", "协作", "工单", "侧边栏"],
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: FUSION_ACTIVITY_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "explorer" }, intent: "reveal" },
      );
      workspaceLayout.explorer.show();
    },
  });
  return () => {
    removeGuidanceSource();
    removeSettingsScreen();
    removeSlashCommand();
    removeComposerItem();
    removeComposerPillItem();
    removeActivityPanel();
    removeOpenPanelCommand();
  };
}
