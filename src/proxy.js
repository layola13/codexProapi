import { randomUUID } from 'crypto';
import { loadAuth } from './auth.js';
import { markAccountUnavailable } from './accountStatus.js';
import { recordUsage, clearUsage } from './usageTracker.js';

const BACKEND_URL = 'https://chatgpt.com/backend-api/codex/responses';
const BACKEND_REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.CODEX_BACKEND_TIMEOUT_MS || 5000));
const ALLOWED_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const DEBUG_FUNCTION_EVENTS = String(process.env.CODEX_DEBUG_FUNCTION_EVENTS || '').trim() === '1';

function debugFunctionEvent(tag, payload) {
  if (!DEBUG_FUNCTION_EVENTS) return;
  try {
    console.log(`[codex-proapi][fn-debug] ${tag} ${JSON.stringify(payload)}`);
  } catch (_) {
    console.log(`[codex-proapi][fn-debug] ${tag}`);
  }
}

const BROWSER_HEADERS = {
  'Accept': 'text/event-stream',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'Referer': 'https://chatgpt.com/',
  'Origin': 'https://chatgpt.com',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'DNT': '1',
  'OpenAI-Beta': 'responses=experimental',
  'originator': 'codex_cli_rs',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

function getMessageContentParts(msg) {
  const content = [];
  const raw = msg.content;
  if (typeof raw === 'string') {
    if (raw.trim()) content.push({ type: 'text', text: raw });
  } else if (Array.isArray(raw)) {
    for (const c of raw) {
      if (c == null) continue;
      if (typeof c === 'string') {
        if (c.trim()) content.push({ type: 'text', text: c });
        continue;
      }
      if (typeof c !== 'object') continue;
      if (c.type === 'image_url' || c.image_url) {
        const url = typeof c.image_url === 'string' ? c.image_url : (c.image_url?.url || '');
        const detail = c.image_url?.detail || 'auto';
        if (url) content.push({ type: 'image_url', url, detail });
      } else if (c.type === 'text' || c.text != null) {
        const text = String(c.text ?? '').trim();
        if (text) content.push({ type: 'text', text });
      }
    }
  } else {
    const text = String(raw ?? '').trim();
    if (text) content.push({ type: 'text', text });
  }
  return content;
}

function toJsonString(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value == null) return fallback;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function getMessageTextOnly(msg) {
  const parts = getMessageContentParts(msg);
  return parts
    .filter((p) => p.type === 'text' && p.text)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function getAssistantToolCalls(msg) {
  const out = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function || {};
      const name = fn.name || tc.name;
      if (!name) continue;
      out.push({
        id: String(tc.id || tc.call_id || `call_${randomUUID().slice(0, 24)}`),
        name: String(name),
        arguments: toJsonString(fn.arguments ?? tc.arguments, '{}'),
      });
    }
  }
  if (msg.function_call && typeof msg.function_call === 'object') {
    const fc = msg.function_call;
    if (fc.name) {
      out.push({
        id: String(msg.tool_call_id || msg.call_id || `call_${randomUUID().slice(0, 24)}`),
        name: String(fc.name),
        arguments: toJsonString(fc.arguments, '{}'),
      });
    }
  }
  return out;
}

function normalizeToolsForBackend(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const out = [];
  for (const tool of rawTools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.type === 'function' && tool.function && typeof tool.function === 'object') {
      const fn = tool.function;
      if (!fn.name) continue;
      out.push({
        type: 'function',
        name: String(fn.name),
        description: fn.description ? String(fn.description) : undefined,
        parameters: fn.parameters && typeof fn.parameters === 'object'
          ? fn.parameters
          : { type: 'object', properties: {} },
      });
      continue;
    }
    if (tool.type === 'function' && tool.name) {
      out.push({
        type: 'function',
        name: String(tool.name),
        description: tool.description ? String(tool.description) : undefined,
        parameters: tool.parameters && typeof tool.parameters === 'object'
          ? tool.parameters
          : { type: 'object', properties: {} },
      });
      continue;
    }
    out.push(tool);
  }
  return out;
}

