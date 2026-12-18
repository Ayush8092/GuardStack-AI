import type { ClientAdapter, ClientId } from '../types.js';
import { chatgpt } from './chatgpt.js';
import { claudeCode } from './claude-code.js';
import { codex } from './codex.js';
import { copilot } from './copilot.js';
import { cursor } from './cursor.js';

export const ADAPTERS: Record<ClientId, ClientAdapter> = { 'claude-code': claudeCode, codex, cursor, copilot, chatgpt };
export const adapterOf = (id: ClientId): ClientAdapter => ADAPTERS[id];
