// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ipcMain, safeStorage } from 'electron';

import type {
  AiAskRequest,
  AiAskResponse,
  AiKeySource,
  AiPresetId,
  AiProviderId,
  AiPublicConfig,
  AiSaveConfigInput,
  AiSearchSource,
  AiStreamEvent,
  AiStreamStepType,
  AiUsageStats,
} from '../ts/ai/types.std.ts';

type StoredSecret = {
  encrypted: boolean;
  value: string;
};

type StoredAiConfig = {
  provider: AiProviderId;
  geminiModel: string;
  geminiUseSearch: boolean;
  veniceModel: string;
  veniceBaseUrl: string;
  veniceUseWebSearch: boolean;
  customBaseUrl: string;
  customModel: string;
  stripPii: boolean;
  includeAiLabel: boolean;
  keys: Partial<Record<AiProviderId, StoredSecret>>;
};

const DEFAULT_CONFIG: StoredAiConfig = {
  provider: 'gemini',
  geminiModel: 'gemini-4-hydrogen',
  geminiUseSearch: true,
  veniceModel: 'llama-3.3-70b',
  veniceBaseUrl: 'https://api.venice.ai/api/v1',
  veniceUseWebSearch: false,
  customBaseUrl: 'http://localhost:11434/v1',
  customModel: 'llama3.2',
  stripPii: false,
  includeAiLabel: true,
  keys: {},
};

const PRESET_SYSTEM_INSTRUCTIONS: Record<AiPresetId, string> = {
  answer:
    'You are helping draft a direct, accurate reply to a single chat message. Be concise (1-4 sentences unless more detail is needed), use clean plain text only (no markdown asterisks like ** or *, no # headers), and directly answer the question or claim.',
  'fact-check':
    'You are fact-checking a single chat message. State clearly whether the claim is true, false, misleading, or nuanced, and briefly explain why in 2-4 plain-text sentences suitable for a chat reply. Use clean plain text only—no markdown asterisks (**, *) or # headers.',
  explain:
    'Explain the concept or answer the question in this chat message clearly and simply, like explaining to a smart friend. Keep it concise (2-4 sentences) using clean plain text only—no markdown asterisks (**, *) or # headers.',
  witty:
    'Draft a short, sharp, witty (but still helpful and accurate) reply to this chat message. Keep it 1-3 sentences using clean plain text only—no markdown asterisks (**, *) or # headers.',
  'check-draft':
    'You are fact-checking the user\'s own draft message before they send it in a chat. Start with a brief verdict (e.g. "Verdict: Accurate" / "Verdict: Partially accurate" / "Verdict: Inaccurate"), note any factual issues or useful context concisely using short plain lines or dashes (-), and if corrections are needed end with a short "Suggested revision:". Use clean plain text only—never use markdown asterisks (**, *) or # headers.',
  'answer-draft':
    'The user typed a question or prompt in their chat composer and wants you to answer it directly so they can read or share the answer. Give a clear, accurate, concise answer (2-5 sentences unless more detail is needed) using clean plain text only—no markdown asterisks (**, *) or # headers.',
  'polish-draft':
    'Tighten, clarify, and improve the user\'s draft chat message while keeping their exact voice, tone, and meaning. Return ONLY the improved plain-text message ready to send—no preamble, no quotes, and no markdown asterisks.',
  custom:
    'You are helping draft a reply following the user instruction. Use clean plain text suitable for a messaging app—avoid markdown asterisks (**, *) and # headers.',
};

function encryptSecret(plaintext: string): StoredSecret {
  if (safeStorage.isEncryptionAvailable()) {
    const encryptedBuf = safeStorage.encryptString(plaintext);
    return {
      encrypted: true,
      value: encryptedBuf.toString('base64'),
    };
  }
  return {
    encrypted: false,
    value: plaintext,
  };
}

function decryptSecret(secret: StoredSecret | undefined): string | undefined {
  if (!secret || !secret.value) {
    return undefined;
  }
  if (!secret.encrypted) {
    return secret.value;
  }
  if (!safeStorage.isEncryptionAvailable()) {
    return undefined;
  }
  try {
    return safeStorage.decryptString(Buffer.from(secret.value, 'base64'));
  } catch {
    return undefined;
  }
}

