/** Member IDs identify one enrollment of a Bot in a group. Worker identities authenticate delivery. */
export interface GroupMember {
  id: string;
  worker: string;
  bot: string;
  project: string;
  name: string;
}
export interface GroupInfo {
  id: string;
  name: string;
  lead: string;
  members: GroupMember[];
}
export type GroupKind = "message" | "task" | "note" | "decision" | "question" | "reply";
export type GroupState = "queued" | "running" | "stopping" | "completed" | "failed" | "interrupted" | "open";
export interface GroupPost {
  id: string;
  kind: GroupKind;
  text: string;
  target?: string;
  parent?: string;
  permit?: "allow" | "deny";
  file?: { hash: string; name: string; size: number };
}
export interface GroupEntry extends GroupPost {
  seq: number;
  at: number;
  author: string;
  authorName?: string;
  sourceSeq?: number;
  permission?: number;
  device: string;
  state: GroupState | null;
  sid: string | null;
}
export type GroupRequest =
  | { t: "group_list"; reqId: string }
  | { t: "group_create"; reqId: string; info: GroupInfo }
  | {
      t: "group_member";
      reqId: string;
      group: string;
      member: GroupMember;
      action: "add" | "remove" | "lead";
    }
  | {
      t: "group_bind";
      reqId: string;
      host: string;
      group: string;
      member: GroupMember;
      remove?: boolean;
    }
  | {
      t: "group_read";
      reqId: string;
      group: string;
      before?: number;
      search?: string;
    }
  | { t: "group_cancel"; reqId: string; group: string; job: string }
  | { t: "group_post"; reqId: string; group: string; post: GroupPost }
  | {
      t: "group_file";
      reqId: string;
      group: string;
      hash: string;
      offset: number;
      data?: string;
      size?: number;
    };
export type GroupResponse =
  | {
      t: "group_catalog";
      reqId: string;
      groups: { id: string; name: string; pending: number; revision: number }[];
    }
  | {
      t: "group_page";
      reqId: string;
      info: GroupInfo;
      entries: GroupEntry[];
      open: GroupEntry[];
      more: boolean;
    }
  | { t: "group_chunk"; reqId: string; data: string };
