import { ready } from "@harelay/protocol";
import { createRelay } from "./server";

await ready;
const r = createRelay({
  hostname: process.env.HOST ?? "127.0.0.1", // put a TLS reverse proxy (Caddy/nginx) in front for public use
  port: Number(process.env.PORT ?? 15478),
  trustProxy: process.env.TRUST_PROXY === "1",
  staticDir: process.env.STATIC_DIR,
});
console.log(`harelay relay listening on ${r.url}`);
