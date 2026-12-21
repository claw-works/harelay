import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { MAX_IMAGES_PER_MESSAGE } from "@harelay/protocol";
import { FileLibrary } from "./file-library";
import { loadConfig, openPrivateDatabase } from "./store";
import { readInboxImages } from "./inbox-images";
import { prepareTransfer } from "./transfer-draft";
import { Automations } from "./automations";

import { ProjectNotebook, projectNoteTools } from "./project-notes";
import { groupFileTools, groupFileTool } from "./group-tools";
import { GroupWorkerStore } from "./group-worker";
import { groupText, groupId } from "./groups";

const groupTools:Tool[] = [
  ...groupFileTools,
  {name:"group_delegate",description:"Delegate a concrete part of your current group assignment to one other enrolled Bot. Include acceptance criteria. The named member ID comes from the group roster.",
    inputSchema:{type:"object",properties:{member:{type:"string"},text:{type:"string"}},required:["member","text"],additionalProperties:false}},
  ...[
    ["group_question","Ask the human to make a decision. State the options and your recommendation. The answer returns to this group session."],
    ["group_note","Save a shared fact or conclusion with its scope and source. Cite a group message number when available."],
    ["group_search","Find earlier group messages, decisions and notes by text."],
  ].map(([name,description]):Tool=>({name,description,inputSchema:{type:"object",properties:{text:{type:"string"}},required:["text"],additionalProperties:false}})),
];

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
  ...[
    ["pause_task", "Pause future runs and cancel any queued run. A run in progress can finish."],
    ["resume_task", "Resume scheduling a paused task."],
  ].map(([name, description]): Tool => ({
    name, description,
    inputSchema: { type: "object", properties: { name: { type: "string",
      description: "Task name in this conversation. Omit when operating on this task's own dedicated session." } },
      additionalProperties: false },
  })),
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

const libraryTools: Tool[] = [
  {name:"publish_file",description:"Publish a finished deliverable from this session working directory. The user receives a downloadable snapshot in this chat and the project outputs library. Publish each final file when asked to produce a document, report, or other artifact.",
    inputSchema:{type:"object",properties:{path:{type:"string"}},required:["path"],additionalProperties:false}},
  {name:"fetch_attachment",description:"Copy a file attached to this session into its working directory. Use the attachment ID from the user message when the original path is inaccessible to the sandbox.",
    inputSchema:{type:"object",properties:{id:{type:"string"}},required:["id"],additionalProperties:false}},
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
export async function serveAutomationTools(home: string, sid: string, cwd?: string, projectId?: string) {
  const db = new Automations(home);
  const groupWorker = new GroupWorkerStore(home);
  let library: FileLibrary | undefined;
  let libraryDb: ReturnType<typeof openPrivateDatabase> | undefined;
  let notebook: ProjectNotebook | undefined;
  const server = new Server({ name: "harelay-automation", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools,...(projectId?projectNoteTools:[]),...(cwd?[sendImages,...libraryTools]:[]),...(groupWorker.forSession(sid)?groupTools:[])] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
    try {
      if (cwd && (params.name === "publish_file" || params.name === "fetch_attachment")) {
        libraryDb ??= openPrivateDatabase(home,"queue.sqlite");
        library ??= new FileLibrary(libraryDb,home,loadConfig(home).libraryMaxBytes);
        const result = params.name === "publish_file" ? library.publish(cwd,sid,projectId??null,args.path as string)
          : library.fetch(sid,cwd,args.id as string);
        return {content:[{type:"text",text:JSON.stringify(result)}]};
      }
      if(projectId && projectNoteTools.some(t => t.name === params.name)) {
        notebook ??= new ProjectNotebook(home);
        const result = notebook.use(projectId,sid,params.name,args.text);
        return {content:[{type:"text",text:JSON.stringify(result)}]};
      }
      if(groupFileTools.some(t=>t.name===params.name) && cwd && groupWorker.forSession(sid)) {
        const result=await groupFileTool(groupWorker,sid,cwd,params.name,args);
        return {isError:!!result.error,content:[{type:"text",text:JSON.stringify(result)}]};
      }
      if(groupTools.some(t=>t.name===params.name)) {
        const text=groupText(args.text as string,params.name==="group_search"?200:6000);
        const kind=params.name==="group_delegate"?"task":params.name==="group_note"?"note":"question";
        const command=params.name==="group_search"?{search:text}:{post:{id:"",text,kind:kind as "task"|"note"|"question",
          ...(kind==="task" && {target:groupId(args.member as string)})}};
        const result=await groupWorker.answer(groupWorker.enqueue(sid,command));
        return {isError:!!result.error,content:[{type:"text",text:JSON.stringify(result)}]};
      }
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
        case "pause_task":
        case "resume_task": {
          if (Object.keys(args).some(key => key !== "name")) throw Error("此工具只接受可选参数 name");
          const target = args.name === undefined ? sid : { name: args.name as string, sessionId: sid };
          const receipt = db.setPaused(target, params.name === "pause_task");
          return { content: [{ type: "text", text: JSON.stringify(receipt) }] };
        }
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
  server.onclose = () => {libraryDb?.close();notebook?.close(); groupWorker.db.close();db.close();};
  await server.connect(new StdioServerTransport());
}
