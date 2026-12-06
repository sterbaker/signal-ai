// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  subscribeOpenAskAi,
  type OpenAskAiPayload,
} from './aiReplyBus.dom.ts';
import {
  GEMINI_MODEL_OPTIONS,
  VENICE_MODEL_OPTIONS,
  type AiPresetId,
  type AiProviderId,
  type AiPublicConfig,
  type AiSearchSource,
  type AiStreamEvent,
  type AiStreamStepType,
  type AiUsageStats,
} from './types.std.ts';

type Props = Readonly<{
  conversationId: string;
  sendCounter: number;
  quotedText: string | null | undefined;
  draftText: string | null | undefined;
  onSetComposerText: (text: string) => void;
}>;

type HintAction = Readonly<{
  id: string;
  label: string;
  hint: string;
  preset: AiPresetId;
  mode: 'insert' | 'review' | 'polish';
  useDraftAsInstruction?: boolean;
}>;

type SwimlaneStep = {
  index: number;
  stepType: AiStreamStepType;
  label?: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  endedAt?: number;
  thoughtText: string;
  queries: Array<string>;
  urls: Array<string>;
  sources: Array<AiSearchSource>;
};

function formatAiPrefix(provider: AiProviderId, model: string): string {
  if (provider === 'venice') {
    return `✦ AI (Venice · ${model}):\n`;
  }
  return `✦ AI (${model}):\n`;
}

function applyAiPrefix(
  text: string,
  provider: AiProviderId,
  model: string,
  enabled: boolean
): string {
  const prefix = formatAiPrefix(provider, model);
  const stripped = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return enabled ? `${prefix}${stripped}` : stripped;
}

function extractLatestThoughtHeading(thoughtText: string): string | null {
  const matches = [...thoughtText.matchAll(/\*\*([^*\n]{3,90})\*\*/g)];
  if (matches.length === 0) {
    return null;
  }
  return matches[matches.length - 1]?.[1]?.trim() ?? null;
}

function formatHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url.slice(0, 38);
  }
}