function normalizeToolChoiceForBackend(rawToolChoice, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 'none';
  if (rawToolChoice == null) return 'auto';
  if (rawToolChoice === 'none' || rawToolChoice === 'auto' || rawToolChoice === 'required') {
    return rawToolChoice;
  }
  if (typeof rawToolChoice === 'object') {
    if (rawToolChoice.type === 'function') {
      const name = rawToolChoice.name || rawToolChoice.function?.name;
      if (name) return { type: 'function', name: String(name) };
      return 'auto';
    }
    if (rawToolChoice.type) return rawToolChoice;
  }
  return 'auto';
}

function normalizeReasoningEffort(rawReasoning) {
  let effort = '';
  if (typeof rawReasoning === 'string') {
    effort = rawReasoning;
  } else if (rawReasoning && typeof rawReasoning === 'object') {
    effort = rawReasoning.effort ?? rawReasoning.level ?? '';
  }
  const normalized = String(effort).trim().toLowerCase();
  const fixed = normalized === 'hight' ? 'high' : normalized;
  return ALLOWED_REASONING_EFFORTS.has(fixed) ? fixed : '';
}

function resolveReasoning(openaiReq) {
  const effort = normalizeReasoningEffort(openaiReq?.reasoning);
  return effort ? { effort } : null;
}

function splitInstructionsAndMessages(messages) {
  const instructionTexts = [];
  const passthrough = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const role = String(msg?.role || '').toLowerCase();
    if (role === 'system' || role === 'developer') {
      const text = getMessageTextOnly(msg);
      if (text) instructionTexts.push(text);
      continue;
    }
    passthrough.push(msg);
  }
  return {
    instructionText: instructionTexts.join('\n\n').trim(),
    messages: passthrough,
  };
}

function messagesToInput(messages) {
  const input = [];

  for (const msg of messages) {
    const role = String(msg.role || 'user').toLowerCase();
    if (role === 'tool') {
      const callId = msg.tool_call_id || msg.call_id || msg.id;
      const output = toJsonString(
        typeof msg.content === 'string' ? msg.content : (getMessageTextOnly(msg) || msg.content),
        '',
      );
      if (callId) {
        input.push({
          type: 'function_call_output',
          call_id: String(callId),
          output: output || '',
        });
      } else if (output) {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `Tool output: ${output}` }],
        });
      }
      continue;
    }

    if (role === 'assistant') {
      const toolCalls = getAssistantToolCalls(msg);
      for (const tc of toolCalls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments || '{}',
        });
      }
    }

    const contentParts = getMessageContentParts(msg);
    if (contentParts.length === 0) continue;
    const responseParts = [];
    for (const p of contentParts) {
      if (p.type === 'text') {
        const partType = role === 'assistant' ? 'output_text' : 'input_text';
        responseParts.push({ type: partType, text: p.text });
      } else if (p.type === 'image_url' && p.url) {
        // assistant 历史消息不接受 input_image；仅非 assistant 角色传 input_image
        if (role !== 'assistant') {
          responseParts.push({ type: 'input_image', image_url: p.url, detail: p.detail || 'auto' });
        }
      }
    }
    if (responseParts.length === 0) continue;
    if (role !== 'user' && role !== 'assistant') continue;
    input.push({
      type: 'message',
      role,
      content: responseParts,
    });
  }
  return input;
}

/** 官方标准：约 4 字符 = 1 token，用于估算 prompt_tokens */
function estimatePromptTokens(openaiReq) {
  let chars = 0;
  const messages = openaiReq.messages || [];
  for (const msg of messages) {
    const parts = getMessageContentParts(msg);
    for (const p of parts) {
      if (p.type === 'text' && p.text) chars += String(p.text).length;
    }
  }
  const tools = openaiReq.tools;
  if (Array.isArray(tools)) {
    chars += JSON.stringify(tools).length;
  }
  return Math.max(0, Math.ceil(chars / 4));
}

/**
 * 构建发往 ChatGPT Codex 后端的请求体
 * 后端强制要求 stream 为 true，故始终传 true；是否向客户端流式由 handleChatCompletions 根据 openaiReq.stream 决定。
 * tools/tool_choice：无 tools 时传空数组且 tool_choice 为 'none'，避免后端报 Missing required parameter。
 */
