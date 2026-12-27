export const dynamic = 'force-dynamic';

// File: src/app/api/chat/route.ts
/**
 * Chat API Route Handler
 * POST /api/chat — Accepts a user message, streams an AI response via SSE.
 * Validates input with Zod, delegates to chat service, and maps errors to HTTP status codes.
 * (Why: thin route handler keeps business logic in the chat service module)
 */

import { NextRequest } from 'next/server';
import { chatInputSchema } from '@/modules/shared/validation';
import { handleChatMessage } from '@/modules/chat';
import { listDocuments, retrieveAndRerank, formatRagContext, formatCitations } from '@/modules/rag';
import { logger } from '@/modules/shared/logger';

// Handle incoming chat messages and return a streaming AI response
// Validates the request body, delegates to the chat service, and returns SSE stream
// @param req - Next.js request containing { conversationId, message }
// @returns - SSE data stream response or JSON error
export async function POST(req: NextRequest) {
  try {
    // Parse and validate the request body against the chat input schema
    // (Why: validates at the system boundary before any business logic runs)
    const body = await req.json();

    // The Vercel AI SDK useChat hook sends `messages` (array) rather than a single
    // `message` string. Extract the last user message content so both the browser SDK
    // and direct API calls (curl / tests) are handled by the same schema.
    const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
    const messageText: unknown = body.message ?? last?.content ??
      (Array.isArray(last?.parts)
        ? last.parts.map((part: { type?: string; text?: string }) =>
            part?.type === 'text' && typeof part.text === 'string' ? part.text : ''
          ).join('')
        : undefined);

    const parsed = chatInputSchema.safeParse({
      conversationId: body.conversationId,
      message: messageText,
      // F004: pass documentIds through for validation (optional field)
      documentIds: body.documentIds,
    });

    if (!parsed.success) {
      return Response.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    // T057: parse validated string[] → number[] (empty array treated as "no filter")
    const documentIds: number[] | undefined =
      parsed.data.documentIds && parsed.data.documentIds.length > 0
        ? parsed.data.documentIds.map(Number)
        : undefined;

    // Build RAG context and collect citations if any ready documents exist (FR-017: skip gracefully when none)
    let ragContext: string | undefined;
    let citations: ReturnType<typeof formatCitations> | undefined;
    try {
      const docs = await listDocuments();
      const hasReady = docs.some((d) => d.status === 'ready');
      if (hasReady) {
        // T058: pass documentIds filter to retrieveAndRerank
        const chunks = await retrieveAndRerank(parsed.data.conversationId, parsed.data.message, documentIds);
        ragContext = formatRagContext(chunks) ?? undefined;
        if (chunks.length > 0) {
          // F004 (T068): build badgeMap so formatCitations can include badge colours in each citation
          const badgeMap = new Map<number, string>(
            docs
              .filter((d) => d.badgeColour)
              .map((d) => [d.id, d.badgeColour] as [number, string]),
          );
          citations = formatCitations(chunks, badgeMap);
        }
      }
    } catch (ragErr) {
      // Ollama unreachable or other retrieval error — proceed without RAG context
      // (Why: chat must never fail due to an optional RAG step)
      logger.warn('RAG retrieval skipped', { error: String(ragErr) });
    }

    // Delegate to chat service which handles DB operations, context window, and LLM streaming
    const result = await handleChatMessage({ ...parsed.data, ragContext });

    return result.toUIMessageStreamResponse({
      messageMetadata: ({ part }) => part.type === 'start' && citations
        ? { citations }
        : undefined,
    });
  } catch (err) {
    // Map known error messages to appropriate HTTP status codes
    // (Why: provides meaningful error responses instead of generic 500s)
    const message = err instanceof Error ? err.message : 'Unknown error';

    if (message === 'Conversation not found') {
      return Response.json({ error: 'Conversation not found' }, { status: 404 });
    }

    if (message.startsWith('AI service unavailable')) {
      logger.error('Provider error', { error: message });
      return Response.json(
        { error: 'AI service unavailable', provider: message.split(': ')[1] },
        { status: 500 }
      );
    }

    // Catch-all for unexpected errors — log details but don't expose internals
    logger.error('Chat API error', { error: message });
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
