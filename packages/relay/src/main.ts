import { homedir } from "node:os";
import { join } from "node:path";
import { ready, safeAdmissionUrl } from "@harelay/protocol";
import { Admission } from "./admission";
import { createRelay } from "./server";

await ready;
const home = process.env.HARELAY_RELAY_HOME ?? join(homedir(), ".harelay-relay");
const [group, action, id, ...extra] = process.argv.slice(2);
const mode = process.env.HARELAY_PRIVATE ?? "0";
if (!["0", "1"].includes(mode)) throw new Error("HARELAY_PRIVATE must be 0 or 1");
if (group) {
  const db = new Admission(home);
  try {
    if (group === "codes" && action === "create" && !id) {
      const url = db.url();
      if (!url || !safeAdmissionUrl(url)) throw new Error("Start the private relay with HARELAY_PUBLIC_URL first (use the same HARELAY_RELAY_HOME).");
      const { code, expires } = db.createCode();
      console.log(`接入码有效至 ${new Date(expires).toISOString()}（30 分钟，一台工作机）。在工作机上执行：\n`);
      const arg = /^[a-zA-Z0-9./:[\]_-]+$/.test(url) ? url : "'" + url.replaceAll("'", "'\\''") + "'";
      console.log("# 请把末尾的 worker01 改成这台工作机的名称，例如 office-linux。这个名称会显示在工作机列表里。");
      console.log(`harelay init --relay ${arg} --code ${code} --name worker01`);
    } else if (group === "workers" && action === "list" && (!id || id === "--ids-only") && !extra.length) {
      for (const worker of db.workers()) console.log(id === "--ids-only" ? worker.id : `${worker.id}\t${worker.name ?? "（未上报名称）"}`);
    } else if (group === "workers" && action === "revoke" && id && !extra.length) {
      if (!db.revoke(id)) throw new Error("Unknown worker ID");
      console.log("Worker access revoked");
    } else {
      throw new Error("usage: harelay-relay [codes create | workers list [--ids-only] | workers revoke <device-id>]");
    }
  } finally { db.close(); }
} else {
  let admission: Admission | undefined;
  if (mode === "1") {
    const url = process.env.HARELAY_PUBLIC_URL;
    if (!url || !safeAdmissionUrl(url)) throw new Error("Set HARELAY_PUBLIC_URL to a wss:// URL (ws:// allowed on loopback).");
    admission = new Admission(home);
    admission.setUrl(url);
  }
  const embeddedWeb = Bun.embeddedFiles.length ? join(import.meta.dir, "dist") : undefined;
  const r = createRelay({
    hostname: process.env.HOST ?? "127.0.0.1",
    port: Number(process.env.PORT ?? 15478),
    trustProxy: process.env.TRUST_PROXY === "1",
    staticDir: process.env.STATIC_DIR ?? embeddedWeb,
    admission,
  });
  console.log(`harelay relay listening on ${r.url} (${admission ? "private" : "open"})`);
}