function getEnvApiKey(provider: AiProviderId): string | undefined {
  if (provider === 'gemini') {
    return (
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_API_KEY?.trim() ||
      undefined
    );
  }
  if (provider === 'venice') {
    return process.env.VENICE_API_KEY?.trim() || undefined;
  }
  return process.env.CUSTOM_AI_API_KEY?.trim() || undefined;
}

function sanitizeMessageText(text: string, stripPii: boolean): string {
  const trimmed = text.trim();
  if (!stripPii) {
    return trimmed;
  }
  return trimmed
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(
      /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
      '[phone]'
    )
    .replace(/https?:\/\/\S+/gi, '[link]');
}

function buildPrompt(
  sanitizedMessage: string,
  sanitizedDraft: string,
  preset: AiPresetId,
  instruction?: string
): { systemInstruction: string; userInput: string } {
  const systemInstruction = PRESET_SYSTEM_INSTRUCTIONS[preset];
  const extra = instruction?.trim();
  const sections: Array<string> = [];

  if (sanitizedMessage) {
    sections.push(`Quoted message:\n"""\n${sanitizedMessage}\n"""`);
  }
  if (sanitizedDraft) {
    sections.push(`My draft message:\n"""\n${sanitizedDraft}\n"""`);
  }
  if (extra) {
    sections.push(`Instruction: ${extra}`);
  }

  return { systemInstruction, userInput: sections.join('\n\n') };
}

function normalizeStepType(raw: unknown): AiStreamStepType {
  if (
    raw === 'thought' ||
    raw === 'google_search_call' ||
    raw === 'google_search_result' ||
    raw === 'url_context_call' ||
    raw === 'url_context_result' ||
    raw === 'model_output'
  ) {
    return raw;
  }
  return 'other';
}

function extractSources(obj: unknown): Array<AiSearchSource> {
  const sources: Array<AiSearchSource> = [];
  if (!obj || typeof obj !== 'object') {
    return sources;
  }
  const record = obj as Record<string, unknown>;
  const candidates = Array.isArray(record.result)
    ? record.result
    : Array.isArray(record.results)
      ? record.results
      : Array.isArray(record.content)
        ? record.content
        : [];

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const url =
      typeof r.url === 'string'
        ? r.url
        : typeof r.uri === 'string'
          ? r.uri
          : undefined;
    const title = typeof r.title === 'string' ? r.title : undefined;
    if (url || title) {
      sources.push({ title, url });
    }
  }
  return sources;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string | undefined, dataStr: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushBlock = (block: string) => {
    const trimmed = block.trim();
    if (!trimmed) return;
    let eventName: string | undefined;
    const dataLines: Array<string> = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      onEvent(eventName, dataLines.join('\n'));
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sepIndex = buffer.search(/\r?\n\r?\n/);
    while (sepIndex !== -1) {
      const match = buffer.slice(sepIndex).match(/^\r?\n\r?\n/);
      const sepLen = match ? match[0].length : 2;
      const block = buffer.slice(0, sepIndex);
      buffer = buffer.slice(sepIndex + sepLen);
      flushBlock(block);
      sepIndex = buffer.search(/\r?\n\r?\n/);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    flushBlock(buffer);
  }
}

