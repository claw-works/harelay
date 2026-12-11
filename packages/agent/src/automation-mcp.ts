import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Automations } from "./automations";

const name = { type: "string", description: "A task name unique within this conversation." } as const;
const named: Tool["inputSchema"] = {
  type: "object",
  properties: { name },
  required: ["name"],
  additionalProperties: false,
};
const tools: Tool[] = [
  {
    name: "define_task",
    description:
      "Create or update an automation at the user's request. Each task runs in its own persistent session and delivers its output to the harelay inbox. Include all instructions the task needs in its prompt. Without a schedule it is manual. Only the worker needs to stay running.",
    inputSchema: {
      type: "object",
      properties: {
        name,
        prompt: { type: "string", description: "Instructions to execute each time." },
        at: {
          type: "string",
          description:
            "First run as an ISO 8601 timestamp with UTC offset. Without a repeat interval this runs once.",
        },
        everyMinutes: {
          type: "integer",
          minimum: 1,
          maximum: 525600,
          description: "Repeat interval in minutes. Without at, the first run is one interval from now.",
        },
      },
      required: ["name", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "run_task",
    description:
      "Queue one run of a defined task. The worker runs it in the dedicated task session.",
    inputSchema: named,
  },
  {
    name: "list_tasks",
    description: "List the automations for this conversation, with next run time and last run status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "delete_task",
    description: "Remove a task and cancel its future runs.",
    inputSchema: named,
  },
];

/** The launching worker fixes the home and session; neither is a tool argument. */
export async function serveAutomationTools(home: string, sid: string) {
  const db = new Automations(home);
  const server = new Server({ name: "harelay-automation", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
    try {
      switch (params.name) {
        case "define_task":
          db.define(sid, {
            name: args.name as string,
            prompt: args.prompt as string,
            at: args.at as string | undefined,
            everyMinutes: args.everyMinutes as number | undefined,
          });
          break;
        case "run_task":
          db.action(sid, args.name as string, "run");
          break;
        case "delete_task":
          db.action(sid, args.name as string, "delete");
          break;
        case "list_tasks":
          break;
        default:
          throw Error("Unknown automation tool");
      }
      if (params.name !== "list_tasks") {
        const action = { define_task: "saved", run_task: "queued", delete_task: "deleted" }[params.name];
        return { content: [{ type: "text", text: JSON.stringify({ name: args.name, action }) }] };
      }
      const tasks = db.list(sid).map((t) => ({
        ...t,
        queued: !!t.queued,
        nextAt: t.nextAt === null ? null : new Date(t.nextAt).toISOString(),
        lastAt: t.lastAt === null ? null : new Date(t.lastAt).toISOString(),
      }));
      return { content: [{ type: "text", text: JSON.stringify(tasks) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
    }
  });
  server.onclose = () => db.close();
  await server.connect(new StdioServerTransport());
}
