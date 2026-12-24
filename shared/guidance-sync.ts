import {
  defineAttachmentSource,
  defineRpc,
  PluginAttachmentItemSchema,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";
import { ROUTER_TOOL_NAMES } from "./instructions.ts";
import { isZhLocale, type AppLocale } from "./locale.ts";

export const guidanceSource = defineAttachmentSource({
  id: "fusion-mode",
  title: "同步协作指引",
  icon: "Route",
  pickerTitle: "同步协作指引",
  searchPlaceholder: "搜索协作指引",
  search: defineRpc({
    name: "fusion.mode-sync-search",
    input: z.object({ query: z.string() }),
    output: PluginAttachmentSearchPayloadSchema,
  }),
});

// 连续切档共用一条提醒，发送时以工具读取的最新状态为准。
function buildReminder(locale: AppLocale) {
  return PluginAttachmentItemSchema.parse({
    id: "current-mode",
    identifier: "fusion-mode",
    title: isZhLocale(locale) ? "同步协作指引" : "Sync Fusion guidance",
    url: "paseo://paseo-model-fusion/current-mode",
    resourceType: "fusion-mode",
    text: isZhLocale(locale)
      ? `必须先调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 同步当前会话状态；返回 off 时停止按本插件指引委派与等待。此提醒不授予手动委派权限。`
      : `You must first call ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) to sync this session's mode; when it returns off, stop delegating and waiting under this plugin. This reminder does not grant manual delegation permission.`,
  });
}

export function searchGuidance({ query }: { query: string }, locale: AppLocale = "zh-CN") {
  const reminder = buildReminder(locale);
  const terms = `同步协作指引 sync fusion guidance ${reminder.identifier} fusion on off`;
  return { items: terms.includes(query.trim().toLowerCase()) ? [reminder] : [] };
}

export function pendingGuidanceReminder(
  context: "agent" | "draft" | "new-workspace",
  attachments: readonly { sourceId: string; item: { id: string } }[],
  locale: AppLocale = "zh-CN",
) {
  if (context !== "agent") return;
  const reminder = buildReminder(locale);
  const exists = attachments.some(({ sourceId, item }) =>
    sourceId === guidanceSource.id && item.id === reminder.id);
  if (!exists) return { sourceId: guidanceSource.id, item: reminder };
}