function formatSeconds(ms: number): string {
  if (ms < 1000) return `${Math.max(100, Math.round(ms / 100) * 100)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderThoughtBlocks(text: string): Array<JSX.Element> {
  const paragraphs = text.split(/\n{2,}/).filter(p => p.trim().length > 0);
  return paragraphs.map((para, idx) => {
    const trimmed = para.trim();
    const headingMatch = trimmed.match(/^\*\*([^*\n]+)\*\*$/);
    if (headingMatch) {
      return (
        <div
          key={idx}
          style={{
            fontWeight: 600,
            fontSize: '11.5px',
            marginTop: idx === 0 ? 0 : '6px',
            marginBottom: '2px',
          }}
        >
          {headingMatch[1]}
        </div>
      );
    }
    const parts = trimmed.split(/(\*\*[^*\n]+\*\*)/g);
    return (
      <div
        key={idx}
        style={{
          marginTop: idx === 0 ? 0 : '5px',
          lineHeight: 1.45,
          whiteSpace: 'pre-wrap',
        }}
      >
        {parts.map((part, pIdx) => {
          if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            return <strong key={pIdx}>{part.slice(2, -2)}</strong>;
          }
          return <span key={pIdx}>{part}</span>;
        })}
      </div>
    );
  });
}

function getHintActions(hasQuote: boolean, hasDraft: boolean): Array<HintAction> {
  if (hasQuote && !hasDraft) {
    return [
      {
        id: 'answer',
        label: 'Answer',
        hint: 'Draft a concise reply to the quoted message',
        preset: 'answer',
        mode: 'insert',
      },
      {
        id: 'fact-check',
        label: 'Fact-check',
        hint: 'Fact-check the quoted message with web search',
        preset: 'fact-check',
        mode: 'insert',
      },
      {
        id: 'explain',
        label: 'Explain',
        hint: 'Explain simply',
        preset: 'explain',
        mode: 'insert',
      },
      {
        id: 'witty',
        label: 'Witty',
        hint: 'Draft a short witty reply',
        preset: 'witty',
        mode: 'insert',
      },
    ];
  }

  if (hasQuote && hasDraft) {
    return [
      {
        id: 'check-draft',
        label: 'Fact-check my draft',
        hint: 'Privately verify your draft before sending (does not overwrite it)',
        preset: 'check-draft',
        mode: 'review',
      },
      {
        id: 'draft-as-prompt',
        label: 'Answer with my angle',
        hint: 'Use your draft as the AI prompt for the quoted message',
        preset: 'custom',
        mode: 'insert',
        useDraftAsInstruction: true,
      },
      {
        id: 'polish-draft',
        label: 'Polish draft',
        hint: 'Tighten and clarify your draft',
        preset: 'polish-draft',
        mode: 'polish',
      },
      {
        id: 'fact-check-quote',
        label: 'Fact-check quote',
        hint: 'Fact-check the quoted message',
        preset: 'fact-check',
        mode: 'review',
      },
    ];
  }

  // Standalone draft (no quote)
  return [
    {
      id: 'answer-draft',
      label: 'Answer my question',
      hint: 'Let AI answer what you started typing',
      preset: 'answer-draft',
      mode: 'insert',
    },
    {
      id: 'check-draft',
      label: 'Fact-check my draft',
      hint: 'Privately fact-check your draft before sending',
      preset: 'check-draft',
      mode: 'review',
    },
    {
      id: 'polish-draft',
      label: 'Polish',
      hint: 'Tighten and clarify your message',
      preset: 'polish-draft',
      mode: 'polish',
    },
  ];
}

export function AiComposerPanel({
  conversationId,
  sendCounter,
  quotedText,
  draftText,
  onSetComposerText,
}: Props): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const [explicitTarget, setExplicitTarget] =
    useState<OpenAskAiPayload | null>(null);
  const [config, setConfig] = useState<AiPublicConfig | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  const [instruction, setInstruction] = useState('');
  const [useWebSearch, setUseWebSearch] = useState(true);
  const [includeAiLabel, setIncludeAiLabel] = useState(true);

  const [loading, setLoading] = useState(false);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [statusLabel, setStatusLabel] = useState('');
  const [steps, setSteps] = useState<Array<SwimlaneStep>>([]);
  const [collapsedSteps, setCollapsedSteps] = useState<Record<number, boolean>>(
    {}
  );
  const [swimlaneCollapsed, setSwimlaneCollapsed] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [streamingOutput, setStreamingOutput] = useState('');
  const [reviewOutput, setReviewOutput] = useState('');
  const [lastRawReply, setLastRawReply] = useState('');
  const [lastMode, setLastMode] = useState<'insert' | 'review' | 'polish'>(
    'insert'
  );
  const [copiedReview, setCopiedReview] = useState(false);
  const [meta, setMeta] = useState<{
    provider: AiProviderId;
    model: string;
    latencyMs: number;
    usage?: AiUsageStats;
  } | null>(null);

  // Settings form state
  const [draftProvider, setDraftProvider] = useState<AiProviderId>('gemini');
  const [draftGeminiModel, setDraftGeminiModel] = useState('gemini-4-hydrogen');
  const [draftGeminiSearch, setDraftGeminiSearch] = useState(true);
  const [draftGeminiKey, setDraftGeminiKey] = useState('');
  const [draftVeniceModel, setDraftVeniceModel] = useState('llama-3.3-70b');
  const [draftVeniceBaseUrl, setDraftVeniceBaseUrl] = useState(
    'https://api.venice.ai/api/v1'
  );
  const [draftVeniceSearch, setDraftVeniceSearch] = useState(false);
  const [draftVeniceKey, setDraftVeniceKey] = useState('');
  const [draftCustomBaseUrl, setDraftCustomBaseUrl] = useState(
    'http://localhost:11434/v1'
  );
  const [draftCustomModel, setDraftCustomModel] = useState('llama3.2');
  const [draftCustomKey, setDraftCustomKey] = useState('');
  const [draftStripPii, setDraftStripPii] = useState(false);
  const [draftIncludeAiLabel, setDraftIncludeAiLabel] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);

  const instructionInputRef = useRef<HTMLInputElement>(null);
  const swimlaneScrollRef = useRef<HTMLDivElement>(null);
  const liveOutputRef = useRef<HTMLDivElement>(null);
  const activeRequestIdRef = useRef<string | null>(null);
  const activeModeRef = useRef<'insert' | 'review' | 'polish'>('insert');
  const includeAiLabelRef = useRef<boolean>(true);
  const onSetComposerTextRef = useRef(onSetComposerText);
  const prevSendCounterRef = useRef(sendCounter);

  useEffect(() => {
    includeAiLabelRef.current = includeAiLabel;
  }, [includeAiLabel]);

  useEffect(() => {
    onSetComposerTextRef.current = onSetComposerText;
  }, [onSetComposerText]);

  const syncSettingsDraft = useCallback((cfg: AiPublicConfig) => {
    setDraftProvider(cfg.provider);
    setDraftGeminiModel(cfg.geminiModel);
    setDraftGeminiSearch(cfg.geminiUseSearch);
    setDraftVeniceModel(cfg.veniceModel);
    setDraftVeniceBaseUrl(cfg.veniceBaseUrl);
    setDraftVeniceSearch(cfg.veniceUseWebSearch);
    setDraftCustomBaseUrl(cfg.customBaseUrl);
    setDraftCustomModel(cfg.customModel);
    setDraftStripPii(cfg.stripPii);
    const labelDefault = cfg.includeAiLabel ?? true;
    setDraftIncludeAiLabel(labelDefault);
    setIncludeAiLabel(labelDefault);
    setUseWebSearch(
      cfg.provider === 'gemini' ? cfg.geminiUseSearch : cfg.veniceUseWebSearch
    );
  }, []);

  const refreshConfig = useCallback(async () => {
    const cfg = await window.IPC.ai.getConfig();
    setConfig(cfg);
    syncSettingsDraft(cfg);
    return cfg;
  }, [syncSettingsDraft]);

  // Load config once on mount so model badge is ready on the hint strip
  useEffect(() => {
    void refreshConfig();
  }, [refreshConfig]);

  const cancelActiveStream = useCallback(() => {
    const reqId = activeRequestIdRef.current;
    if (reqId) {
      activeRequestIdRef.current = null;
      void window.IPC.ai.cancelStream(reqId);
    }
  }, []);

  const resetRunState = useCallback(() => {
    cancelActiveStream();
    setLoading(false);
    setError(null);
    setStreamingOutput('');
    setReviewOutput('');
    setLastRawReply('');
    setSteps([]);
    setCollapsedSteps({});
    setSwimlaneCollapsed(false);
    setStatusLabel('');
    setRunStartedAt(null);
    setMeta(null);
    setCopiedReview(false);
  }, [cancelActiveStream]);

  const collapsePanel = useCallback(() => {
    resetRunState();
    setExpanded(false);
    setExplicitTarget(null);
    setShowSettings(false);
    setInstruction('');
  }, [resetRunState]);

  // Reset when switching conversations
  useEffect(() => {
    collapsePanel();
  }, [conversationId, collapsePanel]);

  // Reset right after user sends the message
  useEffect(() => {
    if (prevSendCounterRef.current !== sendCounter) {
      prevSendCounterRef.current = sendCounter;
      collapsePanel();
    }
  }, [sendCounter, collapsePanel]);

  // Live timer tick while streaming
  useEffect(() => {
    if (!loading) return undefined;
    const id = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(id);
  }, [loading]);

  // Auto-scroll swimlane & streaming preview
  useEffect(() => {
    if (loading && swimlaneScrollRef.current) {
      swimlaneScrollRef.current.scrollTop =
        swimlaneScrollRef.current.scrollHeight;
    }
  }, [steps, loading]);

  useEffect(() => {
    if (loading && liveOutputRef.current) {
      liveOutputRef.current.scrollTop = liveOutputRef.current.scrollHeight;
    }
  }, [streamingOutput, loading]);

  // Subscribe to SSE stream events
  useEffect(() => {
    return window.IPC.ai.onStreamEvent((evt: AiStreamEvent) => {
      if (evt.requestId !== activeRequestIdRef.current) {
        return;
      }

      if (evt.type === 'status') {
        setStatusLabel(evt.status);
        return;
      }

      if (evt.type === 'step_start') {
        if (evt.stepType === 'thought') {
          setStatusLabel('Thinking…');
        } else if (evt.stepType === 'google_search_call') {
          setStatusLabel('Searching the web…');
        } else if (evt.stepType === 'google_search_result') {
          setStatusLabel('Reading search results…');
        } else if (evt.stepType === 'url_context_call') {
          setStatusLabel('Fetching link…');
        } else if (evt.stepType === 'model_output') {
          setStatusLabel(
            activeModeRef.current === 'review'
              ? 'Writing fact-check…'
              : 'Writing reply…'
          );
          return;
        }

        setSteps(prev => {
          if (prev.some(s => s.index === evt.index)) return prev;
          return [
            ...prev,
            {
              index: evt.index,
              stepType: evt.stepType,
              label: evt.label,
              status: 'running',
              startedAt: Date.now(),
              thoughtText: '',
              queries: [],
              urls: [],
              sources: [],
            },
          ];
        });
        return;
      }

      if (evt.type === 'thought_delta') {
        setSteps(prev => {
          if (!prev.some(s => s.index === evt.index)) {
            return [
              ...prev,
              {
                index: evt.index,
                stepType: 'thought',
                status: 'running',
                startedAt: Date.now(),
                thoughtText: evt.text,
                queries: [],
                urls: [],
                sources: [],
              },
            ];
          }
          return prev.map(s =>
            s.index === evt.index
              ? { ...s, thoughtText: s.thoughtText + evt.text }
              : s
          );
        });
        return;
      }

      if (evt.type === 'search_call') {
        setStatusLabel(`Searching "${evt.queries[0] ?? ''}"…`);
        setSteps(prev =>
          prev.map(s =>
            s.index === evt.index
              ? {
                  ...s,
                  queries: Array.from(new Set([...s.queries, ...evt.queries])),
                }
              : s
          )
        );
        return;
      }

      if (evt.type === 'search_result') {
        setSteps(prev =>
          prev.map(s =>
            s.index === evt.index
              ? {
                  ...s,
                  status: evt.isError ? 'error' : 'done',
                  endedAt: Date.now(),
                  sources:
                    evt.sources.length > 0
                      ? [...s.sources, ...evt.sources]
                      : s.sources,
                }
              : s
          )
        );
        return;
      }

      if (evt.type === 'url_call') {
        setStatusLabel(`Reading ${formatHost(evt.urls[0] ?? '')}…`);
        setSteps(prev =>
          prev.map(s =>
            s.index === evt.index
              ? { ...s, urls: Array.from(new Set([...s.urls, ...evt.urls])) }
              : s
          )
        );
        return;
      }

      if (evt.type === 'url_result') {
        setSteps(prev =>
          prev.map(s =>
            s.index === evt.index
              ? {
                  ...s,
                  status: evt.isError ? 'error' : 'done',
                  endedAt: Date.now(),
                }
              : s
          )
        );
        return;
      }

      if (evt.type === 'text_delta') {
        setStatusLabel(
          activeModeRef.current === 'review'
            ? 'Writing fact-check…'
            : 'Writing reply…'
        );
        setStreamingOutput(prev => prev + evt.text);
        return;
      }

      if (evt.type === 'step_stop') {
        setSteps(prev =>
          prev.map(s =>
            s.index === evt.index && s.status === 'running'
              ? { ...s, status: 'done', endedAt: Date.now() }
              : s
          )
        );
        return;
      }

      if (evt.type === 'done') {
        activeRequestIdRef.current = null;
        setLoading(false);
        setSteps(prev =>
          prev.map(s =>
            s.status === 'running'
              ? { ...s, status: 'done', endedAt: Date.now() }
              : s
          )
        );
        setSwimlaneCollapsed(true);

        const rawReply = evt.response.reply.trim();
        setLastRawReply(rawReply);
        setStreamingOutput('');
        setMeta({
          provider: evt.response.provider,
          model: evt.response.model,
          latencyMs: evt.response.latencyMs,
          usage: evt.response.usage,
        });

        const mode = activeModeRef.current;
        setLastMode(mode);

        if (mode === 'review') {
          // Non-destructive private fact-check: keep user's draft untouched!
          setStatusLabel('Fact-check complete');
          setReviewOutput(rawReply);
        } else if (mode === 'polish') {
          setStatusLabel('Draft polished');
          onSetComposerTextRef.current(rawReply);
        } else {
          setStatusLabel('Inserted into reply');
          const formatted = applyAiPrefix(
            rawReply,
            evt.response.provider,
            evt.response.model,
            includeAiLabelRef.current
          );
          onSetComposerTextRef.current(formatted);
        }
        return;
      }

      if (evt.type === 'error') {
        activeRequestIdRef.current = null;
        setLoading(false);
        setStatusLabel('');
        setSteps(prev =>
          prev.map(s =>
            s.status === 'running'
              ? { ...s, status: 'error', endedAt: Date.now() }
              : s
          )
        );
        if (evt.message !== 'Cancelled.') {
          setError(evt.message);
        }
      }
    });
  }, []);

  // Open expanded AI mode when user clicks ✦ hover button on a message
  useEffect(() => {
    return subscribeOpenAskAi(payload => {
      if (payload.conversationId !== conversationId) {
        return;
      }
      resetRunState();
      setExplicitTarget(payload);
      setExpanded(true);
      setInstruction('');

      if (payload.canReply) {
        payload.onQuoteReply();
      }

      void refreshConfig().then(cfg => {
        const missingKey =
          (cfg.provider === 'gemini' && !cfg.hasGeminiKey) ||
          (cfg.provider === 'venice' && !cfg.hasVeniceKey);
        setShowSettings(missingKey);
      });

      setTimeout(() => {
        instructionInputRef.current?.focus();
      }, 100);
    });
  }, [conversationId, resetRunState, refreshConfig]);

  const effectiveQuotedText =
    (quotedText && quotedText.trim()) ||
    (explicitTarget?.messageText && explicitTarget.messageText.trim()) ||
    '';
  const effectiveDraftText = (draftText && draftText.trim()) || '';

  const startRun = useCallback(
    async (opts: {
      preset: AiPresetId;
      mode: 'insert' | 'review' | 'polish';
      customInstruction?: string;
      useDraftAsInstruction?: boolean;
    }) => {
      const cfg = config ?? (await refreshConfig());
      const missingKey =
        (cfg.provider === 'gemini' && !cfg.hasGeminiKey) ||
        (cfg.provider === 'venice' && !cfg.hasVeniceKey);
      if (missingKey) {
        setExpanded(true);
        setShowSettings(true);
        return;
      }

      resetRunState();
      setExpanded(true);
      setShowSettings(false);

      const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      activeRequestIdRef.current = requestId;
      activeModeRef.current = opts.mode;

      const started = Date.now();
      setRunStartedAt(started);
      setNowMs(started);
      setLoading(true);
      setStatusLabel('Connecting…');

      const instr = opts.useDraftAsInstruction
        ? effectiveDraftText
        : (opts.customInstruction ?? instruction).trim() || undefined;

      const sendDraft = opts.useDraftAsInstruction
        ? undefined
        : effectiveDraftText || undefined;

      const sendQuote = effectiveQuotedText || undefined;

      void window.IPC.ai
        .askStream(requestId, {
          messageText: sendQuote,
          draftText: sendDraft,
          preset: opts.preset,
          instruction: instr,
          useWebSearch:
            opts.preset === 'fact-check' || opts.preset === 'check-draft'
              ? true
              : useWebSearch,
        })
        .catch(err => {
          if (activeRequestIdRef.current !== requestId) return;
          activeRequestIdRef.current = null;
          setLoading(false);
          const msg = err instanceof Error ? err.message : String(err);
          setError(
            msg.replace(
              /^Error invoking remote method 'ai:ask-stream': Error:\s*/i,
              ''
            )
          );
        });
    },
    [
      config,
      refreshConfig,
      resetRunState,
      effectiveDraftText,
      effectiveQuotedText,
      instruction,
      useWebSearch,
    ]
  );

  const handleSaveSettings = useCallback(async () => {
    setSavingSettings(true);
    setError(null);
    try {
      const updated = await window.IPC.ai.saveConfig({
        provider: draftProvider,
        geminiModel: draftGeminiModel,
        geminiUseSearch: draftGeminiSearch,
        geminiApiKey: draftGeminiKey || undefined,
        veniceModel: draftVeniceModel,
        veniceBaseUrl: draftVeniceBaseUrl,
        veniceUseWebSearch: draftVeniceSearch,
        veniceApiKey: draftVeniceKey || undefined,
        customBaseUrl: draftCustomBaseUrl,
        customModel: draftCustomModel,
        customApiKey: draftCustomKey || undefined,
        stripPii: draftStripPii,
        includeAiLabel: draftIncludeAiLabel,
      });
      setConfig(updated);
      syncSettingsDraft(updated);
      setDraftGeminiKey('');
      setDraftVeniceKey('');
      setDraftCustomKey('');
      setShowSettings(false);
      setTimeout(() => instructionInputRef.current?.focus(), 30);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  }, [
    draftProvider,
    draftGeminiModel,
    draftGeminiSearch,
    draftGeminiKey,
    draftVeniceModel,
    draftVeniceBaseUrl,
    draftVeniceSearch,
    draftVeniceKey,
    draftCustomBaseUrl,
    draftCustomModel,
    draftCustomKey,
    draftStripPii,
    draftIncludeAiLabel,
    syncSettingsDraft,
  ]);

  const handleClearKey = useCallback(
    async (provider: AiProviderId) => {
      const updated = await window.IPC.ai.clearKey(provider);
      setConfig(updated);
      syncSettingsDraft(updated);
    },
    [syncSettingsDraft]
  );

  const handleInstructionKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        collapsePanel();
        return;
      }
      if (e.key === 'Enter' && !loading) {
        e.preventDefault();
        const hasQ = Boolean(effectiveQuotedText);
        const hasD = Boolean(effectiveDraftText);
        const defaultPreset: AiPresetId = instruction.trim()
          ? 'custom'
          : hasQ
            ? 'answer'
            : hasD
              ? 'answer-draft'
              : 'custom';
        void startRun({
          preset: defaultPreset,
          mode: 'insert',
          customInstruction: instruction,
        });
      }
    },
    [
      collapsePanel,
      effectiveDraftText,
      effectiveQuotedText,
      instruction,
      loading,
      startRun,
    ]
  );

  const hasQuote = Boolean(effectiveQuotedText);
  const hasDraft = Boolean(effectiveDraftText);

  // Stay completely invisible when the user isn't quoting or typing anything
  if (!expanded && !hasQuote && !hasDraft) {
    return null;
  }

  const isDark = document.body.classList.contains('dark-theme');
  const panelBg = isDark ? '#1c1e24' : '#f7f8fb';
  const innerBg = isDark ? '#15171c' : '#ffffff';
  const borderCol = isDark ? '#2e323d' : '#dfe3ec';
  const railCol = isDark ? '#343844' : '#dce1ec';
  const textPrimary = isDark ? '#f3f4f6' : '#16181d';
  const textSecondary = isDark ? '#9aa0ae' : '#646975';
  const accent = '#2c6bed';
  const accentSoft = isDark
    ? 'rgba(44, 107, 237, 0.18)'
    : 'rgba(44, 107, 237, 0.09)';
  const thoughtAccent = isDark ? '#a78bfa' : '#6d28d9';
  const successCol = isDark ? '#34d399' : '#059669';

  const activeModelName = config
    ? config.provider === 'gemini'
      ? config.geminiModel
      : config.provider === 'venice'
        ? config.veniceModel
        : config.customModel
    : '';

  const hintActions = getHintActions(hasQuote, hasDraft);

  // Compact 1-line AI hint strip when replying or typing a draft (zero intrusion!)
  if (!expanded) {
    return (
      <div
        style={{
          margin: '0 10px 4px 10px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '6px',
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '5px',
            flexWrap: 'wrap',
          }}
        >
          <span
            title="AI hints (single-message / draft scope only, stateless)"
            style={{
              fontSize: '11.5px',
              fontWeight: 650,
              color: accent,
              marginRight: '2px',
            }}
          >
            ✦
          </span>
          {hintActions.map(action => (
            <button
              key={action.id}
              type="button"
              title={action.hint}
              onClick={() =>
                void startRun({
                  preset: action.preset,
                  mode: action.mode,
                  useDraftAsInstruction: action.useDraftAsInstruction,
                })
              }
              style={{
                padding: '3px 9px',
                borderRadius: '999px',
                border: `1px solid ${borderCol}`,
                backgroundColor: panelBg,
                color: textPrimary,
                fontSize: '11.5px',
                fontWeight: 550,
                cursor: 'pointer',
              }}
            >
              {action.label}
            </button>
          ))}
          <button
            type="button"
            title="Open inline AI prompt & settings"
            onClick={() => {
              setExpanded(true);
              setTimeout(() => instructionInputRef.current?.focus(), 40);
            }}
            style={{
              padding: '3px 9px',
              borderRadius: '999px',
              border: `1px solid ${borderCol}`,
              backgroundColor: 'transparent',
              color: textSecondary,
              fontSize: '11.5px',
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            Custom…
          </button>
        </div>

        <button
          type="button"
          title="AI provider & key settings"
          onClick={() => {
            setExpanded(true);
            setShowSettings(true);
          }}
          style={{
            padding: '2px 7px',
            borderRadius: '6px',
            border: 'none',
            backgroundColor: 'transparent',
            color: textSecondary,
            fontSize: '11px',
            cursor: 'pointer',
          }}
        >
          {activeModelName ? `${activeModelName} ⚙` : '⚙'}
        </button>
      </div>
    );
  }

  const elapsedMs = runStartedAt ? Math.max(0, nowMs - runStartedAt) : 0;
  const thoughtCount = steps.filter(s => s.stepType === 'thought').length;
  const searchCount = steps.filter(
    s => s.stepType === 'google_search_call'
  ).length;
  const urlCount = steps.filter(s => s.stepType === 'url_context_call').length;
  const hasSwimlane = loading || steps.length > 0;
  const livePrefix =
    config && includeAiLabel && activeModeRef.current === 'insert'
      ? formatAiPrefix(config.provider, activeModelName)
      : '';

  const scopeLabel =
    hasQuote && hasDraft
      ? 'Quote + draft only'
      : hasQuote
        ? 'Quoted message only'
        : 'Current draft only';

  return (
    <div
      style={{
        margin: '0 8px 6px 8px',
        borderRadius: '14px',
        border: `1px solid ${loading ? accent : borderCol}`,
        backgroundColor: panelBg,
        color: textPrimary,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        fontFamily: 'inherit',
        boxShadow: isDark
          ? '0 -4px 18px rgba(0, 0, 0, 0.25)'
          : '0 -4px 18px rgba(15, 23, 42, 0.06)',
        transition: 'border-color 0.15s ease',
      }}
    >
      <style>{`
        @keyframes signalAiPulseInline {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(0.82); }
        }
        @keyframes signalAiBlinkInline {
          0%, 49% { opacity: 1; }
          50%, 100% { opacity: 0; }
        }
      `}</style>

      {/* Top Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '7px',
            minWidth: 0,
            flexWrap: 'wrap',
          }}
        >
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 8px',
              borderRadius: '999px',
              background:
                'linear-gradient(135deg, #2c6bed 0%, #7c3aed 100%)',
              color: '#ffffff',
              fontSize: '11.5px',
              fontWeight: 650,
            }}
          >
            ✦ AI
          </span>

          <span
            style={{
              fontSize: '11.5px',
              fontWeight: 600,
              color: textPrimary,
            }}
          >
            {activeModelName || 'Loading…'}
          </span>

          <span
            title="No chat history or contact names are ever sent"
            style={{
              fontSize: '11px',
              color: textSecondary,
            }}
          >
            · 🔒 {scopeLabel}
            {config?.stripPii ? ' · PII redacted' : ''}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {config && config.provider !== 'custom' && !showSettings && (
            <button
              type="button"
              onClick={() => setUseWebSearch(s => !s)}
              style={{
                padding: '3px 8px',
                borderRadius: '999px',
                border: `1px solid ${useWebSearch ? accent : borderCol}`,
                backgroundColor: useWebSearch ? accentSoft : 'transparent',
                color: useWebSearch ? accent : textSecondary,
                fontSize: '11px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              🌐 Web {useWebSearch ? 'On' : 'Off'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowSettings(s => !s)}
            style={{
              padding: '3px 8px',
              borderRadius: '7px',
              border: `1px solid ${showSettings ? accent : borderCol}`,
              backgroundColor: showSettings ? accent : innerBg,
              color: showSettings ? '#ffffff' : textSecondary,
              fontSize: '11px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {showSettings ? 'Done' : '⚙ Settings'}
          </button>
          <button
            type="button"
            onClick={collapsePanel}
            aria-label="Collapse AI bar"
            title="Minimize AI bar (Esc)"
            style={{
              width: '22px',
              height: '22px',
              borderRadius: '6px',
              border: `1px solid ${borderCol}`,
              backgroundColor: innerBg,
              color: textSecondary,
              fontSize: '11px',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            ✕
          </button>
        </div>
      </div>

      {showSettings ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '9px',
            backgroundColor: innerBg,
            borderRadius: '10px',
            border: `1px solid ${borderCol}`,
            padding: '10px 12px',
            maxHeight: '260px',
            overflowY: 'auto',
          }}
        >
          <div style={{ display: 'flex', gap: '6px' }}>
            {(
              [
                ['gemini', 'Gemini API'],
                ['venice', 'Venice.ai'],
                ['custom', 'Custom / Ollama'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setDraftProvider(id)}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  borderRadius: '7px',
                  border: `1px solid ${draftProvider === id ? accent : borderCol}`,
                  backgroundColor: draftProvider === id ? accent : panelBg,
                  color: draftProvider === id ? '#ffffff' : textPrimary,
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {draftProvider === 'gemini' && (
            <>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <select
                  value={draftGeminiModel}
                  onChange={e => setDraftGeminiModel(e.target.value)}
                  style={{
                    flex: 1,
                    minWidth: '180px',
                    padding: '6px 8px',
                    borderRadius: '7px',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: panelBg,
                    color: textPrimary,
                    fontSize: '12px',
                  }}
                >
                  {GEMINI_MODEL_OPTIONS.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <div
                  style={{
                    flex: 1,
                    minWidth: '180px',
                    display: 'flex',
                    gap: '6px',
                  }}
                >
                  <input
                    type="password"
                    value={draftGeminiKey}
                    onChange={e => setDraftGeminiKey(e.target.value)}
                    placeholder={
                      config?.hasGeminiKey
                        ? `Key saved (${config.geminiKeySource})`
                        : 'Paste Gemini API key'
                    }
                    style={{
                      flex: 1,
                      padding: '6px 8px',
                      borderRadius: '7px',
                      border: `1px solid ${borderCol}`,
                      backgroundColor: panelBg,
                      color: textPrimary,
                      fontSize: '12px',
                    }}
                  />
                  {config?.geminiKeySource === 'saved' && (
                    <button
                      type="button"
                      onClick={() => void handleClearKey('gemini')}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '7px',
                        border: `1px solid ${borderCol}`,
                        backgroundColor: panelBg,
                        color: textSecondary,
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={draftGeminiSearch}
                  onChange={e => setDraftGeminiSearch(e.target.checked)}
                />
                Enable Google Search &amp; URL context by default
              </label>
            </>
          )}

          {draftProvider === 'venice' && (
            <>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <input
                  list="inline-venice-models"
                  value={draftVeniceModel}
                  onChange={e => setDraftVeniceModel(e.target.value)}
                  placeholder="llama-3.3-70b"
                  style={{
                    flex: 1,
                    minWidth: '150px',
                    padding: '6px 8px',
                    borderRadius: '7px',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: panelBg,
                    color: textPrimary,
                    fontSize: '12px',
                  }}
                />
                <datalist id="inline-venice-models">
                  {VENICE_MODEL_OPTIONS.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </datalist>
                <div
                  style={{
                    flex: 1,
                    minWidth: '180px',
                    display: 'flex',
                    gap: '6px',
                  }}
                >
                  <input
                    type="password"
                    value={draftVeniceKey}
                    onChange={e => setDraftVeniceKey(e.target.value)}
                    placeholder={
                      config?.hasVeniceKey
                        ? `Key saved (${config.veniceKeySource})`
                        : 'Paste Venice.ai API key'
                    }
                    style={{
                      flex: 1,
                      padding: '6px 8px',
                      borderRadius: '7px',
                      border: `1px solid ${borderCol}`,
                      backgroundColor: panelBg,
                      color: textPrimary,
                      fontSize: '12px',
                    }}
                  />
                  {config?.veniceKeySource === 'saved' && (
                    <button
                      type="button"
                      onClick={() => void handleClearKey('venice')}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '7px',
                        border: `1px solid ${borderCol}`,
                        backgroundColor: panelBg,
                        color: textSecondary,
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={draftVeniceSearch}
                  onChange={e => setDraftVeniceSearch(e.target.checked)}
                />
                Enable Venice web search by default
              </label>
            </>
          )}

          {draftProvider === 'custom' && (
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <input
                type="text"
                value={draftCustomBaseUrl}
                onChange={e => setDraftCustomBaseUrl(e.target.value)}
                placeholder="http://localhost:11434/v1"
                style={{
                  flex: 2,
                  minWidth: '170px',
                  padding: '6px 8px',
                  borderRadius: '7px',
                  border: `1px solid ${borderCol}`,
                  backgroundColor: panelBg,
                  color: textPrimary,
                  fontSize: '12px',
                }}
              />
              <input
                type="text"
                value={draftCustomModel}
                onChange={e => setDraftCustomModel(e.target.value)}
                placeholder="llama3.2"
                style={{
                  flex: 1,
                  minWidth: '100px',
                  padding: '6px 8px',
                  borderRadius: '7px',
                  border: `1px solid ${borderCol}`,
                  backgroundColor: panelBg,
                  color: textPrimary,
                  fontSize: '12px',
                }}
              />
              <input
                type="password"
                value={draftCustomKey}
                onChange={e => setDraftCustomKey(e.target.value)}
                placeholder="API key (optional)"
                style={{
                  flex: 1,
                  minWidth: '120px',
                  padding: '6px 8px',
                  borderRadius: '7px',
                  border: `1px solid ${borderCol}`,
                  backgroundColor: panelBg,
                  color: textPrimary,
                  fontSize: '12px',
                }}
              />
            </div>
          )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
              paddingTop: '2px',
            }}
          >
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '11.5px',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={draftIncludeAiLabel}
                  onChange={e => setDraftIncludeAiLabel(e.target.checked)}
                />
                Prefix AI replies with &quot;✦ AI (model):&quot;
              </label>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '11.5px',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={draftStripPii}
                  onChange={e => setDraftStripPii(e.target.checked)}
                />
                Redact emails/phones/URLs
              </label>
            </div>
            <button
              type="button"
              disabled={savingSettings}
              onClick={() => void handleSaveSettings()}
              style={{
                padding: '6px 12px',
                borderRadius: '7px',
                border: 'none',
                backgroundColor: accent,
                color: '#ffffff',
                fontSize: '12px',
                fontWeight: 600,
                cursor: savingSettings ? 'wait' : 'pointer',
              }}
            >
              {savingSettings ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Live Activity Swimlane */}
          {hasSwimlane && (
            <div
              style={{
                borderRadius: '10px',
                border: `1px solid ${borderCol}`,
                backgroundColor: innerBg,
                overflow: 'hidden',
              }}
            >
              <button
                type="button"
                onClick={() => setSwimlaneCollapsed(c => !c)}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: 'none',
                  backgroundColor: 'transparent',
                  color: textPrimary,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  cursor: 'pointer',
                  fontSize: '11.5px',
                  textAlign: 'left',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '7px',
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      width: '7px',
                      height: '7px',
                      borderRadius: '999px',
                      flexShrink: 0,
                      backgroundColor: loading ? accent : successCol,
                      animation: loading
                        ? 'signalAiPulseInline 1.2s ease-in-out infinite'
                        : undefined,
                    }}
                  />
                  <span
                    style={{
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {loading
                      ? statusLabel || 'Working…'
                      : `${statusLabel || 'Done'}${
                          thoughtCount > 0 || searchCount > 0 || urlCount > 0
                            ? ` · ${[
                                thoughtCount > 0
                                  ? `${thoughtCount} thought${thoughtCount > 1 ? 's' : ''}`
                                  : null,
                                searchCount > 0
                                  ? `${searchCount} search${searchCount > 1 ? 'es' : ''}`
                                  : null,
                                urlCount > 0
                                  ? `${urlCount} link${urlCount > 1 ? 's' : ''}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(', ')}`
                            : ''
                        }`}
                  </span>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '7px',
                    color: textSecondary,
                    fontSize: '11px',
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {formatSeconds(
                      loading ? elapsedMs : (meta?.latencyMs ?? elapsedMs)
                    )}
                    {!loading && meta?.usage?.thoughtTokens
                      ? ` · ${meta.usage.thoughtTokens} thought tok`
                      : ''}
                  </span>
                  <span>{swimlaneCollapsed ? '▸' : '▾'}</span>
                </div>
              </button>

              {!swimlaneCollapsed && (
                <div
                  ref={swimlaneScrollRef}
                  style={{
                    maxHeight: '170px',
                    overflowY: 'auto',
                    padding: '2px 10px 10px 10px',
                    borderTop: `1px solid ${borderCol}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '7px',
                  }}
                >
                  {steps.length === 0 && loading && (
                    <div
                      style={{
                        paddingTop: '6px',
                        fontSize: '11.5px',
                        color: textSecondary,
                      }}
                    >
                      Waiting for {activeModelName}…
                    </div>
                  )}

                  {steps.map((step, sIdx) => {
                    const isLast = sIdx === steps.length - 1;
                    const isRunning = step.status === 'running';
                    const stepDuration =
                      (step.endedAt ?? nowMs) - step.startedAt;
                    const isStepCollapsed = Boolean(collapsedSteps[step.index]);

                    let title = step.label ?? 'Step';
                    let icon = '•';
                    let dotColor = isRunning ? accent : successCol;

                    if (step.stepType === 'thought') {
                      const heading = extractLatestThoughtHeading(
                        step.thoughtText
                      );
                      title =
                        heading || (isRunning ? 'Thinking…' : 'Thought summary');
                      icon = '🧠';
                      dotColor = isRunning ? thoughtAccent : successCol;
                    } else if (step.stepType === 'google_search_call') {
                      title =
                        step.queries.length > 0
                          ? `Google Search (${step.queries.length})`
                          : 'Google Search';
                      icon = '🔍';
                    } else if (step.stepType === 'google_search_result') {
                      title =
                        step.sources.length > 0
                          ? `Search results (${step.sources.length})`
                          : step.status === 'error'
                            ? 'Search failed'
                            : 'Search results received';
                      icon = '📄';
                    } else if (step.stepType === 'url_context_call') {
                      title = 'Reading URL';
                      icon = '🌐';
                    } else if (step.stepType === 'url_context_result') {
                      title =
                        step.status === 'error'
                          ? 'Could not read URL'
                          : 'URL loaded';
                      icon = '✓';
                    }

                    if (step.status === 'error') {
                      dotColor = '#ef4444';
                    }

                    return (
                      <div
                        key={step.index}
                        style={{
                          display: 'flex',
                          gap: '8px',
                          paddingTop: sIdx === 0 ? '6px' : 0,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            width: '12px',
                            flexShrink: 0,
                          }}
                        >
                          <div
                            style={{
                              width: '7px',
                              height: '7px',
                              borderRadius: '999px',
                              marginTop: '5px',
                              backgroundColor: dotColor,
                              animation: isRunning
                                ? 'signalAiPulseInline 1.1s ease-in-out infinite'
                                : undefined,
                            }}
                          />
                          {!isLast && (
                            <div
                              style={{
                                flex: 1,
                                width: '1.5px',
                                backgroundColor: railCol,
                                marginTop: '3px',
                              }}
                            />
                          )}
                        </div>

                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '6px',
                            }}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setCollapsedSteps(prev => ({
                                  ...prev,
                                  [step.index]: !prev[step.index],
                                }))
                              }
                              style={{
                                border: 'none',
                                padding: 0,
                                background: 'transparent',
                                color: textPrimary,
                                fontSize: '11.5px',
                                fontWeight: 600,
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px',
                                textAlign: 'left',
                              }}
                            >
                              <span>{icon}</span>
                              <span>{title}</span>
                            </button>
                            <span
                              style={{
                                fontSize: '10.5px',
                                color: textSecondary,
                                flexShrink: 0,
                              }}
                            >
                              {formatSeconds(stepDuration)}
                            </span>
                          </div>

                          {!isStepCollapsed &&
                            step.stepType === 'thought' &&
                            step.thoughtText && (
                              <div
                                style={{
                                  fontSize: '11.5px',
                                  color: textSecondary,
                                  backgroundColor: panelBg,
                                  border: `1px solid ${borderCol}`,
                                  borderRadius: '7px',
                                  padding: '6px 8px',
                                }}
                              >
                                {renderThoughtBlocks(step.thoughtText)}
                              </div>
                            )}

                          {!isStepCollapsed && step.queries.length > 0 && (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '4px',
                              }}
                            >
                              {step.queries.map((q, qIdx) => (
                                <span
                                  key={qIdx}
                                  style={{
                                    fontSize: '11px',
                                    padding: '2px 7px',
                                    borderRadius: '5px',
                                    backgroundColor: panelBg,
                                    border: `1px solid ${borderCol}`,
                                    color: textPrimary,
                                  }}
                                >
                                  {q}
                                </span>
                              ))}
                            </div>
                          )}

                          {!isStepCollapsed && step.urls.length > 0 && (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '4px',
                              }}
                            >
                              {step.urls.map((u, uIdx) => (
                                <span
                                  key={uIdx}
                                  style={{
                                    fontSize: '11px',
                                    padding: '2px 7px',
                                    borderRadius: '5px',
                                    backgroundColor: panelBg,
                                    border: `1px solid ${borderCol}`,
                                    color: accent,
                                  }}
                                >
                                  {formatHost(u)}
                                </span>
                              ))}
                            </div>
                          )}

                          {!isStepCollapsed && step.sources.length > 0 && (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '4px',
                              }}
                            >
                              {step.sources.slice(0, 6).map((src, srcIdx) => (
                                <span
                                  key={srcIdx}
                                  title={src.url}
                                  style={{
                                    fontSize: '10.5px',
                                    padding: '2px 6px',
                                    borderRadius: '5px',
                                    backgroundColor: panelBg,
                                    border: `1px solid ${borderCol}`,
                                    color: textSecondary,
                                    maxWidth: '210px',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {src.title ||
                                    (src.url ? formatHost(src.url) : 'Source')}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Live token stream preview while generating */}
          {loading && streamingOutput && (
            <div
              ref={liveOutputRef}
              style={{
                borderRadius: '10px',
                border: `1px solid ${accent}`,
                backgroundColor: innerBg,
                padding: '9px 11px',
                fontSize: '13px',
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: '140px',
                overflowY: 'auto',
              }}
            >
              {livePrefix && (
                <div
                  style={{
                    fontSize: '11.5px',
                    fontWeight: 600,
                    color: accent,
                    marginBottom: '2px',
                  }}
                >
                  {livePrefix.trim()}
                </div>
              )}
              <span>{streamingOutput}</span>
              <span
                style={{
                  display: 'inline-block',
                  marginLeft: '2px',
                  color: accent,
                  animation: 'signalAiBlinkInline 0.9s steps(2, start) infinite',
                }}
              >
                ▍
              </span>
            </div>
          )}

          {/* Private Fact-Check / Review Card (non-destructive: keeps your draft intact!) */}
          {!loading && reviewOutput && (
            <div
              style={{
                borderRadius: '10px',
                border: `1px solid ${accent}`,
                backgroundColor: innerBg,
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  color: accent,
                }}
              >
                <span>✓ Private Fact-Check (your draft was not overwritten)</span>
                <button
                  type="button"
                  onClick={() => setReviewOutput('')}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: textSecondary,
                    fontSize: '11px',
                    cursor: 'pointer',
                  }}
                >
                  Dismiss
                </button>
              </div>
              <div
                style={{
                  fontSize: '12.5px',
                  lineHeight: 1.48,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  maxHeight: '170px',
                  overflowY: 'auto',
                }}
              >
                {reviewOutput}
              </div>
              <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(reviewOutput);
                    setCopiedReview(true);
                    setTimeout(() => setCopiedReview(false), 1600);
                  }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '7px',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: panelBg,
                    color: textPrimary,
                    fontSize: '11.5px',
                    cursor: 'pointer',
                  }}
                >
                  {copiedReview ? 'Copied!' : 'Copy'}
                </button>
                {hasDraft && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!meta) return;
                      onSetComposerText(
                        applyAiPrefix(
                          reviewOutput,
                          meta.provider,
                          meta.model,
                          includeAiLabel
                        )
                      );
                      setReviewOutput('');
                    }}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '7px',
                      border: `1px solid ${borderCol}`,
                      backgroundColor: panelBg,
                      color: textSecondary,
                      fontSize: '11.5px',
                      cursor: 'pointer',
                    }}
                  >
                    Replace Draft
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (!meta) return;
                    const formatted = applyAiPrefix(
                      reviewOutput,
                      meta.provider,
                      meta.model,
                      includeAiLabel
                    );
                    const nextText = hasDraft
                      ? `${effectiveDraftText}\n\n${formatted}`
                      : formatted;
                    onSetComposerText(nextText);
                    setReviewOutput('');
                  }}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '7px',
                    border: 'none',
                    backgroundColor: accent,
                    color: '#ffffff',
                    fontSize: '11.5px',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {hasDraft ? 'Append to Draft' : 'Put in Reply Box'}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div
              style={{
                padding: '7px 10px',
                borderRadius: '8px',
                backgroundColor: isDark
                  ? 'rgba(239, 68, 68, 0.16)'
                  : 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                color: isDark ? '#fca5a5' : '#b91c1c',
                fontSize: '12px',
                whiteSpace: 'pre-wrap',
              }}
            >
              {error}
            </div>
          )}

          {/* Custom prompt input + Ask / Stop */}
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              ref={instructionInputRef}
              type="text"
              value={instruction}
              onChange={e => setInstruction(e.target.value)}
              onKeyDown={handleInstructionKeyDown}
              placeholder={
                hasQuote && hasDraft
                  ? 'Custom AI instruction on quote + draft… (Enter)'
                  : hasQuote
                    ? 'Ask AI about this quoted message… (Enter)'
                    : 'Ask AI about your draft… (Enter)'
              }
              style={{
                flex: 1,
                padding: '7px 11px',
                borderRadius: '9px',
                border: `1px solid ${borderCol}`,
                backgroundColor: innerBg,
                color: textPrimary,
                fontSize: '12.5px',
                outline: 'none',
              }}
            />
            {loading ? (
              <button
                type="button"
                onClick={() => {
                  cancelActiveStream();
                  setLoading(false);
                  setStatusLabel('Stopped');
                }}
                style={{
                  padding: '7px 12px',
                  borderRadius: '9px',
                  border: '1px solid rgba(239, 68, 68, 0.45)',
                  backgroundColor: isDark
                    ? 'rgba(239, 68, 68, 0.16)'
                    : 'rgba(239, 68, 68, 0.1)',
                  color: isDark ? '#fca5a5' : '#dc2626',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                ■ Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() =>
                  void startRun({
                    preset: instruction.trim()
                      ? 'custom'
                      : hasQuote
                        ? 'answer'
                        : 'answer-draft',
                    mode: 'insert',
                    customInstruction: instruction,
                  })
                }
                style={{
                  padding: '7px 13px',
                  borderRadius: '9px',
                  border: 'none',
                  backgroundColor: accent,
                  color: '#ffffff',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                Ask
              </button>
            )}
          </div>

          {/* Contextual Hint Chips + AI Label Toggle */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '6px',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
              {hintActions.map(action => (
                <button
                  key={action.id}
                  type="button"
                  disabled={loading}
                  title={action.hint}
                  onClick={() =>
                    void startRun({
                      preset: action.preset,
                      mode: action.mode,
                      useDraftAsInstruction: action.useDraftAsInstruction,
                    })
                  }
                  style={{
                    padding: '4px 9px',
                    borderRadius: '999px',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: innerBg,
                    color: textPrimary,
                    fontSize: '11.5px',
                    fontWeight: 600,
                    cursor: loading ? 'wait' : 'pointer',
                  }}
                >
                  {action.label}
                </button>
              ))}
            </div>

            {meta && !loading && lastRawReply && lastMode === 'insert' && (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '11.5px',
                  color: textSecondary,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={includeAiLabel}
                  onChange={e => {
                    const checked = e.target.checked;
                    setIncludeAiLabel(checked);
                    onSetComposerText(
                      applyAiPrefix(
                        lastRawReply,
                        meta.provider,
                        meta.model,
                        checked
                      )
                    );
                  }}
                />
                <span>✦ AI label</span>
              </label>
            )}
          </div>
        </>
      )}
    </div>
  );
}
