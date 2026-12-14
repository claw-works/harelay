import type { SessionState, Bot } from "@harelay/protocol";
import claudeIcon from "/harness-icons/claude.svg?url&inline";
import codexIcon from "/harness-icons/codex.svg?url&inline";
import piIcon from "/harness-icons/pi.svg?url&inline";
import kiroIcon from "/harness-icons/kiro.svg?url&inline";

const P = {
  bell: "M2.5 11.5c1.4-1.3 1.6-2.3 1.6-5a3.9 3.9 0 0 1 7.8 0c0 2.7.2 3.7 1.6 5zM6.3 13.2a1.9 1.9 0 0 0 3.4 0",
  plus: "M8 3v10M3 8h10",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6L14 14",
  chevron: "M4 6l4 4 4-4",
  sliders: "M2 4.5h3m4 0h5M5 2.5h4v4H5zM2 11.5h6m4 0h2M8 9.5h4v4H8z",
  gear: "M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM8 1.5v1.7M8 12.8v1.7M1.5 8h1.7M12.8 8h1.7M3.4 3.4l1.2 1.2M11.4 11.4l1.2 1.2M3.4 12.6l1.2-1.2M11.4 4.6l1.2-1.2",
  panel: "M2.5 3.5h11v9h-11zM10 3.5v9",
  sidebar: "M2.5 3.5h11v9h-11zM6 3.5v9",
  monitor: "M2.5 3h11v7.5h-11zM6 13.5h4M8 10.5v3",
  terminal: "M2 3h12v10H2zM4.5 6l2 2-2 2M8.5 10H11",
  image: "M2 2.5h12v11H2zM2 11l3.5-3.5 3 3 2-2 3.5 3.5M10.5 5.5h.01",
  upload: "M8 11V2.5M4.7 5.8L8 2.5l3.3 3.3M2.5 10.5v3h11v-3",
  folder: "M1.5 4h5l1.3 1.5h6.7v7H1.5z",
  file: "M4 1.5h5l3 3v10H4zM9 1.5v3h3",
  diff: "M5 2.5v5M2.5 5h5M8.5 12.5h5",
  refresh: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3",
};

/** Stroke icons on a 16×16 grid; decorative (the button carries the label). */
export function Icon(props: { name: keyof typeof P; size?: number }) {
  const s = props.size ?? 14;
  return (
    <svg width={s} height={s} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={P[props.name]} />
    </svg>
  );
}

const STATE_LABEL: Record<SessionState, string> = { idle: "空闲", running: "运行中", waiting_approval: "等待审批", dead: "已结束", dormant: "休眠" };

export function StatusIcon(props: { state: SessionState; waking?: boolean }) {
  const st = props.waking ? "running" : props.state;
  return <i class={`dk-st ${st}`} role="img" aria-label={props.waking ? "唤醒中" : STATE_LABEL[props.state] ?? props.state} title={props.waking ? "唤醒中" : STATE_LABEL[props.state]} />;
}

export function BotAvatar(props: { bot: Bot; alert?: boolean; size?: "lg" }) {
  return (
    <span class={`dk-av ${props.size ?? ""}`} style={{ background: props.bot.color }} aria-hidden="true">
      {props.bot.avatar}
      {props.alert && <span class="alert" />}
    </span>
  );
}

const harnessIcons = new Map([
  ["claude", { name: "Claude Code", src: claudeIcon }],
  ["codex", { name: "Codex", src: codexIcon }],
  ["pi", { name: "Pi", src: piIcon }],
  ["kiro", { name: "Kiro", src: kiroIcon }],
]);

export function HarnessIcon({ harness }: { harness: string }) {
  const icon = harnessIcons.get(harness);
  if (icon) return <img class="dk-av dk-harness" src={icon.src} alt={icon.name} title={icon.name} />;
  return (
    <span class="dk-av dk-harness" role="img" aria-label={harness} title={harness}>
      <Icon name="terminal" size={16} />
    </span>
  );
}
