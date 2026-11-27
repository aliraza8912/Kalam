import express from 'express';
import { fileURLToPath } from 'node:url';

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const PORT = process.env.PORT || 3000;
const SYSTEM =
  'You are Kalam, a thoughtful assistant. Answer plainly and warmly. ' +
  'When you write code, use fenced code blocks with a language tag, keep it clean, and explain the key decisions briefly.';
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));

if (!API_KEY) {
  console.error('Missing GEMINI_API_KEY. Add your Google AI Studio key to .env.');
  process.exit(1);
}

const app = express();

app.use(express.json({ limit: '30mb' })); // images arrive as base64
app.disable('x-powered-by');
app.use(express.static(PUBLIC_DIR));

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', model: MODEL });
});

function writeEvent(res, event) {
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  }
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function isHighDemandError(error) {
  return [429, 503].includes(error.status)
    || /high demand|overload|temporarily unavailable|resource exhausted|try again later/i.test(error.message);
}

async function requestInteraction(model, input, signal) {
  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': API_KEY,
        'Api-Revision': '2026-05-20',
      },
      body: JSON.stringify({
        model,
        input,
        system_instruction: SYSTEM,
        generation_config: { max_output_tokens: 4096 },
        stream: true,
        store: false,
      }),
      signal,
    },
  );
  if (response.ok) return response;

  const body = await response.text();
  let detail = '';
  try {
    detail = JSON.parse(body).error?.message || '';
  } catch {
    detail = '';
  }
  const error = new Error(detail || `Gemini API returned ${response.status}`);
  error.status = response.status;
  throw error;
}

async function streamInteraction(response, onText) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completed = false;

  const handleEvent = (event) => {
    let eventType = '';
    const data = [];
    for (const line of event.split('\n')) {
      if (line.startsWith('event:')) eventType = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    const payload = data.join('\n');
    if (!payload || payload === '[DONE]') return;
    const chunk = JSON.parse(payload);
    if (chunk.error) {
      const error = new Error(chunk.error.message || 'Gemini returned an error');
      error.status = chunk.error.code;
      throw error;
    }
    eventType = chunk.event_type || eventType;
    if (eventType === 'step.delta' && chunk.delta?.type === 'text' && chunk.delta.text) {
      onText(chunk.delta.text);
    }
    if (eventType === 'interaction.failed' || chunk.interaction?.status === 'failed') {
      const error = new Error(
        chunk.interaction?.error?.message || 'Gemini interaction failed',
      );
      error.status = chunk.interaction?.error?.code;
      throw error;
    }
    if (eventType === 'interaction.completed' || chunk.interaction?.status === 'completed') {
      completed = true;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n');
      let separator;
      while ((separator = buffer.indexOf('\n\n')) >= 0) {
        handleEvent(buffer.slice(0, separator));
        buffer = buffer.slice(separator + 2);
      }
      if (done) break;
    }
    if (buffer.trim()) handleEvent(buffer);
    if (!completed) throw new Error('Gemini stream ended before the interaction completed');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

app.post('/api/chat', async (req, res) => {
  const { messages } = req.body ?? {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages must be a non-empty array' });
  }
  if (messages.length > 100) {
    return res.status(400).json({ error: 'messages cannot contain more than 100 items' });
  }
  const invalidMessage = messages.some((message) => {
    if (!message || !['user', 'assistant'].includes(message.role)) return true;
    if (typeof message.content === 'string') return message.content.length > 100000;
    if (!Array.isArray(message.content) || message.content.length === 0) return true;
    return message.content.some((part) => {
      if (!part || typeof part !== 'object') return true;
      if (part.type === 'text') return typeof part.text !== 'string' || part.text.length > 100000;
      if (part.type === 'image') {
        return part.source?.type !== 'base64'
          || !/^image\/(png|jpeg|webp|heic|heif)$/.test(part.source.media_type)
          || typeof part.source.data !== 'string'
          || part.source.data.length % 4 !== 0
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(part.source.data);
      }
      return true;
    });
  });
  if (invalidMessage) {
    return res.status(400).json({ error: 'messages contains an invalid role or content block' });
  }

  const input = [{ type: 'text', text: 'Continue this conversation using the dialogue below as context.' }];
  for (const message of messages) {
    input.push({
      type: 'text',
      text: message.role === 'assistant' ? '\n\nAssistant:\n' : '\n\nUser:\n',
    });
    const parts = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content.map((part) => part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'image', data: part.source.data, mime_type: part.source.media_type });
    input.push(...parts);
  }
  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const modelAttempts = MODEL === 'gemini-3.8-flash'
      ? [MODEL, MODEL, 'gemini-3.6-flash']
      : [MODEL];
    let lastError;

    for (let attempt = 0; attempt < modelAttempts.length; attempt += 1) {
      if (attempt > 0) {
        if (controller.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      try {
        const upstream = await requestInteraction(modelAttempts[attempt], input, controller.signal);
        await streamInteraction(upstream, (text) => writeEvent(res, { t: 'text', v: text }));
        writeEvent(res, { t: 'done' });
        return;
      } catch (error) {
        lastError = error;
        if (!isHighDemandError(error) || attempt === modelAttempts.length - 1) throw error;
      }
    }
    throw lastError;
  } catch (err) {
    if (res.headersSent) {
      if (!controller.signal.aborted) {
        writeEvent(res, { t: 'error', v: err.message || 'Gemini request failed' });
      }
    } else if (!res.destroyed) {
      res.status(502).json({ error: err.message || 'Gemini request failed' });
    }
  } finally {
    if (res.headersSent && !res.writableEnded) res.end();
  }
});

app.listen(PORT, () => console.log(`Kalam is running at http://localhost:${PORT}`));