function buildResponsesRequest(openaiReq) {
  const DEFAULT_INSTRUCTIONS = 'You are a helpful AI assistant. Provide clear, accurate, and concise responses.';
  const explicitInstructions = typeof openaiReq.instructions === 'string' ? openaiReq.instructions.trim() : '';
  const { instructionText, messages } = splitInstructionsAndMessages(openaiReq.messages || []);
  const tools = normalizeToolsForBackend(openaiReq.tools);
  const rawToolChoice = openaiReq.tool_choice;
  const tool_choice = normalizeToolChoiceForBackend(rawToolChoice, tools);
  const instructions = [explicitInstructions, instructionText].filter(Boolean).join('\n\n') || DEFAULT_INSTRUCTIONS;
  const body = {
    model: openaiReq.model || 'gpt-5.3-codex',
    instructions,
    input: messagesToInput(messages),
    tools,
    tool_choice,
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
  };
  const reasoning = resolveReasoning(openaiReq);
  if (reasoning) body.reasoning = reasoning;
  return body;
}

function normalizeArgumentsString(value, fallback = '') {
  const s = toJsonString(value, fallback);
  return typeof s === 'string' ? s : fallback;
}

function extractTextFromResponseMessageItem(item) {
  if (!item || item.type !== 'message' || !Array.isArray(item.content)) return '';
  let text = '';
  for (const part of item.content) {
    if (!part || typeof part !== 'object') continue;
    const partType = String(part.type || '');
    const t = part.text;
    if (typeof t === 'string' && t && partType.includes('text')) {
      text += t;
    }
  }
  return text;
}

function makeToolKey(raw, fallbackIndex = 0) {
  if (raw != null && String(raw).trim() !== '') return String(raw);
  return `tool_${fallbackIndex}`;
}

function makeToolCallId(raw, fallbackKey) {
  const s = String(raw || '').trim();
  if (s) return s.startsWith('call_') ? s : `call_${s}`;
  const key = String(fallbackKey || randomUUID().slice(0, 24)).replace(/[^a-zA-Z0-9_-]/g, '');
  return `call_${key || randomUUID().slice(0, 24)}`;
}

function ensureToolState(map, order, key, seed = {}) {
  const k = String(key);
  let state = map.get(k);
  if (!state) {
    state = {
      key: k,
      index: order.length,
      id: makeToolCallId(seed.callId || seed.id, k),
      name: seed.name ? String(seed.name) : '',
      arguments: normalizeArgumentsString(seed.arguments, ''),
      emittedArgsLength: 0,
      announced: false,
    };
    map.set(k, state);
    order.push(k);
    return state;
  }
  if (seed.callId || seed.id) state.id = makeToolCallId(seed.callId || seed.id, state.key);
  if (seed.name) state.name = String(seed.name);
  if (seed.arguments != null) state.arguments = normalizeArgumentsString(seed.arguments, state.arguments || '');
  if (!state.name || String(state.name).trim() === '') {
    debugFunctionEvent('ensureToolState.missing_name', {
      key: state.key,
      index: state.index,
      id: state.id,
      seedName: seed.name ?? null,
      hasArgs: typeof state.arguments === 'string' && state.arguments.length > 0,
    });
  }
  return state;
}

function toOpenAIToolCall(state) {
  if (!state || typeof state.name !== 'string' || state.name.trim() === '') return null;
  const args = typeof state.arguments === 'string' && state.arguments !== '' ? state.arguments : '{}';
  return {
    id: state.id,
    type: 'function',
    function: {
      name: state.name,
      arguments: args,
    },
  };
}

/**
 * 非流式：从 SSE 响应中收集文本与 tool_calls
 */
