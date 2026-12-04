'use strict';

// context.js — token estimation, context budgeting, rolling auto-compaction.
// Chat transcripts are the source of truth. When a chat outgrows the budget,
// older turns are folded into a rolling summary (hidden from the UI) and only
// a bounded tail is re-fed to the engine. The transcript itself is never lost.

const CHARS_PER_TOKEN = 4;
const BUDGET = Math.max(2000, parseInt(process.env.CONTEXT_BUDGET_TOKENS || '96000', 10));
const TRIGGER = parseFloat(process.env.CONTEXT_TRIGGER || '0.9'); // compact at 90% full
const KEEP_RATIO = parseFloat(process.env.CONTEXT_KEEP_RATIO || '0.38'); // keep ~38% tail
const SUMMARY_INPUT_CHARS = Math.min(400_000, parseInt(process.env.COMPACT_INPUT_CHARS || '240000', 10));

function est(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}
function estMessage(m) {
  if (!m) return 0;
  let n = est(m.text);
  if (Array.isArray(m.images)) n += m.images.length * 850; // ~850 tokens per image
  return n;
}

function chatContextTokens(chat) {
  if (!chat) return 0;
  let n = est(chat.summary);
  const from = chat.compactedCount || 0;
  for (const m of chat.messages.slice(from)) n += estMessage(m);
  return n;
}

function budget() { return BUDGET; }

function needsCompaction(chat, extraText) {
  return chatContextTokens(chat) + est(extraText) > Math.floor(BUDGET * TRIGGER);
}

// Decide what to fold and how much tail to keep.
function planCompaction(chat) {
  const from = chat.compactedCount || 0;
  const msgs = chat.messages.slice(from);
  const keepBudget = Math.floor(BUDGET * KEEP_RATIO);
  let tailTokens = 0;
  let split = msgs.length;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const t = estMessage(msgs[i]);
    if (tailTokens + t > keepBudget) break;
    tailTokens += t;
    split = i;
  }
  // never fold an assistant reply without its user prompt; nudge split back
  while (split > 0 && split < msgs.length && msgs[split].role === 'assistant') split--;
  const fold = msgs.slice(0, split);
  return { fold, split, keepTokens: tailTokens, foldCount: from + fold.length };
}

function buildSummaryPrompt(chat, fold) {
  const body = fold.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n');
  const prior = chat.summary ? `Existing summary of earlier conversation:\n${chat.summary}\n\n` : '';
  const prompt =
    'You are compacting a chat so it can continue without the original transcript. ' +
    'Write one dense rolling summary that preserves everything needed to continue: ' +
    'user goals, preferences, names, facts, decisions, code, errors, and open questions. ' +
    'No preamble, no markdown fences. Keep it under 1200 words.\n\n' +
    prior +
    'New conversation to fold in:\n' +
    body;
  return prompt.length > SUMMARY_INPUT_CHARS ? prompt.slice(prompt.length - SUMMARY_INPUT_CHARS) : prompt;
}

// Apply a summary and report tokens saved.
function applyCompaction(chat, plan, summaryText) {
  const before = chatContextTokens(chat);
  const oldSummaryTokens = est(chat.summary);
  chat.summary = String(summaryText || '').trim();
  chat.compactedCount = plan.foldCount;
  chat.compactionCount = (chat.compactionCount || 0) + 1;
  chat.compactedAt = Date.now();
  const after = chatContextTokens(chat);
  const saved = Math.max(0, before - after);
  chat.tokensSaved = (chat.tokensSaved || 0) + saved;
  return { before, after, saved, summaryTokens: est(chat.summary), oldSummaryTokens };
}

function contextInfo(chat) {
  const used = chatContextTokens(chat);
  return {
    used,
    budget: BUDGET,
    percent: Math.min(100, Math.round((used / BUDGET) * 1000) / 10),
    saved: chat ? chat.tokensSaved || 0 : 0,
    compactions: chat ? chat.compactionCount || 0 : 0,
    summaryTokens: chat ? est(chat.summary) : 0,
    compactedMessages: chat ? chat.compactedCount || 0 : 0,
  };
}

module.exports = {
  CHARS_PER_TOKEN, est, estMessage, chatContextTokens, budget,
  needsCompaction, planCompaction, buildSummaryPrompt, applyCompaction, contextInfo,
};
