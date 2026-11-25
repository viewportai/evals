/**
 * `crm`: contacts and deals.
 *
 * ```ts
 * interface CrmState {
 *   contacts: Record<string, Contact>;  // keyed by id, "C-1"
 *   deals: Record<string, Deal>;        // keyed by id, "D-1"
 * }
 * Contact = { id, name, email, company: string | null, tags: string[], notes: string[] }
 * Deal    = { id, contact_id, title, amount: number, stage: "lead" | "qualified" | "proposal" | "won" | "lost" }
 * ```
 *
 * Emails are unique, compared case-insensitively. A won or lost deal is closed and cannot move. New ids are
 * `C-<n>` / `D-<n>`, the first free number from the count plus one.
 */
import { defineWorld, WorldError } from "../world/world.js";
import { checkEmail, containsFolded, need, nextId, put, sameFolded, sortedById } from "./util.js";

export interface Contact {
  id: string;
  name: string;
  email: string;
  company: string | null;
  tags: string[];
  notes: string[];
}

export type DealStage = "lead" | "qualified" | "proposal" | "won" | "lost";

export interface Deal {
  id: string;
  contact_id: string;
  title: string;
  amount: number;
  stage: DealStage;
}

export interface CrmState {
  contacts: Record<string, Contact>;
  deals: Record<string, Deal>;
}

const STAGES = ["lead", "qualified", "proposal", "won", "lost"] as const;
const id = { type: "string", minLength: 1 } as const;
const text = { type: "string", minLength: 1 } as const;

function emailTaken(state: CrmState, email: string, except?: string): void {
  const clash = sortedById(state.contacts).find((c) => c.id !== except && sameFolded(c.email, email));
  if (clash) throw new WorldError("conflict", `${clash.id} already uses ${email}`);
}

const summary = (c: Contact) => ({ id: c.id, name: c.name, email: c.email, company: c.company });

export const crm = defineWorld<CrmState>({
  name: "crm",
  description: "A small CRM: contacts with tags and notes, and deals that move through stages.",
  state: { contacts: {}, deals: {} },
})
  .tool(
    "find_contacts",
    {
      description:
        "Search contacts by name, email or company (case-insensitive substring). Returns summaries sorted by id.",
      input_schema: {
        type: "object",
        properties: { query: text },
        required: ["query"],
        additionalProperties: false,
      },
    },
    (state, { query }) => ({
      contacts: sortedById(state.contacts)
        .filter(
          (c) => containsFolded(c.name, query) || containsFolded(c.email, query) || containsFolded(c.company, query),
        )
        .map(summary),
    }),
  )
  .tool(
    "get_contact",
    {
      description: "Get one contact with its tags, notes and deals.",
      input_schema: {
        type: "object",
        properties: { contact_id: id },
        required: ["contact_id"],
        additionalProperties: false,
      },
    },
    (state, { contact_id }) => {
      const c = need(state.contacts, contact_id, "contact");
      return { ...c, deals: sortedById(state.deals).filter((d) => d.contact_id === c.id) };
    },
  )
  .tool(
    "create_contact",
    {
      description: "Create a contact. Emails are unique.",
      input_schema: {
        type: "object",
        properties: { name: text, email: text, company: text },
        required: ["name", "email"],
        additionalProperties: false,
      },
    },
    (state, { name, email, company }) => {
      checkEmail(email, "email");
      emailTaken(state, email);
      const c: Contact = {
        id: nextId("C-", state.contacts),
        name,
        email,
        company: company ?? null,
        tags: [],
        notes: [],
      };
      put(state.contacts, c.id, c);
      return c;
    },
  )
  .tool(
    "update_contact",
    {
      description: "Change a contact's name, email, company or tags (tags replace the whole list).",
      input_schema: {
        type: "object",
        properties: {
          contact_id: id,
          name: text,
          email: text,
          company: { type: ["string", "null"] },
          tags: { type: "array", items: text },
        },
        required: ["contact_id"],
        additionalProperties: false,
      },
    },
    (state, { contact_id, name, email, company, tags }) => {
      const c = need(state.contacts, contact_id, "contact");
      if (name === undefined && email === undefined && company === undefined && tags === undefined)
        throw new WorldError("invalid_argument", "nothing to update: give name, email, company or tags");
      if (email !== undefined) {
        checkEmail(email, "email");
        emailTaken(state, email, c.id);
        c.email = email;
      }
      if (name !== undefined) c.name = name;
      if (company !== undefined) c.company = company as string | null; // the schema allows only these
      if (tags !== undefined) c.tags = [...new Set(tags)];
      return c;
    },
  )
  .tool(
    "add_note",
    {
      description: "Append a note to a contact.",
      input_schema: {
        type: "object",
        properties: { contact_id: id, text },
        required: ["contact_id", "text"],
        additionalProperties: false,
      },
    },
    (state, { contact_id, text: note }) => {
      const c = need(state.contacts, contact_id, "contact");
      c.notes.push(note);
      return { contact_id: c.id, notes: c.notes.length };
    },
  )
  .tool(
    "create_deal",
    {
      description: "Open a deal for a contact. New deals start at stage lead.",
      input_schema: {
        type: "object",
        properties: { contact_id: id, title: text, amount: { type: "number", minimum: 0 } },
        required: ["contact_id", "title", "amount"],
        additionalProperties: false,
      },
    },
    (state, { contact_id, title, amount }) => {
      need(state.contacts, contact_id, "contact");
      const d: Deal = { id: nextId("D-", state.deals), contact_id, title, amount, stage: "lead" };
      put(state.deals, d.id, d);
      return d;
    },
  )
  .tool(
    "update_deal",
    {
      description: "Move a deal to another stage. Won and lost deals are closed.",
      input_schema: {
        type: "object",
        properties: { deal_id: id, stage: { enum: STAGES } },
        required: ["deal_id", "stage"],
        additionalProperties: false,
      },
    },
    (state, { deal_id, stage }) => {
      const d = need(state.deals, deal_id, "deal");
      if (d.stage === "won" || d.stage === "lost")
        throw new WorldError("invalid_state", `deal ${d.id} is closed (${d.stage})`);
      d.stage = stage;
      return d;
    },
  );
