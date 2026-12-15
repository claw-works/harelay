import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatPictures } from "../src/chat-pictures";
import { mapAcpUpdate } from "../src/adapters/acp-map";
import { mapCodexHistory } from "../src/adapters/codex-map";
import { mapHistoryMessage } from "../src/adapters/claude-map";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent } from "@harelay/protocol";

const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=", preview: "/9j/" };
test("native history recovers saved thumbnails without replaying original image data", () => {
  const db = new Database(":memory:");
  try {
    const pictures = new ChatPictures(db);
    const [saved] = pictures.save("session", [image]);
    const nativeEvents = [
      ...mapAcpUpdate({sessionUpdate:"user_message_chunk", content:{type:"image", data:image.data}}),
      ...mapCodexHistory({turns:[{id:"1", status:"completed", error:null, items:[
        {type:"userMessage", id:"m", content:[{type:"image", url:"data:image/png;base64," + image.data}]}
      ]}]}),
      ...mapHistoryMessage({type:"user", message:{content:[{type:"image", source:{type:"base64", data:image.data}}]}} as SessionMessage),
    ];
    expect(nativeEvents.length).toBe(3);
    for (const ev of nativeEvents) {
      if (ev.k !== "user_text") throw Error(ev.k);
      expect(pictures.restore("session", ev)).toEqual({ k:"user_text", text:"", image:saved });
      expect(pictures.restore("other", ev)).toEqual({ k:"user_text", text:"", image:{} });
    }
  } finally { db.close(); }
});

test("eviction retains a displayed thumbnail and expires the corresponding full-size image", () => {
  const db = new Database(":memory:");
  try {
    const pictures = new ChatPictures(db);
    const [first] = pictures.save("session", [image]);
    for (let i=0; i<128; i++) pictures.save("session", [{ ...image, data: Buffer.from([i]).toString("base64") }]);
    expect(() => pictures.read("session", first.originalId!)).toThrow("未保留");
    const event = { k:"user_text", text:"", image:first } satisfies HarnessEvent;
    expect(pictures.restore("session", event)).toEqual(event);
  } finally { db.close(); }
});