async function parseStreamToResult(stream) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let sawTextDelta = false;
  let completionChars = 0;
  const toolMap = new Map();
  const toolOrder = [];
  const seenMessageItemIds = new Set();

  const mergeArgsWithCount = (state, nextArgs) => {
    const incoming = normalizeArgumentsString(nextArgs, state.arguments || '');
    if (!incoming || incoming === state.arguments) return;
    if (state.arguments && incoming.startsWith(state.arguments)) {
      completionChars += incoming.length - state.arguments.length;
    } else {
      completionChars += incoming.length;
    }
    state.arguments = incoming;
  };

  const handleOutputItem = (item) => {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'function_call') {
      const key = makeToolKey(item.id || item.call_id, item.output_index ?? toolOrder.length);
      const state = ensureToolState(toolMap, toolOrder, key, {
        callId: item.call_id,
        id: item.id,
        name: item.name || item.function?.name,
      });
      if (item.arguments != null || item.function?.arguments != null) {
        mergeArgsWithCount(state, item.arguments ?? item.function?.arguments);
      }
      return;
    }
    if (item.type === 'message' && !sawTextDelta) {
      const itemId = item.id ? String(item.id) : '';
      if (itemId && seenMessageItemIds.has(itemId)) return;
      if (itemId) seenMessageItemIds.add(itemId);
      const t = extractTextFromResponseMessageItem(item);
      if (!t) return;
      fullText += t;
      completionChars += t.length;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += dec.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6);
      if (data === '[DONE]') continue;
      try {
        const event = JSON.parse(data);
        const type = event.type;
        if (type === 'response.output_text.delta' && event.delta) {
          const d = String(event.delta);
          fullText += d;
          completionChars += d.length;
          sawTextDelta = true;
          continue;
        }
        if (type === 'response.function_call_arguments.delta') {
          debugFunctionEvent('parse.delta', {
            item_id: event.item_id ?? null,
            call_id: event.call_id ?? null,
            id: event.id ?? null,
            output_index: event.output_index ?? null,
            name: event.name ?? null,
            delta_len: String(event.delta || '').length,
          });
          const key = makeToolKey(
            event.item_id || event.call_id || event.id,
            event.output_index ?? toolOrder.length,
          );
          const state = ensureToolState(toolMap, toolOrder, key, {
            callId: event.call_id,
            id: event.id,
            name: event.name,
          });
          const d = String(event.delta || '');
          if (d) {
            state.arguments += d;
            completionChars += d.length;
          }
          continue;
        }
        if (type === 'response.function_call_arguments.done') {
          debugFunctionEvent('parse.done', {
            item_id: event.item_id ?? null,
            call_id: event.call_id ?? null,
            id: event.id ?? null,
            output_index: event.output_index ?? null,
            name: event.name ?? null,
            args_len: String(event.arguments || '').length,
          });
          const key = makeToolKey(
            event.item_id || event.call_id || event.id,
            event.output_index ?? toolOrder.length,
          );
          const state = ensureToolState(toolMap, toolOrder, key, {
            callId: event.call_id,
            id: event.id,
            name: event.name,
          });
          mergeArgsWithCount(state, event.arguments);
          continue;
        }
        if (type === 'response.output_item.added' || type === 'response.output_item.done') {
          handleOutputItem(event.item);
          continue;
        }
        if (type === 'response.completed' && Array.isArray(event.response?.output)) {
          for (const item of event.response.output) handleOutputItem(item);
        }
      } catch (_) {}
    }
  }

  const toolCalls = toolOrder
    .map((k) => toOpenAIToolCall(toolMap.get(k)))
    .filter(Boolean);
  return { text: fullText, toolCalls, completionChars };
}

/**
 * 流式：将后端 SSE 转为 OpenAI Chat Completions SSE 格式并写入 res
 * @param {object} [opts] - { onFinish(completionChars) } 流结束时回调，用于用量统计
 */
