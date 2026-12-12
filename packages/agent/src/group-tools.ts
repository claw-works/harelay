import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { groupText } from "./groups";
import { hasGitSegment, isWithin, realpathPlain } from "./paths";
import type { GroupWorkerStore } from "./group-worker";

export const groupFileTools: Tool[] = [
  {
    name: "group_share_file",
    description:
      "Share one file from this session's working directory with this group. The hosted copy stays available if this worker goes offline.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, caption: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "group_fetch_file",
    description:
      "Fetch the verified local copy of an attachment referenced in this group's history. Pass its hash, size and name found in a message or group_search.",
    inputSchema: {
      type: "object",
      properties: { hash: { type: "string" }, size: { type: "integer" }, name: { type: "string" } },
      required: ["hash", "size", "name"],
      additionalProperties: false,
    },
  },
];
const MAX = 2 * 1024 * 1024,
  CHUNK = 192 * 1024;
function readFile(cwd: string, path: string) {
  const real = realpathPlain(resolve(cwd, groupText(path, 4096)));
  if (!isWithin(cwd, real) || hasGitSegment(real)) throw Error("请选择项目工作目录内的普通文件");
  const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd),
      now = realpathPlain(real),
      link = statSync(now);
    if (
      !st.isFile() ||
      st.ino !== link.ino ||
      st.dev !== link.dev ||
      !isWithin(cwd, now) ||
      st.size <= 0 ||
      st.size > MAX
    )
      throw Error("群附件须为 2 MiB 以内的非空文件");
    const bytes = Buffer.alloc(st.size);
    let pos = 0;
    while (pos < bytes.length) {
      const n = readSync(fd, bytes, pos, bytes.length - pos, pos);
      if (!n) throw Error("文件已更改");
      pos += n;
    }
    return { bytes, name: basename(real) };
  } finally {
    closeSync(fd);
  }
}
export async function groupFileTool(
  store: GroupWorkerStore,
  sid: string,
  cwd: string,
  tool: string,
  args: Record<string, unknown>,
) {
  if (tool === "group_share_file") {
    const { bytes, name } = readFile(cwd, args.path as string);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const text = groupText((args.caption as string) ?? name, 1000);
    const op = store.db
      .transaction(() => {
        for (let offset = 0; offset < bytes.length; offset += CHUNK)
          store.enqueue(sid, {
            chunk: {
              hash,
              offset,
              size: bytes.length,
              data: bytes.subarray(offset, offset + CHUNK).toString("base64"),
            },
          });
        return store.enqueue(sid, { post: { id: "", kind: "note", text, file: { hash, size: bytes.length, name } } });
      })
      .immediate();
    return store.answer(op);
  }
  const size = args.size as number,
    hash = args.hash as string;
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX ||
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    throw Error("附件元数据无效");
  const name = basename(groupText(args.name as string, 160));
  if (!name || name === "." || name === "..") throw Error("文件名无效");
  const requests = store.db
    .transaction(() => {
      const ops: string[] = [];
      for (let offset = 0; offset < size; offset += CHUNK) ops.push(store.enqueue(sid, { chunk: { hash, offset } }));
      return ops;
    })
    .immediate();
  const blocks = await Promise.all(
    requests.map(async (id, index) => {
      const reply = await store.answer(id);
      if (typeof reply.data !== "string") throw Error(reply.error || "等待托管机发送附件");
      const bytes = Buffer.from(reply.data, "base64");
      if (bytes.length !== Math.min(CHUNK, size - index * CHUNK)) throw Error("附件数据不完整");
      return bytes;
    }),
  );
  const bytes = Buffer.concat(blocks);
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw Error("附件校验失败");
  const path = join(mkdtempSync(join(cwd, ".harelay-attachment-")), name);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  return { path, size };
}
