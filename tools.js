'use strict';

// tools.js — compatibility layer that turns the driven website into a
// tool-calling "model". OpenAI, Anthropic and Ollama wire formats are all
// normalized here; server.js does the transport and streaming.
//
// The upstream model is a chat website, not an API. We describe the tools in
// the prompt and ask for a single machine-readable line. Parsing is tolerant:
// sentinels, fenced JSON, raw JSON, OpenAI-shaped and flat tool calls all work.

const crypto = require('crypto');

const SENTINEL = '<<<TOOL_CALL>>>';
const TOOLS_BEGIN = '<<<TOOLS_JSON>>>';
const TOOLS_END = '<<<END_TOOLS_JSON>>>';
const MAX_TOOL_DESC = 4000;

function rid(prefix = 'call') {
  return prefix + '_' + crypto.randomBytes(12).toString('hex');
}

function oneLine(s, max = MAX_TOOL_DESC) {
  const v = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return v.length > max ? v.slice(0, max) + '…' : v;
}

/* ------------------------------------------------------------------ */
/* tool definitions                                                    */
/* ------------------------------------------------------------------ */

function normalizeTools(body) {
  const src = Array.isArray(body && body.tools)
    ? body.tools
    : Array.isArray(body && body.functions)
      ? body.functions.map((f) => ({ type: 'function', function: f }))
      : [];
  const out = [];
  const seen = new Set();
  for (const t of src) {
    if (!t) continue;
    const fn = t.type === 'function' || t.function ? t.function : t;
    if (!fn || typeof fn.name !== 'string') continue;
    const name = fn.name.trim();
    if (!name || !/^[A-Za-z0-9_.:-]{1,128}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      description: oneLine(fn.description || ''),
      parameters: fn.parameters || fn.input_schema || { type: 'object', properties: {} },
      strict: !!fn.strict,
      type: 'function',
    });
  }
  return out;
}

// Anthropic tools -> OpenAI tools
function normalizeAnthropicTools(body) {
  const src = Array.isArray(body && body.tools) ? body.tools : [];
  return normalizeTools({
    tools: src.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema || t.parameters,
      },
    })),
  });
}

function normalizeToolChoice(choice, tools) {
  if (!choice) return { type: tools.length ? 'auto' : 'none', name: null };
  if (typeof choice === 'string') {
    const c = choice.toLowerCase();
    if (c === 'required' || c === 'any') {
      return { type: 'required', name: tools.length === 1 ? tools[0].name : null };
    }
    if (c === 'none') return { type: 'none', name: null };
    return { type: 'auto', name: null };
  }
  if (typeof choice === 'object') {
    const fn = choice.function || choice;
    const name = fn && fn.name ? String(fn.name) : (choice.name ? String(choice.name) : null);
    if (name) return { type: 'specific', name };
    if (choice.type === 'any') return { type: 'required', name: null };
    if (choice.type === 'none') return { type: 'none', name: null };
  }
  return { type: tools.length ? 'auto' : 'none', name: null };
}

function protocol(tools, choice = { type: 'auto' }, parallel = true) {
  if (!tools.length || choice.type === 'none') return '';
  const defs = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const force =
    choice.type === 'specific'
      ? `You MUST call the tool "${choice.name}" in this reply.`
      : choice.type === 'required'
        ? 'You MUST call at least one tool in this reply.'
        : 'Call a tool only when it genuinely helps.';
  return [
    'TOOL CALLING PROTOCOL',
    'You are connected to tools. Tool definitions (JSON):',
    TOOLS_BEGIN,
    JSON.stringify(defs),
    TOOLS_END,
    '',
    'To call one or more tools, your ENTIRE reply must be exactly one line:',
    SENTINEL + '{"tool_calls":[{"name":"tool_name","arguments":{"key":"value"}}]}',
    'Rules:',
    '- Use only tools listed above. Never invent a tool.',
    '- "arguments" must be a JSON object matching the tool schema.',
    '- Put multiple calls in the same tool_calls array' + (parallel ? '.' : '; call at most one tool.'),
    '- Never invent a tool result. Stop after the tool call and wait for the result.',
    '- If no tool is needed, answer the user normally without the sentinel.',
    force,
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* message normalization (OpenAI shape)                                */
/* ------------------------------------------------------------------ */

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') return p.text || '';
        if (p.type === 'tool_result') return textFromContent(p.content);
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

function imagesFromContent(content) {
  const out = [];
  if (!Array.isArray(content)) return out;
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'image_url' || p.type === 'input_image' || p.type === 'image') {
      const raw = p.image_url || p.url || p.source || p;
      let url = '';
      if (typeof raw === 'string') url = raw;
      else if (raw && typeof raw.url === 'string') url = raw.url;
      else if (raw && raw.type === 'base64' && raw.data) {
        url = 'data:' + (raw.media_type || 'image/png') + ';base64,' + raw.data;
      }
      if (url) out.push({ dataUrl: url, name: p.name || p.filename || 'image' });
    }
  }
  return out;
}