function pipeStreamToOpenAI(backendStream, res, model, id, opts = {}) {
  const dec = new TextDecoder();
  let buffer = '';
  let hasSentRole = false;
  let completionChars = 0;
  let sawTextDelta = false;
  let emittedToolCallStart = false;
  const toolMap = new Map();
  const toolOrder = [];
  const seenMessageItemIds = new Set();
  const onFinish = opts.onFinish || (() => {});
  const sendChunk = (obj) => {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const sendDelta = (delta, finishReason = null) => {
    if (Array.isArray(delta?.tool_calls)) {
      debugFunctionEvent('stream.emit.tool_delta', {
        finish_reason: finishReason,
        tool_calls: delta.tool_calls.map((tc) => ({
          index: tc?.index ?? null,
          id: tc?.id ?? null,
          name: tc?.function?.name ?? null,
          args_len: String(tc?.function?.arguments || '').length,
        })),
      });
    }
    const choice = { index: 0, delta, finish_reason: finishReason };
    sendChunk({
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [choice],
    });
  };
  const sendRoleIfNeeded = () => {
    if (!hasSentRole) {
      sendDelta({ role: 'assistant' });
      hasSentRole = true;
    }
  };
  const sendToolCallStart = (state) => {
    if (!state || !state.name || String(state.name).trim() === '') return;
    emittedToolCallStart = true;
    sendDelta({
      tool_calls: [
        {
          index: state.index,
          id: state.id,
          type: 'function',
          function: { name: state.name, arguments: '' },
        },
      ],
    });
  };
  const sendToolCallName = (state) => {
    if (!state || !state.name || String(state.name).trim() === '') return;
    sendDelta({
      tool_calls: [
        {
          index: state.index,
          function: { name: state.name },
        },
      ],
    });
  };
  const sendToolCallArgsDelta = (state, delta) => {
    sendDelta({
      tool_calls: [
        {
          index: state.index,
          function: { arguments: delta },
        },
      ],
    });
  };
  const ensureStreamToolState = (key, seed = {}) => {
    const state = ensureToolState(toolMap, toolOrder, key, seed);
    return state;
  };
  const emitToolArgsToLatest = (state, incomingArgs) => {
    const prevArgs = normalizeArgumentsString(state.arguments, '');
    const nextArgs = normalizeArgumentsString(incomingArgs, prevArgs);
    if (nextArgs !== prevArgs) {
      state.arguments = nextArgs;
      const currentEmitted = Math.max(0, Number(state.emittedArgsLength) || 0);
      if (currentEmitted > nextArgs.length) state.emittedArgsLength = 0;
    }

    // Some backend delta events arrive before the function name.
    // Do not emit a synthetic "tool" name; wait until name is known.
    if (!state.name || String(state.name).trim() === '') return;

    if (!state.announced) {
      sendToolCallStart(state);
      state.announced = true;
    }
    const currentArgs = normalizeArgumentsString(state.arguments, '');
    const emittedLen = Math.max(0, Number(state.emittedArgsLength) || 0);
    if (currentArgs.length <= emittedLen) return;
    const delta = currentArgs.slice(emittedLen);
    if (delta) {
      sendToolCallArgsDelta(state, delta);
      completionChars += delta.length;
      state.emittedArgsLength = currentArgs.length;
    }
  };
  const handleOutputItemForStream = (item) => {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'function_call') {
      debugFunctionEvent('stream.output_item.function_call', {
        item_id: item.id ?? null,
        call_id: item.call_id ?? null,
        output_index: item.output_index ?? null,
        name: item.name ?? item.function?.name ?? null,
        args_len: String(item.arguments ?? item.function?.arguments ?? '').length,
      });
      const key = makeToolKey(item.id || item.call_id, item.output_index ?? toolOrder.length);
      const state = ensureStreamToolState(key, {
        callId: item.call_id,
        id: item.id,
        name: item.name || item.function?.name,
      });
      sendRoleIfNeeded();
      if (!state.announced && state.name) {
        sendToolCallStart(state);
        state.announced = true;
      }
      emitToolArgsToLatest(state, item.arguments ?? item.function?.arguments ?? state.arguments);
      return;
    }
    if (item.type === 'message' && !sawTextDelta) {
      const itemId = item.id ? String(item.id) : '';
      if (itemId && seenMessageItemIds.has(itemId)) return;
      if (itemId) seenMessageItemIds.add(itemId);
      const t = extractTextFromResponseMessageItem(item);
      if (!t) return;
      sendRoleIfNeeded();
      sendDelta({ content: t });
      completionChars += t.length;
    }
  };
  const reader = backendStream.getReader();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += dec.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6);
          if (data === '[DONE]') {
            onFinish(completionChars);
            if (!hasSentRole) sendRoleIfNeeded();
            sendDelta({}, emittedToolCallStart ? 'tool_calls' : 'stop');
            res.write('data: [DONE]\n\n');
            return;
          }
          try {
            const event = JSON.parse(data);
            const type = event.type;
            if (type === 'response.output_text.delta' && event.delta) {
              completionChars += String(event.delta).length;
              sawTextDelta = true;
              sendRoleIfNeeded();
              sendDelta({ content: event.delta });
              continue;
            }
            if (type === 'response.function_call_arguments.delta') {
              debugFunctionEvent('stream.delta', {
                item_id: event.item_id ?? null,
                call_id: event.call_id ?? null,
                id: event.id ?? null,
                output_index: event.output_index ?? null,
                name: event.name ?? null,
                delta_len: String(event.delta || '').length,
              });
              const key = makeToolKey(
                event.item_id || event.call_id || event.id,
                event.output_index ?? toolOrder.length,
              );
              const state = ensureStreamToolState(key, {
                callId: event.call_id,
                id: event.id,
                name: event.name,
              });
              const previousName = state.name;
              if (event.name) {
                state.name = String(event.name);
              }
              sendRoleIfNeeded();
              if (!state.announced && state.name) {
                sendToolCallStart(state);
                state.announced = true;
              } else if (event.name && String(event.name) !== previousName) {
                sendToolCallName(state);
              }
              const deltaArgs = String(event.delta || '');
              if (deltaArgs) {
                const nextArgs = `${normalizeArgumentsString(state.arguments, '')}${deltaArgs}`;
                emitToolArgsToLatest(state, nextArgs);
              } else {
                // Even if this event carries no args, it may carry the first name.
                // Flush buffered args when a name finally appears.
                emitToolArgsToLatest(state, state.arguments);
              }
              continue;
            }
            if (type === 'response.function_call_arguments.done') {
              debugFunctionEvent('stream.done', {
                item_id: event.item_id ?? null,
                call_id: event.call_id ?? null,
                id: event.id ?? null,
                output_index: event.output_index ?? null,
                name: event.name ?? null,
                args_len: String(event.arguments || '').length,
              });
              const key = makeToolKey(
                event.item_id || event.call_id || event.id,
                event.output_index ?? toolOrder.length,
              );
              const state = ensureStreamToolState(key, {
                callId: event.call_id,
                id: event.id,
                name: event.name,
              });
              const previousName = state.name;
              if (event.name) {
                state.name = String(event.name);
              }
              sendRoleIfNeeded();
              if (!state.announced && state.name) {
                sendToolCallStart(state);
                state.announced = true;
              } else if (event.name && String(event.name) !== previousName) {
                sendToolCallName(state);
              }
              emitToolArgsToLatest(state, event.arguments);
              continue;
            }
            if (type === 'response.output_item.added' || type === 'response.output_item.done') {
              handleOutputItemForStream(event.item);
              continue;
            }
            if (type === 'response.completed' && Array.isArray(event.response?.output)) {
              for (const item of event.response.output) handleOutputItemForStream(item);
            }
          } catch (_) {}
        }
      }
      onFinish(completionChars);
      if (!hasSentRole) sendRoleIfNeeded();
      sendDelta({}, emittedToolCallStart ? 'tool_calls' : 'stop');
      res.write('data: [DONE]\n\n');
    } catch (e) {
      onFinish(completionChars);
      sendRoleIfNeeded();
      sendDelta({ content: `\n[Error: ${e.message}]` }, emittedToolCallStart ? 'tool_calls' : 'stop');
      res.write('data: [DONE]\n\n');
    } finally {
      res.end();
    }
  })();
}

