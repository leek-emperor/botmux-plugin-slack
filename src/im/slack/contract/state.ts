import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { slackIdSchema } from '../config/config.js';
import { isSlackTs } from '../protocol/messages.js';

const slackTsSchema = z.string().refine(isSlackTs);
const absolutePath = z.string().min(1).max(8192).refine(isAbsolute).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
const relativePath = z.string().min(1).max(8192).refine(value =>
  !isAbsolute(value) && !value.split(/[\\/]/).includes('..') && !/[\u0000-\u001f\u007f]/.test(value));

export const slackWorkspaceSchema = z.object({
  configFile: absolutePath,
  coreHash: z.string().regex(/^[a-f0-9]{64}$/),
  root: absolutePath,
  relative: relativePath,
}).strict();
export type SlackWorkspace = z.infer<typeof slackWorkspaceSchema>;

export const slackManagementIntentSchema = z.discriminatedUnion('command', [
  z.object({
    command: z.enum(['grant', 'revoke']),
    userId: slackIdSchema,
    configFile: absolutePath,
    expectedRaw: z.string().max(1024 * 1024),
  }).strict(),
  z.object({
    command: z.literal('repo'),
    path: relativePath.optional(),
    configFile: absolutePath,
    expectedRaw: z.string().max(1024 * 1024),
    workspace: slackWorkspaceSchema,
  }).strict(),
]);
export type SlackManagementIntent = z.infer<typeof slackManagementIntentSchema>;

const targetSchema = z.object({
  chatType: z.enum(['direct', 'channel']),
  teamId: slackIdSchema,
  channelId: slackIdSchema,
  senderUserId: slackIdSchema,
  botUserId: slackIdSchema,
  replyThreadTs: slackTsSchema.optional(),
}).strict();

export const messageSchema = z.object({
  messageTs: slackTsSchema,
  channelId: slackIdSchema,
  userId: slackIdSchema,
  text: z.string().max(65536),
  msgType: z.enum(['text', 'unsupported']),
  threadTs: slackTsSchema.optional(),
  target: targetSchema,
}).strict();

const frozenRequest = z.object({
  source: z.object({
    type: z.literal('webhook'),
    connectorId: z.string(),
    requestId: z.string(),
  }).strict(),
  target: z.object({ kind: z.literal('turn'), sessionId: z.string().optional() }).strict(),
  envelope: z.object({
    format: z.literal('text'),
    sourceName: z.literal('Slack 对话'),
    trusted: z.literal(false),
    rawText: z.string(),
  }).strict(),
  instruction: z.string(),
  payloadTrusted: z.literal(true),
  presentation: z.object({ thinking: z.literal('hidden'), topicMessage: z.null() }).strict(),
  options: z.object({
    asyncReturnSessionId: z.literal(true),
    idempotencyKey: z.string().optional(),
    turnIdempotencyKey: z.string().optional(),
    connectorWorkingDirectory: absolutePath.optional(),
  }).strict(),
}).strict().refine(request => request.target.sessionId
  ? Boolean(request.options.turnIdempotencyKey) && !request.options.idempotencyKey && !request.options.connectorWorkingDirectory
  : Boolean(request.options.idempotencyKey) && !request.options.turnIdempotencyKey);

export const taskSchema = z.object({
  message: messageSchema,
  route: z.string(),
  kind: z.enum(['turn', 'reply', 'management']),
  phase: z.enum([
    'pending', 'applying', 'running', 'ready', 'sending', 'cancelling',
    'isolated', 'done', 'uncertain', 'revoked', 'failed',
  ]),
  failureReason: z.enum(['missing_scope_or_channel_access', 'auth_rejected', 'delivery_rejected']).optional(),
  request: frozenRequest.optional(),
  workspace: slackWorkspaceSchema.optional(),
  management: slackManagementIntentSchema.optional(),
  managementOutcome: z.enum(['applied', 'refused', 'uncertain']).optional(),
  sessionId: z.string().optional(),
  triggerId: z.string().optional(),
  dispatchAttempted: z.boolean().default(false),
  stopRequested: z.boolean().default(false),
  revoked: z.boolean().default(false),
  detached: z.boolean().default(false),
  parts: z.array(z.string()).default([]),
  nextPart: z.number().int().nonnegative().default(0),
  createdAt: z.number().finite(),
  completedAt: z.number().finite().optional(),
}).strict().superRefine((task, context) => {
  if (
    (task.kind === 'turn' && !task.request)
    || Boolean(task.sessionId) !== Boolean(task.triggerId)
    || (task.kind === 'management') !== Boolean(task.management)
    || (task.kind !== 'management' && task.managementOutcome !== undefined)
    || (task.phase === 'applying' && (task.kind !== 'management' || task.management?.command === 'repo'))
    || (task.kind !== 'turn' && (task.request !== undefined || task.workspace !== undefined || task.sessionId !== undefined))
    || (task.request?.options.connectorWorkingDirectory !== undefined && !task.workspace)
    || task.nextPart > task.parts.length
    || (['running', 'cancelling'].includes(task.phase) && !task.sessionId)
    || (task.phase === 'sending' && task.nextPart >= task.parts.length)
    || task.message.userId !== task.message.target.senderUserId
    || task.message.channelId !== task.message.target.channelId
  ) {
    context.addIssue({ code: 'custom', message: 'invalid task state' });
  }
});
export type SlackTask = z.infer<typeof taskSchema>;

export const stateSchema = z.object({
  version: z.literal(1),
  binding: z.string(),
  routes: z.record(z.string(), z.string()),
  repositories: z.record(z.string(), slackWorkspaceSchema).optional(),
  tasks: z.record(z.string().regex(/^[a-f0-9]{64}$/), taskSchema),
}).strict();
export type SlackState = z.infer<typeof stateSchema>;