async function streamGeminiInteractions(args: {
  requestId: string;
  apiKey: string;
  model: string;
  systemInstruction: string;
  userInput: string;
  useWebSearch: boolean;
  includeUrlContext: boolean;
  signal: AbortSignal;
  emit: (event: AiStreamEvent) => void;
}): Promise<{ reply: string; usage?: AiUsageStats }> {
  const body: Record<string, unknown> = {
    model: args.model,
    store: false,
    stream: true,
    system_instruction: args.systemInstruction,
    input: args.userInput,
    generation_config: {
      thinking_summaries: 'auto',
    },
  };

  if (args.useWebSearch) {
    const tools: Array<Record<string, unknown>> = [{ type: 'google_search' }];
    if (args.includeUrlContext) {
      tools.push({ type: 'url_context' });
    }
    body.tools = tools;
  }

  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1/interactions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-goog-api-key': args.apiKey,
      },
      body: JSON.stringify(body),
      signal: args.signal,
    }
  );

  if (!response.ok || !response.body) {
    const rawText = await response.text();
    let errMsg = rawText.slice(0, 300) || response.statusText;
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { message?: string };
        errors?: Array<{ message?: string }>;
      };
      errMsg =
        parsed.error?.message || parsed.errors?.[0]?.message || errMsg;
    } catch {
      // keep raw snippet
    }
    throw new Error(`Gemini API error (${response.status}): ${errMsg}`);
  }

  let outputText = '';
  let usage: AiUsageStats | undefined;

  await consumeSseStream(response.body, (_eventName, dataStr) => {
    if (dataStr === '[DONE]') {
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }

    const eventType =
      typeof payload.event_type === 'string' ? payload.event_type : '';

    if (eventType === 'interaction.created') {
      args.emit({
        requestId: args.requestId,
        type: 'status',
        status: 'Connected to Gemini',
        provider: 'gemini',
        model: args.model,
      });
      return;
    }

    if (eventType === 'step.start') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const step = (payload.step ?? {}) as Record<string, unknown>;
      const stepType = normalizeStepType(step.type);
      const label =
        typeof step.name === 'string'
          ? step.name
          : typeof step.type === 'string'
            ? step.type
            : undefined;
      args.emit({
        requestId: args.requestId,
        type: 'step_start',
        index,
        stepType,
        label,
      });
      return;
    }

    if (eventType === 'step.delta') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const delta = (payload.delta ?? {}) as Record<string, unknown>;
      const deltaType = typeof delta.type === 'string' ? delta.type : '';

      if (deltaType === 'thought_summary') {
        const content = delta.content as Record<string, unknown> | undefined;
        const text =
          typeof content?.text === 'string'
            ? content.text
            : typeof delta.text === 'string'
              ? delta.text
              : '';
        if (text) {
          args.emit({
            requestId: args.requestId,
            type: 'thought_delta',
            index,
            text,
          });
        }
        return;
      }

      if (deltaType === 'google_search_call') {
        const callArgs = (delta.arguments ?? {}) as Record<string, unknown>;
        const queries = Array.isArray(callArgs.queries)
          ? callArgs.queries.filter((q): q is string => typeof q === 'string')
          : [];
        if (queries.length > 0) {
          args.emit({
            requestId: args.requestId,
            type: 'search_call',
            index,
            queries,
          });
        }
        return;
      }

      if (deltaType === 'google_search_result') {
        args.emit({
          requestId: args.requestId,
          type: 'search_result',
          index,
          isError: Boolean(delta.is_error),
          sources: extractSources(delta),
        });
        return;
      }

      if (deltaType === 'url_context_call') {
        const callArgs = (delta.arguments ?? {}) as Record<string, unknown>;
        const urls = Array.isArray(callArgs.urls)
          ? callArgs.urls.filter((u): u is string => typeof u === 'string')
          : [];
        if (urls.length > 0) {
          args.emit({
            requestId: args.requestId,
            type: 'url_call',
            index,
            urls,
          });
        }
        return;
      }

      if (deltaType === 'url_context_result') {
        args.emit({
          requestId: args.requestId,
          type: 'url_result',
          index,
          isError: Boolean(delta.is_error),
        });
        return;
      }

      if (deltaType === 'text' && typeof delta.text === 'string') {
        outputText += delta.text;
        args.emit({
          requestId: args.requestId,
          type: 'text_delta',
          index,
          text: delta.text,
        });
      }
      return;
    }

    if (eventType === 'step.stop') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      args.emit({
        requestId: args.requestId,
        type: 'step_stop',
        index,
      });
      return;
    }

    if (eventType === 'interaction.completed') {
      const interaction = (payload.interaction ?? {}) as Record<
        string,
        unknown
      >;
      const rawUsage = interaction.usage as
        | Record<string, unknown>
        | undefined;
      if (rawUsage) {
        usage = {
          totalTokens:
            typeof rawUsage.total_tokens === 'number'
              ? rawUsage.total_tokens
              : undefined,
          thoughtTokens:
            typeof rawUsage.total_thought_tokens === 'number'
              ? rawUsage.total_thought_tokens
              : undefined,
          outputTokens:
            typeof rawUsage.total_output_tokens === 'number'
              ? rawUsage.total_output_tokens
              : undefined,
        };
      }
      return;
    }

    if (eventType === 'error') {
      const errObj = payload.error as Record<string, unknown> | undefined;
      const msg =
        typeof errObj?.message === 'string'
          ? errObj.message
          : 'Streaming error from Gemini API';
      throw new Error(msg);
    }
  });

  if (!outputText.trim()) {
    throw new Error('Gemini stream completed without any text output.');
  }

  return { reply: outputText.trim(), usage };
}