/**
 * 调用 Codex 后端（仅支持 Codex token，不支持纯 api_key 调此接口）
 */
/**
 * 解析认证：authProvider 可为路径字符串、auth 对象、或 () => auth 的 getter
 */
function resolveAuth(authProvider) {
  if (typeof authProvider === 'function') return authProvider();
  if (authProvider && typeof authProvider === 'object' && authProvider.accessToken) return authProvider;
  return loadAuth(authProvider);
}

export async function callCodexBackend(openaiReq, authProvider = null) {
  const auth = resolveAuth(authProvider);
  if (auth.type !== 'codex') {
    throw new Error('ChatGPT/Codex 反代需要 access_token + account_id，请使用 Codex 登录后的 auth.json');
  }
  const body = buildResponsesRequest(openaiReq);
  const sessionId = randomUUID();
  const headers = {
    ...BROWSER_HEADERS,
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${auth.accessToken}`,
    'chatgpt-account-id': auth.accountId,
    'session_id': sessionId,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKEND_REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(BACKEND_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const err = new Error(`Codex 后端超时 ${BACKEND_REQUEST_TIMEOUT_MS}ms`);
      err.status = 408;
      err.code = 'backend_timeout';
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const status = res.status;
    if (status === 401 || status === 403) {
      markAccountUnavailable(auth.accountId);
      clearUsage(auth.accountId);
    }
    const text = await res.text();
    const err = new Error(`Codex 后端错误 ${status}: ${text.slice(0, 500)}`);
    err.status = status;
    throw err;
  }
  return { response: res, model: body.model, stream: body.stream, auth };
}

function getErrorStatus(e) {
  if (Number.isFinite(e?.status)) return Number(e.status);
  const m = e?.message && /^\D*(\d{3})/.exec(e.message);
  return m ? Number(m[1]) : 0;
}

function isTimeoutError(e) {
  if (!e) return false;
  if (e.code === 'backend_timeout') return true;
  const msg = String(e.message || '');
  return /timeout|timed out|超时/i.test(msg);
}

/**
 * 处理一次 Chat Completions 请求：流式或非流式，支持多账号故障切换（失败时自动尝试下一账号）
 * @param {object} openaiReq - 请求体
 * @param {object} res - Express res
 * @param {Function} authProvider - () => auth 或账号 provider（成功继续使用，失败可切换到下一账号）
 * @param {number} accountCount - 账号数量，用于故障切换最大重试次数
 * @returns {Promise<object|null>} 成功时返回本次使用的 auth，失败返回 null
 */
export async function handleChatCompletions(openaiReq, res, authProvider = null, accountCount = 1) {
  const stream = openaiReq.stream === true;
  const model = openaiReq.model || 'gpt-5.3-codex';
  const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
  const maxTries = Math.max(1, Number(accountCount) || 1);
  let lastError = null;

  for (let tryIndex = 0; tryIndex < maxTries; tryIndex++) {
    let attemptAuth = null;
    try {
      attemptAuth = typeof authProvider === 'function' ? authProvider() : null;
      const provider = attemptAuth ? () => attemptAuth : authProvider;
      const { response: backendRes, model: backendModel, auth: usedAuth } = await callCodexBackend(openaiReq, provider);
      const who = usedAuth || attemptAuth;
      if (typeof authProvider === 'function' && typeof authProvider.onSuccess === 'function' && who) {
        authProvider.onSuccess(who);
      }
      const promptTokens = estimatePromptTokens(openaiReq);
      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('Access-Control-Allow-Origin', '*');
        pipeStreamToOpenAI(backendRes.body, res, backendModel, id, {
          onFinish: (completionChars) => {
            if (who?.accountId) {
              recordUsage(who.accountId, {
                prompt_tokens: promptTokens,
                completion_tokens: Math.ceil(completionChars / 4),
              });
            }
          },
        });
        return who ?? null;
      }
      const parsed = await parseStreamToResult(backendRes.body);
      const text = parsed.text || '';
      const toolCalls = Array.isArray(parsed.toolCalls) ? parsed.toolCalls : [];
      const completionChars = Number(parsed.completionChars) || text.length;
      const completionTokens = Math.ceil(completionChars / 4);
      if (who?.accountId) {
        recordUsage(who.accountId, { prompt_tokens: promptTokens, completion_tokens: completionTokens });
      }
      const message = {
        role: 'assistant',
        content: text || null,
      };
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      res.json({
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: backendModel,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      });
      return who ?? null;
    } catch (e) {
      lastError = e;
      if (res.headersSent) throw e;
      const code = getErrorStatus(e);
      const timeout = isTimeoutError(e);
      const shouldSwitch = timeout || code === 401 || code === 403 || code === 408 || code === 429;
      if (shouldSwitch && typeof authProvider === 'function' && typeof authProvider.onFailure === 'function') {
        authProvider.onFailure(attemptAuth);
      }
      const isRetryable = shouldSwitch || (code >= 500 && code < 600);
      if (!isRetryable || tryIndex >= maxTries - 1) break;
    }
  }

  if (!res.headersSent) {
    let msg = lastError?.message ?? 'Proxy error';
    if (msg === 'fetch failed' || /^fetch failed/i.test(msg)) {
      msg = 'fetch failed: 无法连接 Codex 后端 (chatgpt.com)。请检查网络/VPN，并确认已添加至少一个 Codex 账号。详见配置页或 README。';
    }
    res.status(500).json({
      error: {
        message: msg,
        type: 'proxy_error',
        code: 'internal_error',
      },
    });
  }
  return null;
}
