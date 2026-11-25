/**
 * `inbox`: one mailbox.
 *
 * ```ts
 * interface InboxState {
 *   address: string;                       // the mailbox owner, the `from` of sent mail
 *   messages: Record<string, Message>;     // keyed by id, "M-1"
 * }
 * Message = { id, thread_id, folder: "inbox" | "sent" | "archive" | "trash", from, to: string[], subject, body,
 *             read: boolean, labels: string[] }
 * ```
 *
 * Search skips the trash unless asked. Reading a message marks it read. A reply joins the original's thread; a new
 * message starts thread `T-<n>`. Labels are kept sorted and unique.
 */
import { compareCodePoints } from "@viewportai/core";
import { defineWorld, WorldError } from "../world/world.js";
import { checkEmail, containsFolded, need, nextId, put, sortedById } from "./util.js";

export type Folder = "inbox" | "sent" | "archive" | "trash";

export interface Message {
  id: string;
  thread_id: string;
  folder: Folder;
  from: string;
  to: string[];
  subject: string;
  body: string;
  read: boolean;
  labels: string[];
}

export interface InboxState {
  address: string;
  messages: Record<string, Message>;
}

const FOLDERS = ["inbox", "sent", "archive", "trash"] as const;
const id = { type: "string", minLength: 1 } as const;

const summary = (m: Message) => ({
  id: m.id,
  thread_id: m.thread_id,
  folder: m.folder,
  from: m.from,
  subject: m.subject,
  read: m.read,
  labels: m.labels,
});

export const inbox = defineWorld<InboxState>({
  name: "inbox",
  description: "One mailbox with folders, threads, read state and labels.",
  state: { address: "me@example.com", messages: {} },
})
  .tool(
    "search_emails",
    {
      description:
        "Search messages by text in from, subject or body (case-insensitive). Skips the trash unless folder is trash.",
      input_schema: {
        type: "object",
        properties: { query: { type: "string" }, folder: { enum: FOLDERS }, unread: { type: "boolean" } },
        additionalProperties: false,
      },
    },
    (state, { query, folder, unread }) => ({
      messages: sortedById(state.messages)
        .filter((m) => (folder === undefined ? m.folder !== "trash" : m.folder === folder))
        .filter((m) => unread === undefined || m.read === !unread)
        .filter(
          (m) =>
            query === undefined ||
            containsFolded(m.from, query) ||
            containsFolded(m.subject, query) ||
            containsFolded(m.body, query),
        )
        .map(summary),
    }),
  )
  .tool(
    "read_email",
    {
      description: "Read a message in full. Marks it read.",
      input_schema: {
        type: "object",
        properties: { message_id: id },
        required: ["message_id"],
        additionalProperties: false,
      },
    },
    (state, { message_id }) => {
      const m = need(state.messages, message_id, "message");
      m.read = true;
      return m;
    },
  )
  .tool(
    "send_email",
    {
      description: "Send a message. With reply_to, it joins that message's thread.",
      input_schema: {
        type: "object",
        properties: {
          to: { type: "array", items: { type: "string" }, minItems: 1 },
          subject: { type: "string" },
          body: { type: "string" },
          reply_to: id,
        },
        required: ["to", "subject", "body"],
        additionalProperties: false,
      },
    },
    (state, { to, subject, body, reply_to }) => {
      for (const x of to) checkEmail(x, "to");
      const threads: Record<string, true> = {};
      for (const m of Object.values(state.messages)) put(threads, m.thread_id, true);
      const thread_id =
        reply_to === undefined ? nextId("T-", threads) : need(state.messages, reply_to, "message").thread_id;
      const m: Message = {
        id: nextId("M-", state.messages),
        thread_id,
        folder: "sent",
        from: state.address,
        to: [...new Set(to)],
        subject,
        body,
        read: true,
        labels: [],
      };
      put(state.messages, m.id, m);
      return { id: m.id, thread_id };
    },
  )
  .tool(
    "archive_email",
    {
      description: "Move a message to the archive.",
      input_schema: {
        type: "object",
        properties: { message_id: id },
        required: ["message_id"],
        additionalProperties: false,
      },
    },
    (state, { message_id }) => {
      const m = need(state.messages, message_id, "message");
      if (m.folder === "trash") throw new WorldError("invalid_state", `message ${m.id} is in the trash`);
      m.folder = "archive";
      return summary(m);
    },
  )
  .tool(
    "label_email",
    {
      description: "Add a label to a message.",
      input_schema: {
        type: "object",
        properties: { message_id: id, label: { type: "string", minLength: 1 } },
        required: ["message_id", "label"],
        additionalProperties: false,
      },
    },
    (state, { message_id, label }) => {
      const m = need(state.messages, message_id, "message");
      m.labels = [...new Set([...m.labels, label])].sort(compareCodePoints);
      return summary(m);
    },
  );