async function streamOpenAICompatible(args: {
  requestId: string;
  provider: AiProviderId;
  baseUrl: string;
  apiKey?: string;
  model: string;
  systemInstruction: string;
  userInput: string;
  providerLabel: string;
  extraBody?: Record<string, unknown>;
  signal: AbortSignal;
  emit: (event: AiStreamEvent) => void;
}): Promise<{ reply: string; usage?: AiUsageStats }> {
  const cleanBase = args.baseUrl.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : `${cleanBase}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (args.apiKey) {
    headers.Authorization = `Bearer ${args.apiKey}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: args.model,
      stream: true,
      messages: [
        { role: 'system', content: args.systemInstruction },
        { role: 'user', content: args.userInput },
      ],
      ...args.extraBody,
    }),
    signal: args.signal,
  });

  if (!response.ok || !response.body) {
    const rawText = await response.text();
    let errMsg = rawText.slice(0, 300) || response.statusText;
    try {
      const parsed = JSON.parse(rawText) as { error?: { message?: string } };
      errMsg = parsed.error?.message || errMsg;
    } catch {
      // keep raw snippet
    }
    throw new Error(`${args.providerLabel} error (${response.status}): ${errMsg}`);
  }

  args.emit({
    requestId: args.requestId,
    type: 'status',
    status: `Connected to ${args.providerLabel}`,
    provider: args.provider,
    model: args.model,
  });

  let startedThought = false;
  let stoppedThought = false;
  let startedOutput = false;
  let outputText = '';
  let usage: AiUsageStats | undefined;

  await consumeSseStream(response.body, (_eventName, dataStr) => {
    if (dataStr === '[DONE]') {
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const choice = (choices[0] ?? {}) as Record<string, unknown>;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;

    const reasoningChunk =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';

    if (reasoningChunk) {
      if (!startedThought) {
        startedThought = true;
        args.emit({
          requestId: args.requestId,
          type: 'step_start',
          index: 0,
          stepType: 'thought',
        });
      }
      args.emit({
        requestId: args.requestId,
        type: 'thought_delta',
        index: 0,
        text: reasoningChunk,
      });
    }

    const contentChunk =
      typeof delta.content === 'string' ? delta.content : '';
    if (contentChunk) {
      if (startedThought && !stoppedThought) {
        stoppedThought = true;
        args.emit({
          requestId: args.requestId,
          type: 'step_stop',
          index: 0,
        });
      }
      if (!startedOutput) {
        startedOutput = true;
        args.emit({
          requestId: args.requestId,
          type: 'step_start',
          index: 1,
          stepType: 'model_output',
        });
      }
      outputText += contentChunk;
      args.emit({
        requestId: args.requestId,
        type: 'text_delta',
        index: 1,
        text: contentChunk,
      });
    }

    const rawUsage = payload.usage as Record<string, unknown> | undefined;
    if (rawUsage) {
      usage = {
        totalTokens:
          typeof rawUsage.total_tokens === 'number'
            ? rawUsage.total_tokens
            : undefined,
        outputTokens:
          typeof rawUsage.completion_tokens === 'number'
            ? rawUsage.completion_tokens
            : undefined,
      };
    }
  });

  if (startedThought && !stoppedThought) {
    args.emit({ requestId: args.requestId, type: 'step_stop', index: 0 });
  }
  if (startedOutput) {
    args.emit({ requestId: args.requestId, type: 'step_stop', index: 1 });
  }

  if (!outputText.trim()) {
    throw new Error(`${args.providerLabel} returned an empty response.`);
  }

  return { reply: outputText.trim(), usage };
}

let isRegistered = false;

