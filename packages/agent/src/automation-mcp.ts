import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { MAX_IMAGES_PER_MESSAGE } from "@harelay/protocol";
import { readInboxImages } from "./inbox-images";
import { prepareTransfer } from "./transfer-draft";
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
    name: "prepare_transfer",
    description: "Prepare a task handoff to a project on another harelay worker. Return the review link to the user to send from their paired browser. Only a receiver acknowledgement confirms delivery.",
    inputSchema: {type:"object", properties:{
      target:{type:"string",description:"Target worker name or device ID."},
      project:{type:"string",description:"Registered project name on the target."},
      title:{type:"string",maxLength:80}, text:{type:"string",description:"Task, relevant context and acceptance criteria."},
      commit:{type:"string",description:"Optional full Git commit hash. Defaults to the source session HEAD."},
    },required:["target","project","title","text"],additionalProperties:false},
  },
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

const sendImages: Tool = {
  name: "send_images",
  description: "Send image files from this session's working directory to the paired user's harelay inbox. In a scheduled run they are attached to the execution result. Pass file paths, not URLs or base64.",
  inputSchema: {
    type: "object",
    properties: {
      paths: { type: "array", minItems: 1, maxItems: MAX_IMAGES_PER_MESSAGE,
        items: {type: "string"}, description: "Local PNG, JPEG, WebP or GIF paths in display order." },
      caption: {type: "string", maxLength: 500, description: "Optional description for these pictures."},
    },
    required: ["paths"], additionalProperties: false,
  },
};

/** The launching worker fixes the home and session; neither is a tool argument. */
export async function serveAutomationTools(home: string, sid: string, cwd?: string) {
  const db = new Automations(home);
  const server = new Server({ name: "harelay-automation", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: cwd ? [...tools, sendImages] : tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
    try {
      switch (params.name) {
        case "prepare_transfer": {
          const draft = await prepareTransfer(home,sid,cwd,args);
          return {content:[{type:"text",text:JSON.stringify(draft)}]};
        }
        case "send_images": {
          if (!cwd) throw Error("请更新工作机并重新打开会话，以发送图片");
          const files = readInboxImages(cwd, args.paths);
          const receipt = db.sendImages(sid, files, args.caption);
          return {content: [{type: "text", text: JSON.stringify({images:files.length, delivery: receipt ? "inbox" : "with_task_result"})}]};
        }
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
