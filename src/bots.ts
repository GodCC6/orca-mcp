import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ToolError } from './execution.js';
import { checkNoNul, environmentSchema, Orca, sessionIdSchema } from './orca.js';

export const botRequestId = z.uuid();
export const botOutput = z.object({
  id: z.string(), name: z.string(), agent: z.string(), paused: z.boolean(), local: z.boolean(), server: z.string().optional(),
});
const roster = z.object({ bots: z.array(botOutput.omit({ server: true, local: true }).extend({
  server: z.object({ name: z.string() }).nullish(),
})) });

export async function listBots(orca: Orca, signal: AbortSignal) {
  const { bots } = await orca.call(['bot', 'list'], roster, { signal });
  return bots.map(bot => ({ ...bot, local: bot.server == null, server: bot.server?.name }));
}

type ResolvedBot = {
  bot: z.infer<typeof botOutput>;
  environment: string;
};

async function resolveBot(orca: Orca, rawTarget: string, requestedEnvironment: string | undefined, signal: AbortSignal): Promise<ResolvedBot> {
  const target = checkNoNul(rawTarget).trim();
  if (!target) throw new ToolError('invalid_input', 'A Bot ID or name is required.');
  const requestedEnv = requestedEnvironment ? environmentSchema.parse(requestedEnvironment) : undefined;
  const bots = await listBots(orca, signal);
  const scopedBots = requestedEnv
    ? bots.filter(item => requestedEnv === 'local' ? item.local : item.server === requestedEnv)
    : bots;
  let bot = scopedBots.find(item => item.id === target);
  if (!bot) {
    const lower = target.toLowerCase();
    const byName = scopedBots.filter(item => item.name.toLowerCase() === lower);
    if (byName.length > 1) throw new ToolError('bot_ambiguous', 'Multiple Bots match "' + target + '". Pass the Bot ID or environment from orca_bots.');
    bot = byName[0];
  }
  if (!bot) throw new ToolError('bot_out_of_scope', 'Select a Bot ID or name from orca_bots.');
  const environment = bot.local ? 'local' : bot.server;
  if (!environment) throw new ToolError('bot_out_of_scope', 'Could not determine the paired host for Bot "' + bot.name + '".');
  return { bot, environment };
}

export const botInspectView = z.enum(['chats', 'work', 'items']);
export const botInspectOutput = z.object({
  bot: botOutput,
  environment: environmentSchema,
  view: botInspectView,
  data: z.json(),
});

export async function inspectBot(
  orca: Orca,
  input: { botId: string; view: z.infer<typeof botInspectView>; all?: boolean; environment?: string },
  signal: AbortSignal,
) {
  const { bot, environment } = await resolveBot(orca, input.botId, input.environment, signal);
  const args = input.view === 'chats'
    ? ['bot', 'chats', '--bot=' + bot.name, ...(input.all ? ['--all'] : [])]
    : input.view === 'work'
      ? ['bot', 'work', 'list', '--bot=' + bot.name]
      : ['bot', 'item', 'list', '--bot=' + bot.name];
  const data = await orca.call(args, z.json(), { signal, environment, timeoutMs: 10_000 });
  return { bot, environment, view: input.view, data };
}

const intentSchema = z.object({
  digest: z.string(),
  subject: z.string(),
  chatId: sessionIdSchema,
  environment: environmentSchema.default('local'),
});
const receiptSchema = z.object({
  chatId: sessionIdSchema,
  agentRequestId: z.string().optional(),
  environment: environmentSchema.default('local'),
});
const replySchema = z.object({ text: z.string() });
const agentSessionSchema = z.object({
  orcaSessionId: z.string().nullish(),
  kind: z.string(),
  state: z.string().nullish(),
  title: z.string().nullish(),
});
const botChatEntrySchema = z.object({
  id: z.string().optional(),
  chatId: z.string().optional(),
  orcaSessionId: z.string().optional(),
  kind: z.string().optional(),
  home: z.boolean().optional(),
  closed: z.boolean().optional(),
  state: z.string().nullish(),
});
const botChatsResponseSchema = z.union([
  z.object({ chats: z.array(botChatEntrySchema) }),
  z.array(botChatEntrySchema),
]);
const agentSendResponseSchema = z.object({
  status: z.string().optional(),
  receipt: z.object({
    orcaSessionId: z.string().optional(),
    requestId: z.string().optional(),
  }).optional(),
  mutation: z.object({
    requestId: z.string().optional(),
  }).optional(),
});
const agentWaitSchema = z.object({
  status: z.string().optional(),
  outcome: z.string().nullish(),
});
const historySchema = z.object({
  orcaSessionId: z.string(), state: z.string().nullish(),
  entries: z.array(z.object({
    kind: z.string(), role: z.string().optional(), text: z.string().optional(), pending: z.boolean().optional(),
  })),
});