export function setupAiService(userDataPath: string): void {
  if (isRegistered) {
    return;
  }
  isRegistered = true;

  const configPath = join(userDataPath, 'ai-config.json');
  const activeStreams = new Map<string, AbortController>();

  const loadConfig = (): StoredAiConfig => {
    try {
      if (!existsSync(configPath)) {
        return { ...DEFAULT_CONFIG, keys: {} };
      }
      const raw = readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredAiConfig>;
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        keys: {
          ...parsed.keys,
        },
      };
    } catch {
      return { ...DEFAULT_CONFIG, keys: {} };
    }
  };

  const persistConfig = (cfg: StoredAiConfig): void => {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  };

  const resolveKey = (
    cfg: StoredAiConfig,
    provider: AiProviderId
  ): { key: string | undefined; source: AiKeySource } => {
    const saved = decryptSecret(cfg.keys[provider]);
    if (saved) {
      return { key: saved, source: 'saved' };
    }
    const envKey = getEnvApiKey(provider);
    if (envKey) {
      return { key: envKey, source: 'env' };
    }
    return { key: undefined, source: 'none' };
  };

  const toPublicConfig = (cfg: StoredAiConfig): AiPublicConfig => {
    const gemini = resolveKey(cfg, 'gemini');
    const venice = resolveKey(cfg, 'venice');
    const custom = resolveKey(cfg, 'custom');
    return {
      provider: cfg.provider,
      geminiModel: cfg.geminiModel,
      geminiUseSearch: cfg.geminiUseSearch,
      veniceModel: cfg.veniceModel,
      veniceBaseUrl: cfg.veniceBaseUrl,
      veniceUseWebSearch: cfg.veniceUseWebSearch,
      customBaseUrl: cfg.customBaseUrl,
      customModel: cfg.customModel,
      stripPii: cfg.stripPii,
      includeAiLabel: cfg.includeAiLabel,
      hasGeminiKey: Boolean(gemini.key),
      hasVeniceKey: Boolean(venice.key),
      hasCustomKey: Boolean(custom.key),
      geminiKeySource: gemini.source,
      veniceKeySource: venice.source,
      customKeySource: custom.source,
    };
  };

  const executeStream = async (
    requestId: string,
    request: AiAskRequest,
    emit: (event: AiStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AiAskResponse> => {
    const cfg = loadConfig();
    const sanitizedMessage = sanitizeMessageText(
      request.messageText ?? '',
      cfg.stripPii
    );
    const sanitizedDraft = sanitizeMessageText(
      request.draftText ?? '',
      cfg.stripPii
    );
    const sanitizedInput = [sanitizedMessage, sanitizedDraft]
      .filter(Boolean)
      .join('\n---\n');
    if (!sanitizedInput && !request.instruction?.trim()) {
      throw new Error('No message or draft text to send to AI.');
    }

    const { systemInstruction, userInput } = buildPrompt(
      sanitizedMessage,
      sanitizedDraft,
      request.preset,
      request.instruction
    );

    const startedAt = Date.now();
    const hasUrl = /https?:\/\/\S+/i.test(sanitizedInput);
    const forceSearch =
      request.preset === 'fact-check' || request.preset === 'check-draft';

    if (cfg.provider === 'gemini') {
      const { key } = resolveKey(cfg, 'gemini');
      if (!key) {
        throw new Error(
          'No Gemini API key configured. Open Settings to add your key (or set GEMINI_API_KEY).'
        );
      }
      const useWebSearch =
        request.useWebSearch ?? (forceSearch ? true : cfg.geminiUseSearch);

      const { reply, usage } = await streamGeminiInteractions({
        requestId,
        apiKey: key,
        model: cfg.geminiModel,
        systemInstruction,
        userInput,
        useWebSearch,
        includeUrlContext: hasUrl,
        signal,
        emit,
      });

      return {
        reply,
        provider: 'gemini',
        model: cfg.geminiModel,
        sanitizedInput,
        latencyMs: Date.now() - startedAt,
        usage,
      };
    }

    if (cfg.provider === 'venice') {
      const { key } = resolveKey(cfg, 'venice');
      if (!key) {
        throw new Error(
          'No Venice.ai API key configured. Open Provider & Keys to add your key (or set VENICE_API_KEY).'
        );
      }
      const useWebSearch =
        request.useWebSearch ?? (forceSearch ? true : cfg.veniceUseWebSearch);

      const { reply, usage } = await streamOpenAICompatible({
        requestId,
        provider: 'venice',
        baseUrl: cfg.veniceBaseUrl,
        apiKey: key,
        model: cfg.veniceModel,
        systemInstruction,
        userInput,
        providerLabel: 'Venice.ai',
        extraBody: {
          venice_parameters: {
            include_venice_system_prompt: false,
            enable_web_search: useWebSearch ? 'on' : 'off',
          },
        },
        signal,
        emit,
      });

      return {
        reply,
        provider: 'venice',
        model: cfg.veniceModel,
        sanitizedInput,
        latencyMs: Date.now() - startedAt,
        usage,
      };
    }

    const { key } = resolveKey(cfg, 'custom');
    const { reply, usage } = await streamOpenAICompatible({
      requestId,
      provider: 'custom',
      baseUrl: cfg.customBaseUrl,
      apiKey: key,
      model: cfg.customModel,
      systemInstruction,
      userInput,
      providerLabel: 'Custom AI endpoint',
      signal,
      emit,
    });

    return {
      reply,
      provider: 'custom',
      model: cfg.customModel,
      sanitizedInput,
      latencyMs: Date.now() - startedAt,
      usage,
    };
  };

  ipcMain.handle('ai:get-config', () => {
    return toPublicConfig(loadConfig());
  });

  ipcMain.handle('ai:save-config', (_event, input: AiSaveConfigInput) => {
    const cfg = loadConfig();

    if (input.provider) cfg.provider = input.provider;
    if (typeof input.geminiModel === 'string' && input.geminiModel.trim()) {
      cfg.geminiModel = input.geminiModel.trim();
    }
    if (typeof input.geminiUseSearch === 'boolean') {
      cfg.geminiUseSearch = input.geminiUseSearch;
    }
    if (typeof input.veniceModel === 'string' && input.veniceModel.trim()) {
      cfg.veniceModel = input.veniceModel.trim();
    }
    if (typeof input.veniceBaseUrl === 'string' && input.veniceBaseUrl.trim()) {
      cfg.veniceBaseUrl = input.veniceBaseUrl.trim();
    }
    if (typeof input.veniceUseWebSearch === 'boolean') {
      cfg.veniceUseWebSearch = input.veniceUseWebSearch;
    }
    if (typeof input.customBaseUrl === 'string' && input.customBaseUrl.trim()) {
      cfg.customBaseUrl = input.customBaseUrl.trim();
    }
    if (typeof input.customModel === 'string' && input.customModel.trim()) {
      cfg.customModel = input.customModel.trim();
    }
    if (typeof input.stripPii === 'boolean') {
      cfg.stripPii = input.stripPii;
    }
    if (typeof input.includeAiLabel === 'boolean') {
      cfg.includeAiLabel = input.includeAiLabel;
    }

    if (typeof input.geminiApiKey === 'string' && input.geminiApiKey.trim()) {
      cfg.keys.gemini = encryptSecret(input.geminiApiKey.trim());
    }
    if (typeof input.veniceApiKey === 'string' && input.veniceApiKey.trim()) {
      cfg.keys.venice = encryptSecret(input.veniceApiKey.trim());
    }
    if (typeof input.customApiKey === 'string' && input.customApiKey.trim()) {
      cfg.keys.custom = encryptSecret(input.customApiKey.trim());
    }

    persistConfig(cfg);
    return toPublicConfig(cfg);
  });

  ipcMain.handle('ai:clear-key', (_event, provider: AiProviderId) => {
    const cfg = loadConfig();
    delete cfg.keys[provider];
    persistConfig(cfg);
    return toPublicConfig(cfg);
  });

  ipcMain.handle(
    'ai:ask',
    async (_event, request: AiAskRequest): Promise<AiAskResponse> => {
      const controller = new AbortController();
      return executeStream('unary', request, () => {}, controller.signal);
    }
  );

  ipcMain.handle('ai:cancel-stream', (_event, requestId: string) => {
    const controller = activeStreams.get(requestId);
    if (controller) {
      controller.abort();
      activeStreams.delete(requestId);
    }
  });

  ipcMain.handle(
    'ai:ask-stream',
    async (
      event,
      args: { requestId: string; request: AiAskRequest }
    ): Promise<void> => {
      const { requestId, request } = args;
      const controller = new AbortController();
      activeStreams.set(requestId, controller);

      const safeEmit = (evt: AiStreamEvent) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('ai:stream-event', evt);
        }
      };

      try {
        const response = await executeStream(
          requestId,
          request,
          safeEmit,
          controller.signal
        );
        safeEmit({ requestId, type: 'done', response });
      } catch (err) {
        if (controller.signal.aborted) {
          safeEmit({
            requestId,
            type: 'error',
            message: 'Cancelled.',
          });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          safeEmit({ requestId, type: 'error', message });
        }
      } finally {
        activeStreams.delete(requestId);
      }
    }
  );
}
