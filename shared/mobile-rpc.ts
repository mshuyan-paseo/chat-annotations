import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';
const scopeSchema = z.object({ serverId: z.string().min(1), workspaceId: z.string().min(1), agentId: z.string().min(1) });
const anchorSchema = z.object({ messageId: z.string().min(1), rowId: z.string(), start: z.number().int().nonnegative(), end: z.number().int().positive(), quote: z.string().min(1), prefix: z.string(), suffix: z.string() });
/**
 * Mobile drafts persist on the connected host. Sending itself goes through the
 * official composer attachment, so the v0.1.x begin/finish batch ops are gone;
 * `clear` mirrors an external attachment removal or Paseo's post-send cleanup.
 */
const requestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('read'), scope: scopeSchema }),
  z.object({ op: z.literal('add'), scope: scopeSchema, anchor: anchorSchema, question: z.string().min(1) }),
  z.object({ op: z.literal('update'), scope: scopeSchema, id: z.string(), revision: z.number().int(), question: z.string().min(1) }),
  z.object({ op: z.literal('remove'), scope: scopeSchema, id: z.string(), revision: z.number().int() }),
  z.object({ op: z.literal('clear'), scope: scopeSchema }),
]);
export type MobileRequest = z.infer<typeof requestSchema>;
export const mobileStateRpc = defineRpc({ name: 'mobile.annotations.state', input: requestSchema, output: z.object({ raw: z.string() }) });