type Receipt = z.infer<typeof receiptSchema>;
type Intent = z.infer<typeof intentSchema>;
type RecordKind = 'intent' | 'receipt' | 'reply';

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

function normalizeSessionId(raw: string): string {
  const stripped = raw.startsWith('chat:') ? raw.slice('chat:'.length) : raw;
  const prefixed = stripped.startsWith('orca_session_id:') ? stripped : 'orca_session_id:' + stripped;
  return sessionIdSchema.parse(prefixed);
}

function tryNormalizeSessionId(raw: string | undefined): string | undefined {
  if (!raw || raw.includes('bot-group-member-')) return undefined;
  try {
    return normalizeSessionId(raw);
  } catch {
    return undefined;
  }
}

export const botProgress = z.object({
  requestId: botRequestId,
  state: z.enum(['accepted', 'replied', 'needs_you', 'timeout', 'delivery_unknown']),
  messageId: z.string().optional(), chatId: sessionIdSchema.optional(),
  environment: environmentSchema.optional(), text: z.string().optional(),
});

function progress(requestId: string, state: z.infer<typeof botProgress>['state'], receipt?: Receipt, text?: string) {
  return {
    requestId, state, messageId: receipt?.agentRequestId, chatId: receipt?.chatId,
    environment: receipt?.environment, text,
  };
}

export class BotRequests {
  constructor(private readonly orca: Orca, private readonly dir: string) {}

  private path(id: string, kind: RecordKind) {
    return join(this.dir, botRequestId.parse(id) + '.' + kind + '.json');
  }

