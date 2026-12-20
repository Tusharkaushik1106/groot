/**
 * Groot agent: the brain. See loop.ts for the state machine, language.ts for the action
 * language, prompt.ts for the system prompt and turn formatting.
 */
import type { CreateAgent } from '../../shared/types';
import { Agent } from './loop';

export const createAgent: CreateAgent = (deps) => new Agent(deps);

export { Agent } from './loop';
export { SYSTEM_PROMPT } from './prompt';