function normalizeCalls(m) {
  const raw = Array.isArray(m.tool_calls)
    ? m.tool_calls
    : m.function_call
      ? [{ id: rid(), type: 'function', function: m.function_call }]
      : [];
  const calls = [];
  for (const c of raw) {
    if (!c) continue;
    const fn = c.function || c;
    const name = fn.name || c.name;
    if (!name) continue;
    let args = fn.arguments !== undefined ? fn.arguments
      : fn.parameters !== undefined ? fn.parameters
        : c.arguments !== undefined ? c.arguments
          : c.parameters !== undefined ? c.parameters
            : c.input;
    if (args == null) args = {};
    if (typeof args !== 'string') {
      try { args = JSON.stringify(args); } catch { args = '{}'; }
    }
    calls.push({ id: c.id || rid(), name: String(name), arguments: args });
  }
  return calls;
}

function canonicalizeMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'developer' ? 'system' : m.role;
    if (role === 'system') {
      const t = textFromContent(m.content);
      if (t.trim()) out.push({ role: 'system', text: t.trim(), images: [], calls: [] });
      continue;
    }
    if (role === 'assistant') {
      const text = textFromContent(m.content);
      const calls = normalizeCalls(m);
      if (text.trim() || calls.length) {
        out.push({ role: 'assistant', text: text.trim(), images: [], calls });
      }
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const t = textFromContent(m.content);
      out.push({
        role: 'tool',
        text: t.trim(),
        images: [],
        calls: [],
        toolCallId: m.tool_call_id || m.tool_use_id || '',
        name: m.name || '',
      });
      continue;
    }
    // user (and anything unknown treated as user)
    const text = textFromContent(m.content);
    const images = imagesFromContent(m.content);
    if (text.trim() || images.length) {
      out.push({ role: 'user', text: text.trim(), images, calls: [] });
    }
  }
  return out;
}

