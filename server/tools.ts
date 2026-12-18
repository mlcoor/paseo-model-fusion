import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ROUTER_ROLES } from "./types";

const roleSchema = z
  .enum(ROUTER_ROLES)
  .describe("Role that selects the provider, model, and mode.");

const ticketIdSchema = z.string().min(1).describe("Ticket identifier.");

export const routeDelegateTool = defineAgentTool({
  name: "route_delegate",
  title: "Delegate ticket",
  description: "Delegate a ticket to a role-specific agent and its workspace.",
  input: z.object({
    ticketId: ticketIdSchema,
    role: roleSchema,
    title: z.string().min(1).describe("Short ticket title."),
    prompt: z.string().min(1).describe("Task prompt for the delegated agent."),
    baseBranch: z.string().min(1).optional().describe("Branch the workspace starts from."),
    branchName: z.string().min(1).optional().describe("Branch name for the delegated workspace."),
  }),
  execute: () => ({ isError: true, text: "Not implemented: route_delegate" }),
});

export const routeReviewTool = defineAgentTool({
  name: "route_review",
  title: "Route review",
  description: "Send a ticket to the review role and wait for its verdict.",
  input: z.object({
    ticketId: ticketIdSchema,
    prompt: z.string().min(1).describe("Review instructions and context."),
  }),
  execute: () => ({ isError: true, text: "Not implemented: route_review" }),
});

export const routeResumeTool = defineAgentTool({
  name: "route_resume",
  title: "Resume ticket",
  description: "Resume a ticket with a role, optionally recreating or upgrading its agent.",
  input: z.object({
    ticketId: ticketIdSchema,
    role: roleSchema,
    prompt: z.string().min(1).describe("Follow-up prompt for the agent."),
    recreate: z.boolean().optional().describe("Create a fresh agent instead of resuming."),
    approvedUpgrade: z
      .boolean()
      .optional()
      .describe("Confirm that the ticket may switch to targetModel."),
    targetModel: z.string().min(1).optional().describe("Model to use after an approved upgrade."),
  }),
  execute: () => ({ isError: true, text: "Not implemented: route_resume" }),
});

export const routeStatusTool = defineAgentTool({
  name: "route_status",
  title: "Routing status",
  description: "Report routing status for one ticket or all tickets.",
  input: z.object({
    ticketId: ticketIdSchema.optional().describe("Ticket to inspect; omit to list all tickets."),
  }),
  execute: () => ({ isError: true, text: "Not implemented: route_status" }),
});

export const ROUTER_TOOLS = [
  routeDelegateTool,
  routeReviewTool,
  routeResumeTool,
  routeStatusTool,
];
