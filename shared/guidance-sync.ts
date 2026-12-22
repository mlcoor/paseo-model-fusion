import {
  defineAttachmentSource,
  defineRpc,
  PluginAttachmentItemSchema,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";
import { ROUTER_TOOL_NAMES } from "./instructions.ts";

export const guidanceSource = defineAttachmentSource({
  id: "routing-mode",
  title: "同步路由指引",
  icon: "Route",
  pickerTitle: "同步路由指引",
  searchPlaceholder: "搜索路由指引",
  search: defineRpc({
    name: "routing.mode-sync-search",
    input: z.object({ query: z.string() }),
    output: PluginAttachmentSearchPayloadSchema,
  }),
});

// 连续切档共用一条提醒，发送时以工具读取的最新档位为准。
const reminder = PluginAttachmentItemSchema.parse({
  id: "current-mode",
  identifier: "router-mode",
  title: guidanceSource.title,
  url: "paseo://paseo-model-router/current-mode",
  resourceType: "routing-mode",
  text: `请调用 ${ROUTER_TOOL_NAMES.status}({ modeOnly: true }) 同步当前会话的路由指引。off 时解除本插件的自动委派和等待要求，直接处理任务。此提醒不授予手动委派权限。`,
});

export function searchGuidance({ query }: { query: string }) {
  const terms = `${reminder.title} ${reminder.identifier} classic fusion`;
  return { items: terms.includes(query.trim().toLowerCase()) ? [reminder] : [] };
}

export function pendingGuidanceReminder(
  context: "agent" | "draft" | "new-workspace",
  attachments: readonly { sourceId: string; item: { id: string } }[],
) {
  if (context !== "agent") return;
  const exists = attachments.some(({ sourceId, item }) =>
    sourceId === guidanceSource.id && item.id === reminder.id);
  if (!exists) return { sourceId: guidanceSource.id, item: reminder };
}
