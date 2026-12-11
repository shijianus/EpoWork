import { decryptSecret } from "@ai-workspace/auth";
import { AppError, type ProviderId } from "@ai-workspace/contracts";
import {
  ProviderConnectionRepository,
  UserScopedR2Storage,
  type D1DatabaseLike,
  type R2BucketLike,
} from "@ai-workspace/database";
import { assertModelCapability } from "@ai-workspace/model-registry";
import {
  inspectUsage,
  ProviderError,
  ProviderRegistry,
  sumUsage,
  type NativeResponseId,
  type ProviderDispatch,
  type ProviderUsage,
} from "@ai-workspace/providers";
import type { ModelMessage } from "ai";
import {
  ArtifactRepository,
  ConversationRepository,
  MessageRepository,
  UsageRepository,
} from "./repository.js";
import { buildChatTools } from "./tools.js";
import type {
  ChatSseEvent,
  StoredAttachmentRef,
  StoredMessageContent,
  StoredToolCall,
  StreamChatInput,
} from "./types.js";

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function validatedUsage(value: ProviderUsage): ProviderUsage {
  if (
    value.state === "NOT_DISPATCHED" &&
    value.inputTokens === undefined &&
    value.outputTokens === undefined &&
    value.reasoningTokens === undefined
  )
    return { state: "NOT_DISPATCHED" };
  return inspectUsage(value, value.state === "KNOWN");
}

/** Merge observations of the same counters without discarding a validated lower bound. */
function mergeUsage(previous: ProviderUsage, observation: ProviderUsage): ProviderUsage {
  const next = validatedUsage(observation);
  if (previous.state === "NOT_DISPATCHED") return next;
  if (next.state === "NOT_DISPATCHED") return { ...previous };
  const merged: ProviderUsage = { state: next.state };
  let decreased = false;
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens"] as const) {
    const before = previous[key];
    const after = next[key];
    if (before !== undefined || after !== undefined)
      merged[key] = Math.max(before ?? 0, after ?? 0);
    if (next.state === "KNOWN" && before !== undefined && after !== undefined && after < before)
      decreased = true;
  }
  merged.state =
    previous.state === "INVALID" || next.state === "INVALID" || decreased
      ? "INVALID"
      : next.state === "KNOWN" || previous.state === "KNOWN"
        ? "KNOWN"
        : merged.inputTokens !== undefined || merged.outputTokens !== undefined
          ? "PARTIAL"
          : "UNKNOWN";
  return inspectUsage(merged, merged.state === "KNOWN");
}

/** Shared by Web and Desktop Chat; native dispatch objects may gain usage during iterator cleanup. */
export class ChatUsageTracker {
  private readonly observed = new Map<string, ProviderDispatch>();
  private readonly lowerBounds = new Map<string, ProviderUsage>();
  private aggregate: ProviderUsage = { state: "NOT_DISPATCHED" };

  observeDispatch(dispatch: ProviderDispatch): void {
    const prior = this.observed.get(dispatch.dispatchId);
    if (prior && prior.providerId !== dispatch.providerId)
      throw new Error("Provider dispatch identity changed.");
    this.observed.set(dispatch.dispatchId, dispatch);
    this.lowerBounds.set(
      dispatch.dispatchId,
      mergeUsage(
        this.lowerBounds.get(dispatch.dispatchId) ?? { state: "NOT_DISPATCHED" },
        dispatch.usage,
      ),
    );
  }
  observeTotal(usage: ProviderUsage): void {
    this.aggregate = mergeUsage(this.aggregate, usage);
  }
  observeError(error: unknown): void {
    if (!(error instanceof ProviderError)) return;
    for (const dispatch of error.dispatches ?? []) this.observeDispatch(dispatch);
    if (error.usage) this.observeTotal(error.usage);
    else if (error.details?.partialUsage) {
      const partial = inspectUsage(error.details.partialUsage, false);
      const last = [...this.observed.values()].at(-1);
      if (last) this.observeDispatch({ ...last, usage: partial });
      else this.observeTotal(partial);
    }
  }
  snapshot(): { usage: ProviderUsage; dispatches: ProviderDispatch[] } {
    const dispatches = [...this.observed.values()].map((dispatch) => {
      const usage = mergeUsage(this.lowerBounds.get(dispatch.dispatchId)!, dispatch.usage);
      this.lowerBounds.set(dispatch.dispatchId, usage);
      return { ...dispatch, usage: { ...usage } };
    });
    if (!dispatches.length) return { usage: { ...this.aggregate }, dispatches };
    const summed = sumUsage(dispatches.map((dispatch) => dispatch.usage));
    const usage: ProviderUsage = { ...summed };
    for (const key of ["inputTokens", "outputTokens", "reasoningTokens"] as const) {
      if (this.aggregate[key] !== undefined)
        usage[key] = Math.max(usage[key] ?? 0, this.aggregate[key]!);
    }
    if (this.aggregate.state === "INVALID") usage.state = "INVALID";
    // A total cannot resolve a native attempt whose usage is still unavailable.
    if (summed.state !== "KNOWN" && usage.state !== "INVALID")
      usage.state =
        usage.inputTokens !== undefined || usage.outputTokens !== undefined ? "PARTIAL" : "UNKNOWN";
    return { usage: validatedUsage(usage), dispatches };
  }
}

