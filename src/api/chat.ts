import { SYSTEM_PROMPT } from '../lib/prompts.ts';
const API_URL = (import.meta.env.VITE_REQUESTY_API_URL as string | undefined) ?? 'https://router.requesty.ai/v1/chat/completions';
const API_TOKEN = import.meta.env.VITE_REQUESTY_API_TOKEN as string | undefined;
const API_MODEL = (import.meta.env.VITE_REQUESTY_MODEL as string | undefined) ?? 'nvidia/nemotron-3-ultra-550b-a55b';
const API_FALLBACK_MODELS = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'deepinfra/nvidia/NVIDIA-Nemotron-3-Super-120B-A12B',
];
const BRAVE_API_URL = 'https://api.search.brave.com/res/v1/chat/completions';
const CORS_PROXY = 'https://cors.serverio.workers.dev/';
const BRAVE_API_TOKEN = import.meta.env.VITE_BRAVE_API_TOKEN as string | undefined;

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export type ErrorKind = 'network' | 'server' | 'ratelimit' | 'unknown';

export interface ChatError {
  message: string;
  kind: ErrorKind;
}

/** Which backend actually answered the request. */
export type QuerySource = 'primary' | 'brave';

export interface StreamResult {
  source: QuerySource;
}

function classifyError(err: unknown, status?: number): ChatError {
  if (status === 429) {
    return { message: 'Rate limit reached. Please wait a moment before retrying.', kind: 'ratelimit' };
  }
  if (status !== undefined && status >= 500) {
    return { message: `Server error (${status}). Please try again.`, kind: 'server' };
  }
  if (status !== undefined && status >= 400) {
    return { message: `Request failed (${status}).`, kind: 'server' };
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return { message: 'Request cancelled.', kind: 'unknown' };
  }
  if (err instanceof TypeError) {
    return { message: 'Network error. Check your connection and try again.', kind: 'network' };
  }
  const msg = err instanceof Error ? err.message : 'Something went wrong. Please try again.';
  return { message: msg, kind: 'unknown' };
}

const SSE_DONE_MARKER = 'data: [DONE]';

/** Timeout for the primary API request (ms). Render free-tier cold starts can be slow. */
const PRIMARY_API_TIMEOUT_MS = 120_000;

/**
 * Minimum number of characters to accumulate before deciding whether the SSE
 * stream is a soft-failure message. The down-message is ~180 chars; buffering
 * this many characters ensures we never emit partial wrong content to the UI.
 */
const DOWN_RESPONSE_DETECT_THRESHOLD = 40;

/**
 * Detects whether a response body is the primary API's soft-failure message.
 * The backend returns HTTP 200 with a warning instead of an error status code,
 * so we must inspect the content to decide whether to fall back to Brave.
 */
function isPrimaryApiDownResponse(content: string): boolean {
  return (
    content.includes('temporarily experiencing an issue') ||
    (content.includes('⚠️') && content.includes('Cyber AI'))
  );
}

/**
 * Calls Brave Search API as a fallback.
 * Returns the assistant's response content or throws on error.
 */
async function callBraveAPI(
  messages: ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  if (!BRAVE_API_TOKEN) {
    throw new Error('Brave API token not configured');
  }

  // Brave API fallback only supports a single message in the array.
  // We take the last user message and prepend the system instructions.
  const lastUserMsg = messages.findLast(m => m.role === 'user');
  const systemMsg = messages.find(m => m.role === 'system');
  const systemInstructions = systemMsg ? systemMsg.content : SYSTEM_PROMPT;

  let finalContent = `INSTRUCTIONS: ${systemInstructions}\n\n`;
  finalContent += lastUserMsg ? lastUserMsg.content : '';

  const braveMessages = [{
    role: 'user',
    content: finalContent,
  }];

  // Use CORS proxy to avoid 405 Method Not Allowed error.
  // serverio proxy contract: POST to `?url=<encoded target>` with the target's
  // own headers and body sent directly (no {url,method,headers,body} envelope).
  const proxyUrl = `${CORS_PROXY}?url=${encodeURIComponent(BRAVE_API_URL)}`;
  const res = await fetch(proxyUrl, {
    method: 'POST',
    headers: {
      'X-Subscription-Token': BRAVE_API_TOKEN,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      stream: false,
      messages: braveMessages,
    }),
    signal,
  });

  if (!res.ok) {
    throw classifyError(null, res.status);
  }

  const data = await res.json() as {
    choices?: { message?: { content?: string } }[];
  };

  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) {
    throw classifyError(new Error('Unexpected response format from Brave API'));
  }

  return reply;
}

/**
 * Try each model in order until one succeeds or all fail.
 * Returns the response and the model that worked.
 */
async function tryModels(messages: ChatMessage[], signal: AbortSignal): Promise<{ res: Response; model: string }> {
  const models = [API_MODEL, ...API_FALLBACK_MODELS];
  let lastRes: Response | undefined;

  for (const model of models) {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(API_TOKEN ? { Authorization: `Bearer ${API_TOKEN}` } : {}),
      },
      body: JSON.stringify({ model, messages, stream: true }),
      signal,
    });

    if (res.ok) {
      return { res, model };
    }

    // Try the next model on any non-OK status. Requesty returns 400 for an
    // unknown model ID and 402 when a provider is out of credit, so we cannot
    // rely on 404 alone to advance to the fallbacks.
    lastRes = res;
  }

  // All models failed — surface the last response so the caller can decide
  // whether to fall back to Brave.
  return { res: lastRes ?? new Response(null, { status: 404 }), model: models[0] };
}