function renderMessage(m) {
  if (m.role === 'assistant') {
    const bits = [];
    if (m.text) bits.push(m.text);
    if (m.calls && m.calls.length) {
      bits.push(SENTINEL + JSON.stringify({
        tool_calls: m.calls.map((c) => ({ name: c.name, arguments: safeJson(c.arguments) })),
      }));
    }
    return 'Assistant: ' + bits.join('\n');
  }
  if (m.role === 'tool') {
    const label = m.toolCallId ? ` (id: ${m.toolCallId})` : m.name ? ` (${m.name})` : '';
    return `Tool result${label}: ${m.text || '(empty)'}`;
  }
  if (m.role === 'system') return 'System: ' + m.text;
  const imgs = m.images && m.images.length
    ? `\n[user attached ${m.images.length} image${m.images.length > 1 ? 's' : ''}]`
    : '';
  return 'User: ' + (m.text || '') + imgs;
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

function renderConversation(canon) {
  return canon.filter((m) => m.role !== 'system').map(renderMessage).join('\n\n');
}

function systemText(canon) {
  return canon.filter((m) => m.role === 'system').map((m) => m.text).join('\n\n');
}

/* ------------------------------------------------------------------ */
/* prompts                                                             */
/* ------------------------------------------------------------------ */

function responseFormatNote(responseFormat) {
  if (!responseFormat || typeof responseFormat !== 'object') return '';
  if (responseFormat.type === 'json_object') {
    return 'OUTPUT FORMAT: Return ONLY a valid JSON object. No prose, no markdown fences.';
  }
  if (responseFormat.type === 'json_schema' && responseFormat.json_schema) {
    const js = responseFormat.json_schema;
    const schema = js.schema || js;
    return 'OUTPUT FORMAT: Return ONLY JSON that conforms to this schema. No prose, no markdown fences.\n' +
      JSON.stringify(schema).slice(0, 12000);
  }
  return '';
}

function buildFullPrompt(messages, tools, choice, opts = {}) {
  const canon = canonicalizeMessages(messages);
  const sys = systemText(canon);
  const toolText = protocol(tools, choice, opts.parallel !== false);
  const fmt = responseFormatNote(opts.responseFormat);
  const convo = renderConversation(canon);
  const parts = [];
  if (sys) parts.push('[SYSTEM INSTRUCTIONS]\n' + sys + '\n[/SYSTEM INSTRUCTIONS]');
  if (toolText) parts.push('[TOOL CALLING PROTOCOL]\n' + toolText + '\n[/TOOL CALLING PROTOCOL]');
  if (fmt) parts.push('[OUTPUT FORMAT]\n' + fmt + '\n[/OUTPUT FORMAT]');
  parts.push('[CONVERSATION]\n' + convo + '\n[/CONVERSATION]');
  parts.push('Continue the conversation. Respond to the latest message now.');
  return parts.join('\n\n');
}

function buildDeltaPrompt(deltaMessages, tools, choice, opts = {}) {
  const canon = canonicalizeMessages(deltaMessages);
  const toolText = protocol(tools, choice, opts.parallel !== false);
  const fmt = responseFormatNote(opts.responseFormat);
  const parts = [];
  if (toolText) parts.push('[TOOL REMINDER]\n' + toolText + '\n[/TOOL REMINDER]');
  if (fmt) parts.push('[OUTPUT FORMAT]\n' + fmt + '\n[/OUTPUT FORMAT]');
  const convo = renderConversation(canon) || 'User: Continue.';
  parts.push('[NEW MESSAGES]\n' + convo + '\n[/NEW MESSAGES]');
  parts.push('Act on the newest message using the conversation so far. Respond now.');
  return parts.join('\n\n');
}

function lastUserText(messages) {
  const canon = canonicalizeMessages(messages);
  for (let i = canon.length - 1; i >= 0; i--) {
    if (canon[i].role === 'user' && canon[i].text) return canon[i].text;
  }
  return '';
}

function lastUserImages(messages) {
  const canon = canonicalizeMessages(messages);
  const last = canon[canon.length - 1];
  return last && last.role === 'user' ? (last.images || []) : [];
}

function fingerprint(messages) {
  const canon = canonicalizeMessages(messages);
  const stable = canon.map((m) => [
    m.role,
    m.text || '',
    (m.images || []).map((i) => i.dataUrl || '').join(','),
    (m.calls || []).map((c) => [c.id, c.name, c.arguments]).join('|'),
    m.toolCallId || '',
    m.name || '',
  ]);
  return crypto.createHash('sha1').update(JSON.stringify(stable)).digest('hex');
}

/* ------------------------------------------------------------------ */
/* tool-call detection                                                 */
/* ------------------------------------------------------------------ */

function balancedJson(s, start) {
  const open = s[start];
  if (open !== '{' && open !== '[') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function firstJson(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' || text[i] === '[') {
      const j = balancedJson(text, i);
      if (j) {
        try { return { raw: j, value: JSON.parse(j), at: i }; } catch {}
      }
    }
  }
  return null;
}

function pickCalls(value, tools, choice) {
  const items = [];
  if (Array.isArray(value)) items.push(...value);
  else if (value && typeof value === 'object') {
    if (Array.isArray(value.tool_calls)) items.push(...value.tool_calls);
    else if (Array.isArray(value.calls)) items.push(...value.calls);
    else if (Array.isArray(value.function_calls)) items.push(...value.function_calls);
    else if (value.name || value.tool || (value.function && value.function.name)) items.push(value);
    else if (Array.isArray(value.content)) {
      for (const c of value.content) items.push(c);
    }
  }
  const allowed = new Set(tools.map((t) => t.name));
  const calls = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const fn = it.function || it;
    const name = fn.name || it.tool || it.tool_name || it.name;
    if (!name || typeof name !== 'string') continue;
    if (tools.length && !allowed.has(name)) continue;
    if (choice && choice.type === 'specific' && choice.name && name !== choice.name) continue;
    let args = fn.arguments !== undefined ? fn.arguments
      : fn.parameters !== undefined ? fn.parameters
        : fn.input !== undefined ? fn.input
          : it.arguments !== undefined ? it.arguments
            : it.parameters !== undefined ? it.parameters
              : it.input;
    if (args == null) args = {};
    if (typeof args === 'string') {
      const t = args.trim();
      if (!t) args = {};
      else {
        try { args = JSON.parse(t); } catch { args = { _raw: t }; }
      }
    }
    if (typeof args !== 'object' || Array.isArray(args)) args = { value: args };
    calls.push({
      id: it.id || (it.tool_use_id || rid()),
      name,
      arguments: JSON.stringify(args),
      args,
    });
  }
  return calls;
}