  private async read<T>(id: string, kind: RecordKind, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      return schema.parse(JSON.parse(await readFile(this.path(id, kind), 'utf8')));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw new ToolError('invalid_state', 'The local Bot request record could not be read.');
    }
  }

  private async save(id: string, kind: RecordKind, value: unknown): Promise<boolean> {
    const file = this.path(id, kind);
    const temporary = file + '.' + randomUUID() + '.tmp';
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    try {
      await link(temporary, file);
      return true;
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return false;
      throw error;
    } finally {
      await unlink(temporary);
    }
  }

  private async remove(id: string, kind: RecordKind) {
    try {
      await unlink(this.path(id, kind));
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }

  private async resolveChatId(botName: string, requestedChatId: string | undefined, environment: string, signal: AbortSignal): Promise<string> {
    if (requestedChatId) return normalizeSessionId(requestedChatId);
    try {
      const raw = await this.orca.call(['bot', 'chats', '--bot=' + botName], botChatsResponseSchema, { signal, environment });
      const chats = Array.isArray(raw) ? raw : raw.chats;
      const openChats = chats.filter(chat => chat.closed !== true);
      const isHome = (chat: z.infer<typeof botChatEntrySchema>) => chat.home === true || chat.kind === 'home';
      const preferred = openChats.find(chat => isHome(chat) && tryNormalizeSessionId(chat.id ?? chat.chatId ?? chat.orcaSessionId))
        ?? openChats.find(chat => tryNormalizeSessionId(chat.id ?? chat.chatId ?? chat.orcaSessionId));
      const resolved = tryNormalizeSessionId(preferred?.id ?? preferred?.chatId ?? preferred?.orcaSessionId);
      if (resolved) return resolved;
    } catch (error) {
      if (signal.aborted) throw error;
    }

    const { agents } = await this.orca.call(['agent', 'list'], z.object({ agents: z.array(agentSessionSchema) }), { signal, environment });
    const candidates = agents.filter(session => session.kind === 'chat' && session.title === botName && session.orcaSessionId);
    const preferred = candidates.find(session => session.state === 'done' || session.state === 'idle') ?? candidates[0];
    if (!preferred?.orcaSessionId) {
      throw new ToolError('bot_chat_not_found', 'No open chat session was found for Bot "' + botName + '" on "' + environment + '". Open the Bot in Orca or pass chatId.');
    }
    return normalizeSessionId(preferred.orcaSessionId);
  }

  async send(input: { botId: string; subject?: string; message: string; chatId?: string; environment?: string; requestId?: string; waitMs?: number }, signal: AbortSignal) {
    const id = input.requestId ?? randomUUID();
    const targetBot = checkNoNul(input.botId).trim();
    const subject = checkNoNul(input.subject ?? 'Message').trim() || 'Message';
    const message = checkNoNul(input.message);
    if (!targetBot || !message.trim()) throw new ToolError('invalid_input', 'The botId and message cannot be blank.');
    const requestedEnv = input.environment ? environmentSchema.parse(input.environment) : undefined;
    const digest = createHash('sha256').update(JSON.stringify([targetBot, requestedEnv ?? null, input.chatId ?? null, subject, message])).digest('hex');
    const taggedSubject = subject + ' [MCP ' + id + ']';
    const initial = await this.read(id, 'intent', intentSchema);
    if (initial) {
      const prev = await this.previousSend(id, digest, initial);
      if (input.waitMs && input.waitMs > 0 && prev.state === 'accepted') {
        return await this.wait(id, input.waitMs, signal);
      }
      return prev;
    }

    const { bot, environment } = await resolveBot(this.orca, targetBot, requestedEnv, signal);
    if (bot.paused) throw new ToolError('bot_paused', 'Resume the Bot in Orca before sending.');

    const chatId = await this.resolveChatId(bot.name, input.chatId, environment, signal);
    if (!await this.save(id, 'intent', { digest, subject: taggedSubject, chatId, environment })) {
      const existing = await this.read(id, 'intent', intentSchema);
      if (!existing) throw new ToolError('invalid_state', 'The local Bot request record disappeared.');
      return await this.previousSend(id, digest, existing);
    }

    const formattedText = 'Subject: ' + taggedSubject + '\n\n' + message;
    try {
      const response = await this.orca.call([
        'agent', 'send', '--id=' + chatId, '--text=' + formattedText,
      ], agentSendResponseSchema, { signal, environment, timeoutMs: 12_000 });
      const resolvedChatId = response.receipt?.orcaSessionId ? normalizeSessionId(response.receipt.orcaSessionId) : chatId;
      const agentRequestId = response.mutation?.requestId ?? response.receipt?.requestId;
      const receipt: Receipt = { chatId: resolvedChatId, agentRequestId, environment };
      await this.save(id, 'receipt', receipt);
      if (input.waitMs && input.waitMs > 0) {
        return await this.wait(id, input.waitMs, signal);
      }
      return progress(id, 'accepted', receipt);
    } catch (error) {
      if (signal.aborted || !(error instanceof ToolError)) throw error;
      const uncertain = error.code === 'timeout' || error.code === 'orca_output_truncated' || error.code === 'invalid_orca_json';
      if (!uncertain) {
        await this.remove(id, 'intent');
        throw error;
      }
      return progress(id, 'delivery_unknown', { chatId, environment }, error.message);
    }
  }

  private async previousSend(id: string, digest: string, initial: Intent) {
    if (initial.digest !== digest) throw new ToolError('request_conflict', 'This request ID belongs to different input.');
    const receipt = await this.read(id, 'receipt', receiptSchema);
    return receipt ? progress(id, 'accepted', receipt) : progress(id, 'delivery_unknown', { chatId: initial.chatId, environment: initial.environment });
  }

  async wait(id: string, waitMs: number, signal: AbortSignal) {
    const deadline = performance.now() + waitMs;
    const initial = await this.read(id, 'intent', intentSchema);
    if (!initial) throw new ToolError('request_not_found', 'This Bot request was not created by this MCP Server.');
    let receipt = await this.read(id, 'receipt', receiptSchema);
    if (receipt) {
      const cached = await this.read(id, 'reply', replySchema);
      if (cached) return progress(id, 'replied', receipt, cached.text);
    }
    const targetReceipt: Receipt = receipt ?? { chatId: initial.chatId, environment: initial.environment };

    while (!signal.aborted && performance.now() < deadline) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      try {
        let waitDone = false;
        if (targetReceipt.agentRequestId) {
          const waitSec = Math.max(1, Math.min(5, Math.ceil(remaining / 1_000)));
          const waited = await this.orca.call(
            ['agent', 'wait', targetReceipt.agentRequestId, '--timeout=' + waitSec],
            agentWaitSchema,
            { signal, environment: targetReceipt.environment, timeoutMs: (waitSec + 4) * 1_000, exitCodes: [0, 1, 2] },
          );
          waitDone = waited.status === 'done';
        }
        const action = await this.observe(targetReceipt, initial.subject, waitDone, deadline, signal);
        if (action) {
          if (!receipt) {
            receipt = targetReceipt;
            await this.save(id, 'receipt', receipt);
          }
          if (action.state === 'needs_you') return progress(id, action.state, receipt, action.text);
          if (action.state === 'replied') {
            if (await this.save(id, 'reply', { text: action.text })) return progress(id, action.state, receipt, action.text);
            const saved = await this.read(id, 'reply', replySchema);
            if (saved) return progress(id, 'replied', receipt, saved.text);
          }
        }
      } catch (error) {
        if (!hasCode(error, 'timeout') || signal.aborted) throw error;
      }
      const pause = Math.min(targetReceipt.agentRequestId ? 300 : 1_000, deadline - performance.now());
      if (pause > 0) {
        try {
          await delay(pause, undefined, { signal });
        } catch {
          if (signal.aborted) throw new ToolError('cancelled', 'The request was cancelled.');
          throw new ToolError('internal_error', 'The wait timer failed.');
        }
      }
    }
    if (signal.aborted) throw new ToolError('cancelled', 'The request was cancelled.');
    return progress(id, receipt ? 'timeout' : 'delivery_unknown', targetReceipt);
  }

  private async observe(receipt: Receipt, subject: string, waitDone: boolean, deadline: number, signal: AbortSignal) {
    const timeoutMs = Math.min(5_000, Math.max(1, Math.ceil(deadline - performance.now())));
    const history = await this.orca.call(['agent', 'read', receipt.chatId, '--limit=80'], historySchema, {
      signal, environment: receipt.environment, timeoutMs,
    });
    if (normalizeSessionId(history.orcaSessionId) !== receipt.chatId) {
      throw new ToolError('invalid_orca_response', 'Orca returned a different chat.');
    }
    const incoming = history.entries.findLastIndex(entry => entry.kind === 'message' && entry.role === 'user'
      && entry.text?.split('\n').includes('Subject: ' + subject));
    if (incoming === -1) return undefined;
    const after = history.entries.slice(incoming + 1);
    const nextUser = after.findIndex(entry => entry.kind === 'message' && entry.role === 'user');
    const turn = nextUser === -1 ? after : after.slice(0, nextUser);
    const pending = turn.find(entry => ['question', 'permission', 'approval'].includes(entry.kind) && entry.pending === true);
    if (pending) return { state: 'needs_you' as const, text: pending.text ?? 'Open the Bot chat in Orca to respond.' };
    if (!waitDone && history.state !== 'done' && nextUser === -1) return undefined;
    const answer = turn.findLast(entry => entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim());
    if (answer?.text) return { state: 'replied' as const, text: answer.text };
    return undefined;
  }
}
