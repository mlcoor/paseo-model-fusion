import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { RouterSettingsScreen } from "./client/views/RouterSettingsScreen";

function SettingsScreen(props: PluginSurfaceProps) {
  return <RouterSettingsScreen {...props} />;
}

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "router-settings",
    title: "模型路由",
    icon: "Route",
    Component: SettingsScreen,
  });
  return () => undefined;
}