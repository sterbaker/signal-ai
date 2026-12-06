// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

export type AiProviderId = 'gemini' | 'venice' | 'custom';

export type AiPresetId =
  | 'answer'
  | 'fact-check'
  | 'explain'
  | 'witty'
  | 'check-draft'
  | 'answer-draft'
  | 'polish-draft'
  | 'custom';

export type AiKeySource = 'saved' | 'env' | 'none';

export type AiPublicConfig = Readonly<{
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
  hasGeminiKey: boolean;
  hasVeniceKey: boolean;
  hasCustomKey: boolean;
  geminiKeySource: AiKeySource;
  veniceKeySource: AiKeySource;
  customKeySource: AiKeySource;
}>;

export type AiSaveConfigInput = Readonly<{
  provider?: AiProviderId;
  geminiModel?: string;
  geminiUseSearch?: boolean;
  geminiApiKey?: string;
  veniceModel?: string;
  veniceBaseUrl?: string;
  veniceUseWebSearch?: boolean;
  veniceApiKey?: string;
  customBaseUrl?: string;
  customModel?: string;
  customApiKey?: string;
  stripPii?: boolean;
  includeAiLabel?: boolean;
}>;

export type AiAskRequest = Readonly<{
  messageText?: string;
  draftText?: string;
  preset: AiPresetId;
  instruction?: string;
  useWebSearch?: boolean;
}>;

export type AiUsageStats = Readonly<{
  totalTokens?: number;
  thoughtTokens?: number;
  outputTokens?: number;
}>;

export type AiAskResponse = Readonly<{
  reply: string;
  provider: AiProviderId;
  model: string;
  sanitizedInput: string;
  latencyMs: number;
  usage?: AiUsageStats;
}>;

export type AiStreamStepType =
  | 'thought'
  | 'google_search_call'
  | 'google_search_result'
  | 'url_context_call'
  | 'url_context_result'
  | 'model_output'
  | 'other';

export type AiSearchSource = Readonly<{
  title?: string;
  url?: string;
}>;

export type AiStreamEvent =
  | Readonly<{
      requestId: string;
      type: 'status';
      status: string;
      provider: AiProviderId;
      model: string;
    }>
  | Readonly<{
      requestId: string;
      type: 'step_start';
      index: number;
      stepType: AiStreamStepType;
      label?: string;
    }>
  | Readonly<{
      requestId: string;
      type: 'thought_delta';
      index: number;
      text: string;
    }>
  | Readonly<{
      requestId: string;
      type: 'search_call';
      index: number;
      queries: ReadonlyArray<string>;
    }>
  | Readonly<{
      requestId: string;
      type: 'search_result';
      index: number;
      isError?: boolean;
      sources: ReadonlyArray<AiSearchSource>;
    }>
  | Readonly<{
      requestId: string;
      type: 'url_call';
      index: number;
      urls: ReadonlyArray<string>;
    }>
  | Readonly<{
      requestId: string;
      type: 'url_result';
      index: number;
      isError?: boolean;
    }>
  | Readonly<{
      requestId: string;
      type: 'text_delta';
      index: number;
      text: string;
    }>
  | Readonly<{
      requestId: string;
      type: 'step_stop';
      index: number;
    }>
  | Readonly<{
      requestId: string;
      type: 'done';
      response: AiAskResponse;
    }>
  | Readonly<{
      requestId: string;
      type: 'error';
      message: string;
    }>;

export type AiIpcType = Readonly<{
  getConfig: () => Promise<AiPublicConfig>;
  saveConfig: (input: AiSaveConfigInput) => Promise<AiPublicConfig>;
  clearKey: (provider: AiProviderId) => Promise<AiPublicConfig>;
  ask: (request: AiAskRequest) => Promise<AiAskResponse>;
  askStream: (
    requestId: string,
    request: AiAskRequest
  ) => Promise<void>;
  cancelStream: (requestId: string) => Promise<void>;
  onStreamEvent: (listener: (event: AiStreamEvent) => void) => () => void;
}>;

export const GEMINI_MODEL_OPTIONS: ReadonlyArray<{
  id: string;
  label: string;
}> = [
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Fast & balanced)' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon (Reasoning)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Frontier)' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (Ultra-fast)' },
];

export const VENICE_MODEL_OPTIONS: ReadonlyArray<{
  id: string;
  label: string;
}> = [
  { id: 'llama-3.3-70b', label: 'Llama 3.3 70B' },
  { id: 'qwen3-235b', label: 'Qwen 3 235B' },
  { id: 'deepseek-r1-671b', label: 'DeepSeek R1 671B' },
  { id: 'mistral-31-24b', label: 'Mistral 3.1 24B' },
];