const MARKERS = [
  SENTINEL,
  '<<TOOL_CALL>>',
  '[TOOL_CALL]',
  '<<tool_call>>',
  '<tool_call>',
  'TOOL_CALL:',
  'TOOL CALL:',
];

function detectToolCalls(text, tools, choice) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  if (!raw.trim() || !tools.length || (choice && choice.type === 'none')) return null;

  let markerAt = -1;
  let markerLen = 0;
  for (const mk of MARKERS) {
    const i = raw.toLowerCase().indexOf(mk.toLowerCase());
    if (i !== -1 && (markerAt === -1 || i < markerAt)) {
      markerAt = i;
      markerLen = mk.length;
    }
  }

  if (markerAt !== -1) {
    const after = raw.slice(markerAt + markerLen);
    const j = firstJson(after);
    if (j) {
      const calls = pickCalls(j.value, tools, choice);
      if (calls.length) {
        const before = raw.slice(0, markerAt).trim();
        const afterJson = after.slice(j.at + j.raw.length).trim();
        const clean = [before, afterJson].filter(Boolean).join('\n').trim();
        return { calls, text: clean };
      }
    }
    // sentinel present but malformed / no JSON: strip it from display
    return { calls: [], text: raw.slice(0, markerAt).trim() };
  }

  // fenced JSON blocks
  const fenceRe = /```(?:json|tool|tool_call)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(raw))) {
    try {
      const value = JSON.parse(m[1].trim());
      const calls = pickCalls(value, tools, choice);
      if (calls.length) {
        const clean = (raw.slice(0, m.index) + raw.slice(m.index + m[0].length)).trim();
        return { calls, text: clean };
      }
    } catch {}
  }

  // raw JSON starting at the first brace
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const value = JSON.parse(trimmed);
      const calls = pickCalls(value, tools, choice);
      if (calls.length) return { calls, text: '' };
    } catch {}
  }

  // JSON embedded after a short preamble
  if (markerAt === -1 && /tool_calls|tool_call|"arguments"|"parameters"/i.test(raw)) {
    const j = firstJson(raw);
    if (j) {
      try {
        const calls = pickCalls(JSON.parse(j.raw), tools, choice);
        if (calls.length) return { calls, text: raw.slice(0, j.at).trim() };
      } catch {}
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Anthropic conversion                                                */
/* ------------------------------------------------------------------ */

function blockText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (!b) return '';
      if (typeof b === 'string') return b;
      if (b.type === 'text') return b.text || '';
      if (b.type === 'tool_result') return blockText(b.content);
      if (b.type === 'image') return '[image]';
      if (b.type === 'document') return '[document]';
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

function fromAnthropic(body) {
  const messages = [];
  for (const m of Array.isArray(body && body.messages) ? body.messages : []) {
    if (!m) continue;
    const content = m.content;
    if (typeof content === 'string') {
      messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (m.role === 'assistant') {
      const texts = [];
      const calls = [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'text') texts.push(b.text || '');
        else if (b.type === 'tool_use') {
          calls.push({
            id: b.id || rid('toolu'),
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
          });
        }
      }
      const msg = { role: 'assistant', content: texts.join('\n') };
      if (calls.length) msg.tool_calls = calls;
      messages.push(msg);
    } else {
      const parts = [];
      const toolMsgs = [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'text') parts.push({ type: 'text', text: b.text || '' });
        else if (b.type === 'image') {
          const src = b.source || {};
          let url = '';
          if (src.type === 'base64' && src.data) url = `data:${src.media_type || 'image/png'};base64,${src.data}`;
          else if (src.type === 'url') url = src.url || '';
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        } else if (b.type === 'tool_result') {
          toolMsgs.push({
            role: 'tool',
            tool_call_id: b.tool_use_id || '',
            content: blockText(b.content) || '(empty)',
          });
        }
      }
      const hasText = parts.some((p) => p.type === 'text' && p.text.trim());
      const hasImage = parts.some((p) => p.type === 'image_url');
      if (hasText || hasImage) {
        messages.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
      }
      messages.push(...toolMsgs);
    }
  }

  const tools = normalizeAnthropicTools(body);
  let choice = body && body.tool_choice;
  let normalizedChoice;
  if (choice && typeof choice === 'object') {
    if (choice.type === 'any') normalizedChoice = { type: 'required', name: tools.length === 1 ? tools[0].name : null };
    else if (choice.type === 'tool') normalizedChoice = { type: 'specific', name: choice.name };
    else if (choice.type === 'none') normalizedChoice = { type: 'none', name: null };
    else normalizedChoice = { type: 'auto', name: null };
  } else {
    normalizedChoice = normalizeToolChoice(choice, tools);
  }

  return {
    messages,
    tools,
    choice: normalizedChoice,
    systemText: blockText(body && body.system).trim(),
    images: lastUserImages(messages),
  };
}

function anthropicContent(text, calls) {
  const blocks = [];
  if (text && String(text).trim()) blocks.push({ type: 'text', text: String(text) });
  for (const c of calls || []) {
    blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || safeJson(c.arguments) });
  }
  if (!blocks.length) blocks.push({ type: 'text', text: '' });
  return blocks;
}

/* ------------------------------------------------------------------ */
/* miscellaneous                                                       */
/* ------------------------------------------------------------------ */

function normalizeStop(stop) {
  if (typeof stop === 'string') return [stop];
  if (Array.isArray(stop)) return stop.filter((s) => typeof s === 'string' && s).slice(0, 8);
  return [];
}

function applyStop(text, stop) {
  let out = String(text || '');
  let hit = null;
  for (const s of normalizeStop(stop)) {
    const i = out.indexOf(s);
    if (i !== -1 && (hit === null || i < hit.at)) hit = { at: i, s };
  }
  if (hit) out = out.slice(0, hit.at);
  return { text: out, stopped: !!hit, stop: hit ? hit.s : null };
}

function stripFences(text) {
  const t = String(text || '').trim();
  const m = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(t);
  if (m) return m[1].trim();
  return t;
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

function sseData(res, event, payload) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  return true;
}

module.exports = {
  SENTINEL,
  TOOLS_BEGIN,
  TOOLS_END,
  rid,
  normalizeTools,
  normalizeAnthropicTools,
  normalizeToolChoice,
  protocol,
  canonicalizeMessages,
  buildFullPrompt,
  buildDeltaPrompt,
  lastUserText,
  lastUserImages,
  fingerprint,
  detectToolCalls,
  fromAnthropic,
  anthropicContent,
  normalizeStop,
  applyStop,
  stripFences,
  estimateTokens,
  sseData,
  textFromContent,
  safeJson,
};
