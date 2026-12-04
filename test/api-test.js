'use strict';

// End-to-end protocol tests against the mock engine.
// Validates OpenAI tools + streaming, Anthropic Messages + tools, Ollama,
// model metadata, session continuity and usage accounting.
//
//   node test/api-test.js
//
// No browser and no network required.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const PORT = 3200 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

const env = {
  ...process.env,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  ENGINE_MOCK: '1',
  ENGINE_MOCK_TOOL: 'weather',
  ENGINE_MOCK_TOOL_ARGS: '',
  CHATS_FILE: path.join(TMP, 'chats.json'),
  SETTINGS_FILE: path.join(TMP, 'settings.json'),
  USAGE_FILE: path.join(TMP, 'usage.json'),
  AUTH_TOKEN: '',
  LOG_LEVEL: 'error',
};

let child;
let authChild;
let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + name);
  } else {
    failed++;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}
function eq(a, b, name) { ok(a === b, name, `${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }

async function waitReady(base = BASE) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become ready: ' + base);
}

async function jsonReq(method, url, body, headers = {}) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, json, text };
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const ev = { event: 'message', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev.event = line.slice(6).trim();
      else if (line.startsWith('data:')) ev.data += line.slice(5).trim();
    }
    if (!ev.data) continue;
    if (ev.data === '[DONE]') { events.push({ event: 'done', data: '[DONE]' }); continue; }
    try { ev.json = JSON.parse(ev.data); } catch {}
    events.push(ev);
  }
  return events;
}

async function sseReq(url, body, headers = {}) {
  const r = await fetch(BASE + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, text, events: parseSse(text) };
}

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'weather',
    description: 'Get the current weather for a city',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name' },
        units: { type: 'string', enum: ['c', 'f'] },
      },
      required: ['city'],
    },
  },
};

(async () => {
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let boot = '';
  child.stdout.on('data', (d) => { boot += d.toString(); });
  child.stderr.on('data', (d) => { boot += d.toString(); });

  try {
    await waitReady();
    console.log('\n[1] model catalog & health');
    const models = await jsonReq('GET', '/v1/models');
    ok(models.status === 200, 'GET /v1/models returns 200');
    ok(Array.isArray(models.json.data) && models.json.data.length === 1, 'only one model is advertised');
    eq(models.json.data[0].id, 'gpt-6', 'model id is gpt-6');
    ok(models.json.data[0].supported_parameters.includes('tools'), 'supported_parameters includes tools');
    ok(models.json.data[0].capabilities.tools === true, 'capabilities.tools is true');
    const alias = await jsonReq('GET', '/v1/models/gpt-4o');
    eq(alias.json.canonical_id, 'gpt-6', 'model aliases resolve to gpt-6');
    ok(models.json.data[0].capabilities.responses_api === true, 'capabilities include the Responses API');
    const health = await jsonReq('GET', '/health');
    ok(health.status === 200 && health.json.api.tools === true, 'health reports tool support');
    ok(health.json.api.responses === true, 'health reports Responses API support');

    console.log('\n[2] OpenAI chat completions');
    const plain = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      messages: [{ role: 'user', content: 'Hello there' }],
    });
    eq(plain.status, 200, 'non-stream returns 200');
    ok(plain.json.choices[0].message.content.includes('Mock engine reply'), 'non-stream content is present');
    eq(plain.json.choices[0].finish_reason, 'stop', 'non-stream finish_reason is stop');
    ok(plain.json.usage.prompt_tokens > 0, 'usage is reported');

    console.log('\n[3] OpenAI tool calling + session follow-up');
    const toolRes = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      user: 'tool-session-1',
      messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
      tools: [WEATHER_TOOL],
      tool_choice: 'auto',
    });
    eq(toolRes.status, 200, 'tool request returns 200');
    eq(toolRes.json.choices[0].finish_reason, 'tool_calls', 'finish_reason is tool_calls');
    ok(Array.isArray(toolRes.json.choices[0].message.tool_calls), 'message.tool_calls is an array');
    const call = toolRes.json.choices[0].message.tool_calls[0];
    eq(call.function.name, 'weather', 'tool name is weather');
    ok(call.id && call.id.startsWith('call_'), 'tool call has an id');
    let args = {};
    try { args = JSON.parse(call.function.arguments); } catch {}
    eq(args.city, 'Paris', 'tool arguments include city=Paris');

    const follow = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      user: 'tool-session-1',
      messages: [
        { role: 'user', content: 'What is the weather in Paris?' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: '{"temp_c":21,"sky":"sunny"}' },
      ],
      tools: [WEATHER_TOOL],
    });
    eq(follow.status, 200, 'tool follow-up returns 200');
    ok(follow.json.choices[0].message.content.includes('used the tool result'), 'follow-up uses the tool result');
    eq(follow.json.choices[0].finish_reason, 'stop', 'follow-up finish_reason is stop');

    console.log('\n[4] OpenAI streaming tool calls');
    const streamTool = await sseReq('/v1/chat/completions', {
      model: 'gpt-6',
      user: 'tool-stream-1',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Weather in Paris? Use the tool.' }],
      tools: [WEATHER_TOOL],
    });
    eq(streamTool.status, 200, 'stream returns 200');
    const chunks = streamTool.events.filter((e) => e.json && e.json.object === 'chat.completion.chunk');
    ok(chunks.length > 0, 'received streaming chunks');
    const names = chunks.flatMap((e) => (e.json.choices?.[0]?.delta?.tool_calls || []).map((t) => t.function?.name).filter(Boolean));
    ok(names.includes('weather'), 'streamed tool_calls include the name');
    const argText = chunks.flatMap((e) => (e.json.choices?.[0]?.delta?.tool_calls || []).map((t) => t.function?.arguments || '')).join('');
    ok(argText.includes('Paris'), 'streamed tool arguments include Paris');
    const finishes = chunks.map((e) => e.json.choices?.[0]?.finish_reason).filter(Boolean);
    ok(finishes.includes('tool_calls'), 'streamed finish_reason is tool_calls');
    const streamedContent = chunks.flatMap((e) => (e.json.choices?.[0]?.delta?.content || '')).join('');
    ok(!streamedContent.includes('<<<TOOL_CALL>>>'), 'tool sentinel is not leaked as content');
    ok(streamTool.events.some((e) => e.event === 'done'), 'stream ends with [DONE]');
    const usageChunk = chunks.find((e) => e.json.usage);
    ok(!!usageChunk, 'stream_options.include_usage emits usage');

    console.log('\n[5] Anthropic Messages API');
    const anth = await jsonReq('POST', '/v1/messages', {
      model: 'gpt-6',
      max_tokens: 512,
      metadata: { user_id: 'claude-session-1' },
      messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
      tools: [{
        name: 'weather',
        description: 'Get the current weather for a city',
        input_schema: WEATHER_TOOL.function.parameters,
      }],
    });
    eq(anth.status, 200, 'anthropic non-stream returns 200');
    eq(anth.json.type, 'message', 'anthropic type is message');
    eq(anth.json.stop_reason, 'tool_use', 'anthropic stop_reason is tool_use');
    const anthTool = (anth.json.content || []).find((b) => b.type === 'tool_use');
    ok(!!anthTool, 'anthropic content includes tool_use');
    if (anthTool) eq(anthTool.input.city, 'Paris', 'anthropic tool input has city=Paris');

    const anthFollow = await jsonReq('POST', '/v1/messages', {
      model: 'gpt-6',
      max_tokens: 512,
      metadata: { user_id: 'claude-session-1' },
      messages: [
        { role: 'user', content: 'What is the weather in Paris?' },
        { role: 'assistant', content: [anthTool] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: anthTool.id, content: '21C and sunny' }] },
      ],
      tools: [{
        name: 'weather',
        description: 'Get the current weather for a city',
        input_schema: WEATHER_TOOL.function.parameters,
      }],
    });
    eq(anthFollow.status, 200, 'anthropic follow-up returns 200');
    eq(anthFollow.json.stop_reason, 'end_turn', 'anthropic follow-up stop_reason is end_turn');
    ok((anthFollow.json.content || []).some((b) => b.type === 'text' && b.text.includes('used the tool result')), 'anthropic follow-up uses the result');

    const anthStream = await sseReq('/v1/messages', {
      model: 'gpt-6',
      max_tokens: 512,
      stream: true,
      metadata: { user_id: 'claude-stream-1' },
      messages: [{ role: 'user', content: 'Weather in Paris? Use the tool.' }],
      tools: [{
        name: 'weather',
        description: 'Get the current weather for a city',
        input_schema: WEATHER_TOOL.function.parameters,
      }],
    });
    eq(anthStream.status, 200, 'anthropic stream returns 200');
    const evNames = new Set(anthStream.events.map((e) => e.event));
    ok(evNames.has('message_start'), 'anthropic stream has message_start');
    ok(evNames.has('content_block_start'), 'anthropic stream has content_block_start');
    ok(evNames.has('content_block_delta'), 'anthropic stream has content_block_delta');
    ok(evNames.has('content_block_stop'), 'anthropic stream has content_block_stop');
    ok(evNames.has('message_delta'), 'anthropic stream has message_delta');
    ok(evNames.has('message_stop'), 'anthropic stream has message_stop');
    const toolStart = anthStream.events.find((e) => e.json && e.json.type === 'content_block_start' && e.json.content_block?.type === 'tool_use');
    ok(!!toolStart, 'anthropic stream starts a tool_use block');
    const inputDelta = anthStream.events.filter((e) => e.json && e.json.type === 'content_block_delta' && e.json.delta?.type === 'input_json_delta').map((e) => e.json.delta.partial_json).join('');
    ok(inputDelta.includes('Paris'), 'anthropic stream includes tool JSON delta');
    const msgDelta = anthStream.events.find((e) => e.json && e.json.type === 'message_delta');
    eq(msgDelta && msgDelta.json.delta.stop_reason, 'tool_use', 'anthropic stream stop_reason is tool_use');

    const count = await jsonReq('POST', '/v1/messages/count_tokens', {
      messages: [{ role: 'user', content: 'Count these tokens please' }],
    });
    ok(count.status === 200 && count.json.input_tokens > 0, 'count_tokens returns input_tokens');

    const anthAlias = await jsonReq('POST', '/messages', {
      model: 'gpt-6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'Hello without the v1 prefix' }],
    });
    eq(anthAlias.status, 200, '/messages alias returns 200');
    eq(anthAlias.json.type, 'message', '/messages alias returns an Anthropic message');

    const countAlias = await jsonReq('POST', '/messages/count_tokens', {
      messages: [{ role: 'user', content: 'Alias token count' }],
    });
    ok(countAlias.status === 200 && countAlias.json.input_tokens > 0,
      '/messages/count_tokens alias returns input_tokens');

    console.log('\n[6] Ollama compatibility');
    const tags = await jsonReq('GET', '/api/tags');
    eq(tags.status, 200, 'GET /api/tags returns 200');
    eq(tags.json.models[0].name, 'gpt-6:latest', 'Ollama model name is gpt-6:latest');
    const show = await jsonReq('POST', '/api/show', { model: 'gpt-6' });
    ok(show.json.capabilities.includes('tools'), 'Ollama show advertises tools');

    const ollama = await jsonReq('POST', '/api/chat', {
      model: 'gpt-6',
      stream: false,
      messages: [{ role: 'user', content: 'Hello Ollama' }],
    });
    eq(ollama.status, 200, 'Ollama non-stream returns 200');
    ok(ollama.json.message.content.includes('Mock engine reply'), 'Ollama returns content');
    eq(ollama.json.done, true, 'Ollama done is true');

    const ollamaTool = await jsonReq('POST', '/api/chat', {
      model: 'gpt-6',
      stream: false,
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
      tools: [WEATHER_TOOL],
    });
    eq(ollamaTool.status, 200, 'Ollama tool request returns 200');
    ok(Array.isArray(ollamaTool.json.message.tool_calls) && ollamaTool.json.message.tool_calls.length === 1, 'Ollama returns tool_calls');
    eq(ollamaTool.json.message.tool_calls[0].function.name, 'weather', 'Ollama tool name is weather');

    const gen = await jsonReq('POST', '/api/generate', { model: 'gpt-6', prompt: 'Say hi', stream: false });
    eq(gen.status, 200, 'Ollama generate returns 200');
    ok(typeof gen.json.response === 'string' && gen.json.response.includes('Mock engine reply'), 'Ollama generate uses the response field');
    eq(gen.json.done, true, 'Ollama generate done is true');
    ok(!gen.json.message, 'Ollama generate does not use the chat message shape');

    const genStream = await jsonReq('POST', '/api/generate', { model: 'gpt-6', prompt: 'Say hi', stream: true });
    eq(genStream.status, 200, 'Ollama generate stream returns 200');
    const genLines = genStream.text.trim().split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    ok(genLines.some((l) => typeof l.response === 'string' && l.response.includes('Mock engine reply')), 'Ollama generate stream emits response chunks');
    ok(genLines.length > 0 && genLines[genLines.length - 1].done === true, 'Ollama generate stream ends with done');

    const ps = await jsonReq('GET', '/api/ps');
    ok(ps.status === 200 && Array.isArray(ps.json.models) && ps.json.models.length === 1, 'Ollama ps lists a running model');
    const version = await jsonReq('GET', '/api/version');
    ok(version.status === 200 && typeof version.json.version === 'string', 'Ollama version is reported');

    console.log('\n[7] legacy completions, errors and usage');
    const legacy = await jsonReq('POST', '/v1/completions', { model: 'gpt-6', prompt: 'Say hi' });
    eq(legacy.status, 200, 'legacy /v1/completions returns 200');
    ok(legacy.json.choices[0].text.includes('Mock engine reply'), 'legacy completion has text');

    const embed = await jsonReq('POST', '/v1/embeddings', { model: 'gpt-6', input: 'x' });
    eq(embed.status, 501, 'embeddings return a clear 501');

    const bad = await jsonReq('POST', '/v1/chat/completions', { model: 'gpt-6', messages: [] });
    eq(bad.status, 400, 'empty messages return 400');
    ok(bad.json.error && bad.json.error.message, 'error body has a message');

    const usage = await jsonReq('GET', '/api/usage');
    ok(usage.status === 200, 'GET /api/usage returns 200');
    ok(usage.json.allTime.tokensUsed > 0, 'all-time tokens used is tracked');
    ok(usage.json.allTime.messages >= 8, 'all-time messages is tracked');

    console.log('\n[8] tool_choice variants');
    const required = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      user: 'required-session',
      messages: [{ role: 'user', content: 'Call the tool.' }],
      tools: [WEATHER_TOOL],
      tool_choice: 'required',
    });
    eq(required.json.choices[0].finish_reason, 'tool_calls', 'tool_choice=required produces a tool call');
    const specific = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      user: 'specific-session',
      messages: [{ role: 'user', content: 'Call the tool.' }],
      tools: [WEATHER_TOOL],
      tool_choice: { type: 'function', function: { name: 'weather' } },
    });
    eq(specific.json.choices[0].message.tool_calls[0].function.name, 'weather', 'specific tool_choice selects weather');
    const none = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      user: 'none-session',
      messages: [{ role: 'user', content: 'Do not call any tool.' }],
      tools: [WEATHER_TOOL],
      tool_choice: 'none',
    });
    eq(none.json.choices[0].finish_reason, 'stop', 'tool_choice=none does not call tools');

    console.log('\n[9] OpenAI Responses API (Codex CLI)');
    const resp1 = await jsonReq('POST', '/v1/responses', {
      model: 'gpt-6',
      instructions: 'You are a helpful coding agent.',
      input: 'What is the weather in Paris? Use the weather tool.',
      tools: [{ type: 'function', name: 'weather', description: 'Get the weather', parameters: WEATHER_TOOL.function.parameters }],
      tool_choice: 'auto',
    });
    eq(resp1.status, 200, 'responses non-stream returns 200');
    eq(resp1.json.object, 'response', 'responses object is response');
    eq(resp1.json.status, 'completed', 'responses status is completed');
    const respCall = (resp1.json.output || []).find((i) => i.type === 'function_call');
    ok(!!respCall, 'responses output includes function_call');
    if (respCall) {
      eq(respCall.name, 'weather', 'responses function name is weather');
      eq(respCall.call_id.startsWith('call_'), true, 'responses function_call has a call_id');
      ok(respCall.arguments.includes('Paris'), 'responses function arguments include Paris');
    }
    ok(resp1.json.usage.input_tokens > 0, 'responses usage has input tokens');

    const resp2 = await jsonReq('POST', '/v1/responses', {
      model: 'gpt-6',
      previous_response_id: resp1.json.id,
      input: [{ type: 'function_call_output', call_id: respCall.call_id, output: '{"temp_c":21,"sky":"sunny"}' }],
      tools: [{ type: 'function', name: 'weather', description: 'Get the weather', parameters: WEATHER_TOOL.function.parameters }],
    });
    eq(resp2.status, 200, 'responses follow-up returns 200');
    ok((resp2.json.output_text || '').includes('used the tool result'), 'responses follow-up uses the tool result');
    ok((resp2.json.output || []).some((i) => i.type === 'message'), 'responses follow-up includes a message item');

    const respGet = await jsonReq('GET', '/v1/responses/' + resp1.json.id);
    eq(respGet.status, 200, 'GET /v1/responses/:id returns the stored response');

    const respStream = await sseReq('/v1/responses', {
      model: 'gpt-6',
      stream: true,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello' }] }],
    });
    eq(respStream.status, 200, 'responses stream returns 200');
    const respEvents = new Set(respStream.events.map((e) => e.event));
    ok(respEvents.has('response.created'), 'responses stream has response.created');
    ok(respEvents.has('response.in_progress'), 'responses stream has response.in_progress');
    ok(respEvents.has('response.output_item.added'), 'responses stream has output_item.added');
    ok(respEvents.has('response.output_text.delta'), 'responses stream has output_text.delta');
    ok(respEvents.has('response.output_text.done'), 'responses stream has output_text.done');
    ok(respEvents.has('response.output_item.done'), 'responses stream has output_item.done');
    ok(respEvents.has('response.completed'), 'responses stream has response.completed');
    const respText = respStream.events
      .filter((e) => e.event === 'response.output_text.delta')
      .map((e) => e.json?.delta || '').join('');
    ok(respText.includes('Mock engine reply'), 'responses streamed text is present');

    const respStreamTool = await sseReq('/v1/responses', {
      model: 'gpt-6',
      stream: true,
      input: 'Weather in Paris? Use the weather tool.',
      tools: [{ type: 'function', name: 'weather', description: 'Get the weather', parameters: WEATHER_TOOL.function.parameters }],
    });
    const respToolStart = respStreamTool.events.find((e) => e.event === 'response.output_item.added' && e.json?.item?.type === 'function_call');
    ok(!!respToolStart, 'responses stream adds a function_call item');
    const respToolArgs = respStreamTool.events
      .filter((e) => e.event === 'response.function_call_arguments.delta')
      .map((e) => e.json?.delta || '').join('');
    ok(respToolArgs.includes('Paris'), 'responses stream emits function_call_arguments.delta');
    const respCompleted = respStreamTool.events.find((e) => e.event === 'response.completed');
    ok(respCompleted && respCompleted.json.response.status === 'completed', 'responses stream completes');

    const respCount = await jsonReq('POST', '/v1/responses/input_tokens', {
      input: 'Count these tokens please',
      tools: [{ type: 'function', name: 'weather', parameters: WEATHER_TOOL.function.parameters }],
    });
    ok(respCount.status === 200 && respCount.json.input_tokens > 0, 'responses input_tokens counts tokens');

    const respBad = await jsonReq('POST', '/v1/responses', { model: 'gpt-6' });
    eq(respBad.status, 400, 'responses without input returns 400');

    console.log('\n[10] aliases, stop, vision, auth and CORS');
    const aliasChat = await jsonReq('POST', '/v1/chat/completions', {
      model: 'claude-3-5-sonnet',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    eq(aliasChat.status, 200, 'arbitrary model alias returns 200');
    eq(aliasChat.json.model, 'claude-3-5-sonnet', 'chat response echoes the requested alias');
    eq(aliasChat.headers.get('x-model-served'), 'gpt-6', 'X-Model-Served reports gpt-6');

    const stopped = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      messages: [{ role: 'user', content: 'Say something' }],
      stop: ['reply'],
    });
    eq(stopped.status, 200, 'stop request returns 200');
    ok(!/reply/i.test(stopped.json.choices[0].message.content), 'stop sequence trims the reply');

    const vision = await jsonReq('POST', '/v1/chat/completions', {
      model: 'gpt-6',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      }],
    });
    eq(vision.status, 200, 'data-URL vision request returns 200');
    ok(vision.json.choices[0].message.content.length > 0, 'vision request produces a reply');

    // A second instance proves AUTH_TOKEN and CORS_ALLOW behavior without
    // changing the open test server above.
    const AUTH_PORT = 3700 + Math.floor(Math.random() * 200);
    const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;
    const authTmp = path.join(TMP, 'auth-' + AUTH_PORT);
    fs.mkdirSync(authTmp, { recursive: true });
    authChild = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...env,
        PORT: String(AUTH_PORT),
        AUTH_TOKEN: 'secret-token',
        CORS_ALLOW: '1',
        CHATS_FILE: path.join(authTmp, 'chats.json'),
        SETTINGS_FILE: path.join(authTmp, 'settings.json'),
        USAGE_FILE: path.join(authTmp, 'usage.json'),
      },
      stdio: 'ignore',
    });
    await waitReady(AUTH_BASE);
    const unauth = await fetch(AUTH_BASE + '/v1/models');
    eq(unauth.status, 401, 'AUTH_TOKEN rejects unauthenticated API calls');
    const authed = await fetch(AUTH_BASE + '/v1/models', { headers: { Authorization: 'Bearer secret-token' } });
    eq(authed.status, 200, 'AUTH_TOKEN accepts a Bearer token');
    const aliasUnauth = await fetch(AUTH_BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6', messages: [{ role: 'user', content: 'Hi' }] }),
    });
    eq(aliasUnauth.status, 401, 'AUTH_TOKEN also protects convenience aliases');
    const messagesUnauth = await fetch(AUTH_BASE + '/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6', max_tokens: 8, messages: [{ role: 'user', content: 'Hi' }] }),
    });
    eq(messagesUnauth.status, 401, 'AUTH_TOKEN also protects the /messages alias');
    const preflight = await fetch(AUTH_BASE + '/v1/chat/completions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' },
    });
    eq(preflight.status, 204, 'CORS preflight returns 204');
    eq(preflight.headers.get('access-control-allow-origin'), '*', 'CORS allow-origin is set');

    console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILURES'} — ${passed} passed, ${failed} failed`);
    if (failed) {
      console.log('\nFailed checks:');
      for (const f of failures) console.log('  - ' + f);
      console.log('\nServer output (tail):\n' + boot.slice(-3000));
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('\nTEST CRASH:', e);
    console.error('\nServer output (tail):\n' + boot.slice(-4000));
    process.exitCode = 1;
  } finally {
    for (const proc of [child, authChild]) {
      if (!proc) continue;
      try { proc.kill(); } catch {}
    }
    if (child || authChild) {
      await new Promise((r) => setTimeout(r, 300));
      for (const proc of [child, authChild]) {
        if (!proc) continue;
        try { proc.kill('SIGKILL'); } catch {}
      }
    }
    setTimeout(() => process.exit(process.exitCode || 0), 100);
  }
})();
