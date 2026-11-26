/**
 * Simulated users (DESIGN 20.5): a turn producer writes the next user message from the conversation so far, or ends
 * it with `null`. The case runner takes one as `user:` (after the case's own `prompt` / `turns`); in code,
 * `converse(agent, user)` runs the loop inside `trace()`. Every produced message is recorded as a `message` event
 * with `attributes.simulated: true`.
 *
 * LLM personas come from existing simulators: `openevalsUser` adapts an openevals simulated user
 * (`createLLMSimulatedUser` or a custom `({ trajectory, turnCounter }) => message`). For other simulators (Scenario's
 * user simulator agent, ADK), write a producer that asks them for the next message: the producer is the integration
 * point. A producer's own model calls run inside the case's record and replay scope but outside the agent's capture,
 * so they are recorded and replayed without counting toward the agent's model calls or budget.
 */
import { type Event, emit } from "@viewportai/core";
import type { WorldInstance } from "./world/world.js";

/** Most user turns in one simulated conversation (the case's own turns included). */
export const DEFAULT_MAX_TURNS = 10;

export interface ConversationMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** What a turn producer sees. */
export interface Conversation {
  /** Every message so far, oldest first; the agent's replies are `assistant` messages. */
  messages: ConversationMessage[];
  /** The agent's last reply, or null before the first turn. */
  lastReply: string | null;
  /** 0-based index of the turn being produced. */
  turn: number;
  caseId: string;
  /** The run's simulated worlds, to decide what a customer would say next. */
  worlds: Readonly<Record<string, WorldInstance<object>>>;
  /** State the producer keeps across its turns (persona memory, a scripted plan). */
  session: Record<string, unknown>;
}

/** `(conversation) => next user message | null`: a string, a `{ content }` message, or null (or undefined) to stop. */
export type UserTurn = (
  conversation: Conversation,
) => string | { content: unknown } | null | undefined | Promise<string | { content: unknown } | null | undefined>;

/** The event a produced user message is recorded as. */
export const simulatedMessage = (content: string): Event =>
  ({ type: "message", role: "user", content, attributes: { simulated: true } }) as Event;

const contentOf = (m: unknown): string | null => {
  if (m === null || m === undefined) return null;
  if (typeof m === "string") return m;
  const c = (m as { content?: unknown }).content;
  return c === null || c === undefined ? null : typeof c === "string" ? c : JSON.stringify(c);
};

/** Ask `user` for the next message: its content as a string, or null to stop. */
export async function nextMessage(user: UserTurn, conversation: Conversation): Promise<string | null> {
  return contentOf(await user(conversation));
}

/**
 * Alternate `user` and `agent` until the producer returns null or `maxTurns` user turns ran. `agent` takes the user
 * message and returns its reply. Use it inside `trace()`: each produced message is emitted as a simulated `message`
 * event, and the agent's events are captured as usual. Returns the conversation.
 */
export async function converse(
  agent: (message: string) => unknown,
  user: UserTurn,
  options: { maxTurns?: number; worlds?: Readonly<Record<string, WorldInstance<object>>>; caseId?: string } = {},
): Promise<Conversation> {
  const conversation: Conversation = {
    messages: [],
    lastReply: null,
    turn: 0,
    caseId: options.caseId ?? "",
    worlds: options.worlds ?? {},
    session: {},
  };
  const max = options.maxTurns ?? DEFAULT_MAX_TURNS;
  while (conversation.turn < max) {
    const text = await nextMessage(user, conversation);
    if (text === null) break;
    emit(simulatedMessage(text));
    conversation.messages.push({ role: "user", content: text });
    const reply = await agent(text);
    conversation.lastReply =
      typeof reply === "string" ? reply : reply === undefined || reply === null ? "" : String(reply);
    conversation.messages.push({ role: "assistant", content: conversation.lastReply });
    conversation.turn++;
  }
  return conversation;
}

/** An openevals simulated user's call shape (`createLLMSimulatedUser(...)` or a custom one). */
export type OpenevalsUser = (params: {
  trajectory: Array<{ role: string; content: string }>;
  turnCounter: number;
}) => unknown;

/**
 * An openevals simulated user as a turn producer: `createLLMSimulatedUser({ system, model })` or a custom
 * `({ trajectory, turnCounter }) => ({ role: "user", content })`. Stop with `maxTurns` (or a producer of your own that
 * wraps this one).
 */
export function openevalsUser(user: OpenevalsUser): UserTurn {
  return async (conversation) =>
    contentOf(
      await user({
        trajectory: conversation.messages.map((m) => ({ role: m.role, content: m.content })),
        turnCounter: conversation.turn,
      }),
    );
}