export class ChatService {
  private readonly conversations: ConversationRepository;
  private readonly messages: MessageRepository;
  private readonly artifacts: ArtifactRepository;
  private readonly usage: UsageRepository;
  private readonly providerKeys: ProviderConnectionRepository;
  private readonly r2: UserScopedR2Storage;

  constructor(
    db: D1DatabaseLike,
    bucket: R2BucketLike,
    private readonly providers = new ProviderRegistry(),
  ) {
    this.conversations = new ConversationRepository(db);
    this.messages = new MessageRepository(db);
    this.artifacts = new ArtifactRepository(db);
    this.usage = new UsageRepository(db);
    this.providerKeys = new ProviderConnectionRepository(db);
    this.r2 = new UserScopedR2Storage(bucket);
  }

  async resolveApiKey(
    userId: string,
    providerId: ProviderId,
    masterKeyHex: string,
    envFallbackKeys?: Partial<Record<ProviderId, string>>,
  ): Promise<string> {
    const conn = await this.providerKeys.findByUserAndProvider(userId, providerId);
    if (conn) {
      return decryptSecret(
        conn.encrypted_api_key,
        conn.key_iv,
        masterKeyHex,
        `${userId}:${providerId}`,
      );
    }
    const envKey = envFallbackKeys?.[providerId]?.trim();
    if (envKey) return envKey;

    throw new AppError(
      "BAD_REQUEST",
      `No API key configured for provider "${providerId}". Add your key in Settings.`,
      400,
    );
  }

  private async toModelMessages(
    userId: string,
    historyRows: Awaited<ReturnType<MessageRepository["listByConversation"]>>,
  ): Promise<ModelMessage[]> {
    const modelMessages: ModelMessage[] = [];

    for (const row of historyRows) {
      if (row.role === "system") continue;
      const parsed = JSON.parse(row.content_json) as StoredMessageContent;

      if (row.role === "assistant") {
        if (parsed.text) {
          modelMessages.push({ role: "assistant", content: parsed.text });
        }
        continue;
      }

      const attachments = parsed.attachments ?? [];
      if (attachments.length === 0) {
        modelMessages.push({ role: "user", content: parsed.text });
        continue;
      }

      const parts: Array<
        | { type: "text"; text: string }
        | { type: "image"; image: string; mediaType?: string }
        | { type: "file"; data: string; mediaType: string }
      > = [];

      if (parsed.text) {
        parts.push({ type: "text", text: parsed.text });
      }

      for (const att of attachments) {
        const artifact = await this.artifacts.findByIdForUser(userId, att.artifactId);
        if (!artifact) continue;
        const prefix = `users/${userId}/`;
        const relKey = artifact.r2_key.startsWith(prefix)
          ? artifact.r2_key.slice(prefix.length)
          : artifact.r2_key;
        const obj = await this.r2.getObject(userId, relKey);
        if (!obj) continue;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        if (att.mimeType.startsWith("image/")) {
          parts.push({
            type: "image",
            image: uint8ToBase64(bytes),
            mediaType: att.mimeType,
          });
        } else if (att.mimeType.startsWith("text/") || att.mimeType === "application/json") {
          const decoded = new TextDecoder().decode(bytes).slice(0, 20_000);
          parts.push({
            type: "text",
            text: `\n[Attached file: ${att.name}]\n\`\`\`\n${decoded}\n\`\`\``,
          });
        } else {
          parts.push({
            type: "file",
            data: uint8ToBase64(bytes),
            mediaType: att.mimeType,
          });
        }
      }

      modelMessages.push({ role: "user", content: parts });
    }

    return modelMessages;
  }

