import type { ChatMessage } from "./schema.js";
import type { Trajectory } from "./trajectory.js";

/** What every agent adapter receives for one call. */
export interface AgentInput {
  /** Full conversation so far, ending with the newest user message. */
  messages: ChatMessage[];
  /** Content of the newest user message, for agents that take a single prompt. */
  prompt: string;
  /** Free-form `input.context` from the case. */
  context: Record<string, unknown>;
  caseId: string;
  /** 0-based turn index for multi-turn cases. */
  turn: number;
  signal: AbortSignal;
}

/** Anything that turns an input into a normalized trajectory. */
export interface Agent {
  run(input: AgentInput): Promise<Trajectory>;
}
