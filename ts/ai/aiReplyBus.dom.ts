// Copyright 2026 Signal AI Integration (Local Fork)
// SPDX-License-Identifier: AGPL-3.0-only

export type OpenAskAiPayload = Readonly<{
  conversationId: string;
  messageId: string;
  messageText: string;
  canReply: boolean;
  onQuoteReply: () => void;
}>;

export type InsertAiReplyPayload = Readonly<{
  conversationId: string;
  text: string;
}>;

type OpenListener = (payload: OpenAskAiPayload) => void;
type InsertListener = (payload: InsertAiReplyPayload) => void;

const openListeners = new Set<OpenListener>();
const insertListeners = new Set<InsertListener>();

export function openAskAiModal(payload: OpenAskAiPayload): void {
  for (const listener of openListeners) {
    listener(payload);
  }
}

export function subscribeOpenAskAi(listener: OpenListener): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function emitInsertAiReply(payload: InsertAiReplyPayload): void {
  for (const listener of insertListeners) {
    listener(payload);
  }
}

export function subscribeInsertAiReply(listener: InsertListener): () => void {
  insertListeners.add(listener);
  return () => {
    insertListeners.delete(listener);
  };
}