  async *streamTurn(
    input: StreamChatInput & { skipUserAppend?: boolean },
  ): AsyncGenerator<ChatSseEvent> {
    const conv = await this.conversations.findByIdForUser(input.userId, input.conversationId);
    if (!conv) {
      throw new AppError("NOT_FOUND", "Conversation not found", 404);
    }

    await this.messages.assertSendable(input.userId, conv.id);
    input.signal?.throwIfAborted();
    const providerId = (input.providerId ?? conv.provider_id) as ProviderId;
    const modelId = input.modelId ?? conv.model_id;
    const apiKey = await this.resolveApiKey(
      input.userId,
      providerId,
      input.masterKeyHex,
      input.envFallbackKeys,
    );

    const attachmentRefs: StoredAttachmentRef[] = [];
    if (input.attachmentIds && input.attachmentIds.length > 0) {
      const rows = await this.artifacts.listByIdsForUser(input.userId, input.attachmentIds);
      for (const row of rows) {
        if (row.mime_type.startsWith("image/")) {
          assertModelCapability(modelId, "imageInput");
        } else if (!row.mime_type.startsWith("text/") && row.mime_type !== "application/json") {
          assertModelCapability(modelId, "fileInput");
        }
        attachmentRefs.push({
          artifactId: row.id,
          name: row.name,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
        });
      }
    }

    if (!input.skipUserAppend) {
      await this.messages.append({
        userId: input.userId,
        conversationId: conv.id,
        role: "user",
        content: {
          text: input.prompt,
          ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
        },
        status: "completed",
      });
    }

    // Update conversation title automatically on first turn
    if (conv.title === "New Chat" && input.prompt.trim().length > 0) {
      const autoTitle = input.prompt.trim().slice(0, 60);
      await this.conversations.updateForUser(input.userId, conv.id, {
        title: autoTitle,
        providerId,
        modelId,
      });
    } else if (providerId !== conv.provider_id || modelId !== conv.model_id) {
      await this.conversations.updateForUser(input.userId, conv.id, { providerId, modelId });
    }

    const history = await this.messages.listByConversation(input.userId, conv.id);
    const modelMessages = await this.toModelMessages(input.userId, history);

    const assistantMsg = await this.messages.append({
      userId: input.userId,
      conversationId: conv.id,
      role: "assistant",
      content: { text: "" },
      modelId,
      status: "streaming",
    });

    const startedAt = Date.now();
    let accumulatedText = "";
    let accumulatedReasoning = "";
    const toolCalls: StoredToolCall[] = [];
    const tracker = new ChatUsageTracker();
    const nativeResponseIds: NativeResponseId[] = [];
    let streamEnded = false;
    let finished = false;
    let failure: unknown;
    let finalStatus: "completed" | "stopped" | "failed" = "stopped";
    let evidence = tracker.snapshot();
    const content = (): StoredMessageContent => ({
      text: accumulatedText,
      operationId: assistantMsg.id,
      usage: evidence.usage,
      usageState: evidence.usage.state,
      usageKnown: ["KNOWN", "NOT_DISPATCHED"].includes(evidence.usage.state),
      dispatches: evidence.dispatches,
      nativeResponseIds,
      ...(accumulatedReasoning ? { reasoning: accumulatedReasoning } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(failure
        ? { error: failure instanceof Error ? failure.message : "Model generation failed" }
        : {}),
    });

    const settle = async (): Promise<void> => {
      evidence = tracker.snapshot();
      if (
        streamEnded &&
        !input.signal?.aborted &&
        (!finished || evidence.usage.state !== "KNOWN" || !accumulatedText.trim())
      )
        failure ??= new Error(
          "The model ended without a complete text response and reported usage.",
        );
      finalStatus = failure
        ? "failed"
        : !streamEnded || input.signal?.aborted
          ? "stopped"
          : "completed";
      const persistenceErrors: unknown[] = [];
      // Persist usage independently of message/title writes. It is safe to repeat this stable ID.
      try {
        await this.usage.record({
          userId: input.userId,
          providerId,
          modelId,
          operationType: "chat",
          operationId: assistantMsg.id,
          inputTokens: evidence.usage.inputTokens ?? 0,
          outputTokens: evidence.usage.outputTokens ?? 0,
          reasoningTokens: evidence.usage.reasoningTokens,
          latencyMs: Date.now() - startedAt,
        });
      } catch (error) {
        persistenceErrors.push(error);
      }
      try {
        await this.conversations.touch(input.userId, conv.id);
      } catch (error) {
        persistenceErrors.push(error);
      }
      const settledContent = content();
      const failedContent: StoredMessageContent = {
        ...settledContent,
        persistenceError: true,
        error:
          settledContent.error ??
          "Chat settlement persistence failed; review storage before retrying.",
      };
      try {
        await this.messages.updateContentAndStatus(
          input.userId,
          assistantMsg.id,
          persistenceErrors.length ? failedContent : settledContent,
          persistenceErrors.length ? "failed" : finalStatus,
        );
      } catch (error) {
        persistenceErrors.push(error);
        try {
          await this.messages.updateContentAndStatus(
            input.userId,
            assistantMsg.id,
            failedContent,
            "failed",
          );
        } catch (retryError) {
          persistenceErrors.push(retryError);
        }
      }
      if (persistenceErrors.length)
        throw new AggregateError(
          persistenceErrors,
          "Chat settlement persistence failed; review storage before retrying.",
          { cause: failure },
        );
    };

    try {
      yield {
        type: "message.started",
        messageId: assistantMsg.id,
        conversationId: conv.id,
        modelId,
      };
      const tools = buildChatTools({ enableWebSearch: input.enableWebSearch });
      for await (const chunk of this.providers.streamChat(providerId, {
        modelId,
        apiKey,
        systemPrompt: input.systemPrompt ?? conv.system_prompt ?? undefined,
        messages: modelMessages,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        reasoningEffort: input.reasoningEffort,
        tools,
        signal: input.signal,
        onDispatch: (dispatch) => tracker.observeDispatch(dispatch),
        onResponseId: (identity) => nativeResponseIds.push(identity),
      })) {
        if (chunk.type === "usage") {
          tracker.observeDispatch(chunk.dispatch);
          tracker.observeTotal(chunk.totalUsage);
        } else if (chunk.type === "finish") {
          tracker.observeTotal(chunk.usage);
          finished = true;
          if (chunk.finishReason !== "stop")
            failure = new Error(
              `The model did not complete a text response (${chunk.finishReason}).`,
            );
        } else if (chunk.type === "text-delta") {
          accumulatedText += chunk.delta;
          yield { type: "message.delta", delta: chunk.delta };
        } else if (chunk.type === "reasoning-delta") {
          accumulatedReasoning += chunk.delta;
          yield { type: "reasoning.delta", delta: chunk.delta };
        } else if (chunk.type === "tool-call") {
          toolCalls.push({
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            input: chunk.input,
            status: "running",
          });
          yield {
            type: "tool.call",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            input: chunk.input,
          };
        } else if (chunk.type === "tool-result") {
          const existing = toolCalls.find((tc) => tc.toolCallId === chunk.toolCallId);
          if (existing) {
            existing.output = chunk.output;
            existing.status = "completed";
          }
          yield {
            type: "tool.result",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            output: chunk.output,
          };
        }
      }
      streamEnded = true;
    } catch (error) {
      tracker.observeError(error);
      if (!input.signal?.aborted && !(error instanceof Error && error.name === "AbortError"))
        failure = error;
    } finally {
      await settle();
    }

    if (failure)
      yield {
        type: "error",
        code: failure instanceof AppError ? failure.code : "UPSTREAM_ERROR",
        message: failure instanceof Error ? failure.message : "Model generation failed",
      };
    yield {
      type: "message.completed",
      messageId: assistantMsg.id,
      status: finalStatus,
      usage: evidence.usage,
      usageState: evidence.usage.state,
      usageKnown: ["KNOWN", "NOT_DISPATCHED"].includes(evidence.usage.state),
      dispatches: evidence.dispatches,
      nativeResponseIds,
    };
  }
}