/**
 * Sends messages to the API. Calls `onToken` for each streamed chunk.
 * Falls back to a single-chunk call if the API returns JSON (non-streaming).
 * If the primary API fails, falls back to Brave Search API.
 * Throws a `ChatError` on failure. On success returns which backend served
 * the response so callers can record it against the user's query.
 */
export async function streamChat(
  messages: ChatMessage[],
  onToken: (token: string) => void,
  signal: AbortSignal,
): Promise<StreamResult> {
  let res: Response | undefined;
  let useFallback = false;
  let primaryError: ChatError | undefined;
  let source: QuerySource = 'primary';

  // Create a timeout controller linked to the caller's signal so that either
  // the user cancelling or the timeout aborts the same fetch.
  const timeoutCtrl = new AbortController();
  const timeoutId = setTimeout(() => timeoutCtrl.abort(), PRIMARY_API_TIMEOUT_MS);
  const combinedSignal = AbortSignal.any([signal, timeoutCtrl.signal]);

  try {
    const result = await tryModels(messages, combinedSignal);
    res = result.res;
  } catch (err) {
    // Primary API failed, try Brave fallback
    useFallback = true;
    primaryError = classifyError(err);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!useFallback && res && !res.ok) {
    // Any non-OK primary response (400 invalid model, 402 out of credit,
    // 404 unknown model, 429 rate limit, 5xx server error) should fall back
    // to Brave rather than surfacing an error to the user.
    useFallback = true;
  }

  // Use Brave API as fallback
  if (useFallback && BRAVE_API_TOKEN) {
    try {
      const reply = await callBraveAPI(messages, signal);
      source = 'brave';
      onToken(reply);
      return { source };
    } catch (braveErr) {
      // If Brave also fails, throw the original error or Brave error
      if (primaryError) {
        throw primaryError;
      }
      if (res && !res.ok) {
        throw classifyError(null, res.status);
      }
      throw classifyError(braveErr);
    }
  }

  if (useFallback && !BRAVE_API_TOKEN) {
    throw primaryError ?? classifyError(new Error('Network error'));
  }

  // At this point, res must be defined and ok
  if (!res) {
    throw classifyError(new Error('Unexpected state: response is undefined'));
  }

  const contentType = res.headers.get('content-type') ?? '';

  // --- Streaming SSE path ---
  if (contentType.includes('text/event-stream') && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';
    // null = still detecting, true = confirmed down, false = confirmed normal
    let isDownResponse: boolean | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === SSE_DONE_MARKER) continue;
        if (trimmed.startsWith('data: ')) {
          try {
            const json = JSON.parse(trimmed.slice(6)) as { choices?: { delta?: { content?: string } }[] };
            const token = json?.choices?.[0]?.delta?.content;
            if (token) {
              accumulated += token;

              // While still detecting, buffer tokens without emitting.
              // Once we have enough characters (or the stream ends), decide.
              if (isDownResponse === null) {
                if (isPrimaryApiDownResponse(accumulated)) {
                  isDownResponse = true;
                } else if (accumulated.length >= DOWN_RESPONSE_DETECT_THRESHOLD) {
                  // Enough content accumulated and no match → safe to flush
                  isDownResponse = false;
                  onToken(accumulated);
                }
                // else: keep buffering
              } else if (!isDownResponse) {
                // Confirmed normal — stream tokens immediately
                onToken(token);
              }
              // If isDownResponse === true, silently discard tokens
            }
          } catch {
            // Ignore malformed SSE lines
          }
        }
      }
    }

    // Stream ended while still in detection phase (short response).
    // Flush whatever we have if it wasn't flagged as down.
    if (isDownResponse === null) {
      isDownResponse = isPrimaryApiDownResponse(accumulated);
      if (!isDownResponse && accumulated) {
        onToken(accumulated);
      }
    }

    // If the stream was a soft-failure message, try Brave fallback
    if (isDownResponse) {
      if (BRAVE_API_TOKEN) {
        try {
          const braveReply = await callBraveAPI(messages, signal);
          source = 'brave';
          onToken(braveReply);
          return { source };
        } catch {
          // Brave also failed — show updated credits
          const updated = accumulated.replace(
            /Developed by \*\*[^*]+\*\* & \*\*[^*]+\*\*/,
            'Developed by **Saksham** & **Ayan**',
          );
          onToken(updated);
          return { source };
        }
      } else {
        const updated = accumulated.replace(
          /Developed by \*\*[^*]+\*\* & \*\*[^*]+\*\*/,
          'Developed by **Saksham** & **Ayan**',
        );
        onToken(updated);
        return { source };
      }
    }

    return { source };
  }

  // --- Fallback: non-streaming JSON ---
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw classifyError(new Error('Unexpected response format from server'));
  }

  const reply = (data as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content;
  if (!reply) {
    throw classifyError(new Error('Unexpected response format from server'));
  }

  // If the primary API returned a soft-failure message (HTTP 200 but content
  // indicates it is down), try the Brave fallback before surfacing the message.
  if (isPrimaryApiDownResponse(reply)) {
    if (BRAVE_API_TOKEN) {
      try {
        const braveReply = await callBraveAPI(messages, signal);
        source = 'brave';
        onToken(braveReply);
        return { source };
      } catch {
        // Brave also failed — replace stale developer credits before showing
        const updated = reply.replace(
          /Developed by \*\*[^*]+\*\* & \*\*[^*]+\*\*/,
          'Developed by **Saksham** & **Ayan**',
        );
        onToken(updated);
        return { source };
      }
    } else {
      // No Brave token available — still update the credits
      const updated = reply.replace(
        /Developed by \*\*[^*]+\*\* & \*\*[^*]+\*\*/,
        'Developed by **Saksham** & **Ayan**',
      );
      onToken(updated);
      return { source };
    }
  }

  onToken(reply);
  return { source };
}
