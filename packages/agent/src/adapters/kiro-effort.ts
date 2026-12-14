import type { StdioRpc } from "../util/jsonrpc";
import type { AcpModels } from "./acp-map";

type Json = any;
type Levels = { values: string[]; fallback?: string };

function levels(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^[a-z0-9_-]{1,32}$/.test(x)))].slice(0, 32) : [];
}

/** V3 advertises per-model capabilities in ACP metadata. V2 exposes them through its native /model picker. */
export class KiroEffort {
  private byModel = new Map<string, Levels>();
  private control?: { id: string; current: string };
  private constructor(private rpc: StdioRpc, private id: string, private v2: boolean) {}

  static async read(rpc: StdioRpc, id: string, response: Json, models: AcpModels) {
    const options = Array.isArray(response.configOptions) ? response.configOptions : [];
    const modelControl = options.find((o: Json) => o?.category === "model");
    const effort = new KiroEffort(rpc, id, !modelControl);
    if (modelControl) {
      const options = Array.isArray(modelControl.options) ? modelControl.options : [];
      const rows = options.flatMap((o: Json) => Array.isArray(o?.options) ? o.options : [o]);
      for (const row of rows) {
        const meta = row?._meta?.kiro;
        if (meta?.hasEffort) effort.byModel.set(row.value, { values: levels(meta.effortLevels), fallback: meta.defaultEffortLevel });
      }
      effort.update(response);
    } else {
      const r = await rpc.request("_kiro.dev/commands/options", { sessionId: id, command: "model" }, 5_000).catch(() => undefined);
      for (const row of Array.isArray(r?.options) ? r.options : []) {
        const values = levels(row?.reasoning?.effortLevels);
        if (values.length) effort.byModel.set(row.value, { values });
      }
    }
    for (const model of models.list) {
      const values = effort.byModel.get(model.id)?.values;
      if (values?.length) model.efforts = values;
    }
    return effort;
  }

  update(response: Json) {
    if (!Array.isArray(response?.configOptions)) return;
    const o = response.configOptions.find((o: Json) => o?.category === "thought_level");
    this.control = o && typeof o.id === "string" ? { id: o.id, current: o.currentValue } : undefined;
    const model = response.configOptions.find((item: Json) => item?.category === "model")?.currentValue;
    const info = this.byModel.get(model);
    if (info && !info.fallback && this.control && info.values.includes(this.control.current))
      info.fallback = this.control.current;
  }

  validate(model: string, value: string) {
    if (value && !this.byModel.get(model)?.values.includes(value)) throw Error("当前 Kiro 模型不支持这个思考强度");
  }

  async set(model: string, value: string, models: AcpModels) {
    const info = this.byModel.get(model);
    if (!info?.values.length && !value) return;
    this.validate(model, value);
    if (this.v2) {
      if (!value) {
        // Re-selecting the same V2 model removes the session override and reapplies its native default.
        await this.rpc.request(...models.set(this.id, model), 15_000);
        return;
      }
      const r = await this.rpc.request("_kiro.dev/commands/execute", {
        sessionId: this.id, command: { command: "effort", args: { level: value } },
      }, 15_000);
      if (r?.success !== true) throw Error(r?.message || "Kiro V2 未确认思考强度");
      return;
    }
    const target = value || info?.fallback;
    if (!target || !this.control || !info?.values.includes(target)) throw Error("Kiro 未提供该模型的思考强度设置");
    if (this.control.current === target) return;
    const r = await this.rpc.request("session/set_config_option", {
      sessionId: this.id, configId: this.control.id, value: target,
    }, 15_000);
    this.update(r);
    if (this.control?.current !== target) throw Error("Kiro 未确认思考强度");
  }
}
