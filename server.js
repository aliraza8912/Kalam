import express from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET;
const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE = 'kalam.sid';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const SYSTEM =
  'You are Kalam, a thoughtful assistant. Answer plainly and warmly. ' +
  'When you write code, use fenced code blocks with a language tag, keep it clean, and explain the key decisions briefly.';
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));

for (const [name, value] of Object.entries({
  GEMINI_API_KEY: API_KEY,
  DATABASE_URL,
  SESSION_SECRET,
})) {
  if (!value) {
    console.error(`Missing ${name}. Set it in the environment before starting Kalam.`);
    process.exit(1);
  }
}
if (SESSION_SECRET.length < 32) {
  console.error('SESSION_SECRET must contain at least 32 characters.');
  process.exit(1);
}

const pool = mysql.createPool(DATABASE_URL);
const app = express();
const production = process.env.NODE_ENV === 'production';

if (production) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '30mb' }));

class MySQLSessionStore extends session.Store {
  constructor(connectionPool) {
    super();
    this.pool = connectionPool;
  }

  get(id, callback) {
    this.pool.execute('SELECT data, expires FROM sessions WHERE session_id = ?', [id])
      .then(async ([rows]) => {
        const row = rows[0];
        if (!row) return callback(null, null);
        if (row.expires <= Date.now()) {
          await this.destroy(id, callback);
          return;
        }
        callback(null, JSON.parse(row.data));
      })
      .catch(callback);
  }

  set(id, data, callback = () => {}) {
    const expires = data.cookie?.expires
      ? new Date(data.cookie.expires).getTime()
      : Date.now() + SESSION_MAX_AGE;
    this.pool.execute(
      'INSERT INTO sessions (session_id, expires, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE expires = VALUES(expires), data = VALUES(data)',
      [id, expires, JSON.stringify(data)],
    ).then(() => callback(null)).catch(callback);
  }

  destroy(id, callback = () => {}) {
    this.pool.execute('DELETE FROM sessions WHERE session_id = ?', [id])
      .then(() => callback(null))
      .catch(callback);
  }

  touch(id, data, callback) {
    this.set(id, data, callback);
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Please sign in first.' });
  next();
}

function validChatMessages(messages) {
  return Array.isArray(messages)
    && messages.length > 0
    && messages.length <= 100
    && messages.every((message) => {
      if (!message || !['user', 'assistant'].includes(message.role)) return false;
      if (typeof message.content === 'string') return message.content.length <= 100000;
      if (!Array.isArray(message.content) || !message.content.length) return false;
      return message.content.every((part) => {
        if (!part || typeof part !== 'object') return false;
        if (part.type === 'text') {
          return typeof part.text === 'string' && part.text.length <= 100000;
        }
        if (part.type === 'image') {
          return part.source?.type === 'base64'
            && /^image\/(png|jpeg|webp|heic|heif)$/.test(part.source.media_type)
            && typeof part.source.data === 'string'
            && part.source.data.length % 4 === 0
            && /^[A-Za-z0-9+/]+={0,2}$/.test(part.source.data);
        }
        return false;
      });
    });
}

function toGeminiInput(messages) {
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
  return input;
}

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
  return [429, 503].includes(Number(error.status))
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
      const error = new Error(chunk.interaction?.error?.message || 'Gemini interaction failed');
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

async function generateWithFallback(input, signal, onText) {
  const models = MODEL === 'gemini-3.8-flash'
    ? [MODEL, MODEL, 'gemini-3.6-flash']
    : [MODEL];
  let lastError;

  for (let attempt = 0; attempt < models.length; attempt += 1) {
    if (attempt > 0) {
      if (signal.aborted) throw new Error('Request cancelled');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    let hasOutput = false;
    try {
      const response = await requestInteraction(models[attempt], input, signal);
      await streamInteraction(response, (text) => {
        hasOutput = true;
        onText(text);
      });
      return;
    } catch (error) {
      lastError = error;
      if (!isHighDemandError(error) || hasOutput || attempt === models.length - 1) throw error;
    }
  }
  throw lastError;
}

const poolSessionStore = new MySQLSessionStore(pool);
app.use(session({
  name: SESSION_COOKIE,
  secret: SESSION_SECRET,
  store: poolSessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
    maxAge: SESSION_MAX_AGE,
  },
}));

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', model: MODEL });
});

app.get('/api/auth/me', (req, res) => {
  res.json({ user: req.session.user || null });
});

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => error ? reject(error) : resolve());
  });
}

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new HttpError(400, 'Password must have at least 8 characters and be at most 72 UTF-8 bytes.');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  let result;
  try {
    [result] = await pool.execute(
      'INSERT INTO users (email, password_hash) VALUES (?, ?)',
      [email, passwordHash],
    );
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'An account with that email already exists.');
    throw error;
  }

  await regenerateSession(req);
  req.session.user = { id: String(result.insertId), email };
  res.status(201).json({ user: req.session.user });
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  if (!email || typeof password !== 'string') throw new HttpError(400, 'Email and password are required.');

  const [rows] = await pool.execute(
    'SELECT id, email, password_hash FROM users WHERE email = ?',
    [email],
  );
  if (!rows.length || !await bcrypt.compare(password, rows[0].password_hash)) {
    throw new HttpError(401, 'Email or password is incorrect.');
  }

  await regenerateSession(req);
  req.session.user = { id: String(rows[0].id), email: rows[0].email };
  res.json({ user: req.session.user });
}));

app.post('/api/auth/logout', asyncRoute(async (req, res) => {
  if (req.session) {
    await new Promise((resolve, reject) => {
      req.session.destroy((error) => error ? reject(error) : resolve());
    });
  }
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
  });
  res.json({ ok: true });
}));

app.use('/api', requireAuth);

app.get('/api/chats', asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    'SELECT id, title, updated_at FROM chats WHERE user_id = ? ORDER BY updated_at DESC',
    [req.session.user.id],
  );
  res.json(rows);
}));

app.post('/api/chats', asyncRoute(async (req, res) => {
  const id = randomUUID();
  const title = typeof req.body?.title === 'string' && req.body.title.trim()
    ? req.body.title.trim().slice(0, 120)
    : 'New chat';
  await pool.execute('INSERT INTO chats (id, user_id, title) VALUES (?, ?, ?)', [
    id,
    req.session.user.id,
    title,
  ]);
  res.status(201).json({ id, title });
}));

app.get('/api/chats/:id/messages', asyncRoute(async (req, res) => {
  const [chats] = await pool.execute(
    'SELECT id FROM chats WHERE id = ? AND user_id = ?',
    [req.params.id, req.session.user.id],
  );
  if (!chats.length) throw new HttpError(404, 'Chat not found.');
  const [messages] = await pool.execute(
    'SELECT role, content AS text FROM messages WHERE chat_id = ? ORDER BY id',
    [req.params.id],
  );
  res.json(messages);
}));

app.patch('/api/chats/:id', asyncRoute(async (req, res) => {
  const title = req.body?.title;
  if (typeof title !== 'string' || !title.trim()) throw new HttpError(400, 'A chat title is required.');
  const [result] = await pool.execute(
    'UPDATE chats SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?',
    [title.trim().slice(0, 120), req.params.id, req.session.user.id],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Chat not found.');
  res.json({ ok: true });
}));

app.delete('/api/chats/:id', asyncRoute(async (req, res) => {
  const [result] = await pool.execute(
    'DELETE FROM chats WHERE id = ? AND user_id = ?',
    [req.params.id, req.session.user.id],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Chat not found.');
  res.json({ ok: true });
}));

app.post('/api/transcribe', asyncRoute(async (req, res) => {
  const audio = req.body?.audio;
  if (!audio || typeof audio.data !== 'string' || audio.data.length > 20_000_000
    || audio.data.length % 4 !== 0
    || !/^audio\/(webm|ogg|mp4|mpeg|wav|mp3|flac|aac)(;.*)?$/.test(audio.mime_type || '')
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio.data)) {
    throw new HttpError(400, 'A supported base64 audio recording is required.');
  }

  const input = [
    { type: 'text', text: 'Transcribe the speech in this audio accurately. Return only the transcript.' },
    { type: 'audio', data: audio.data, mime_type: audio.mime_type.split(';')[0] },
  ];
  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  let transcript = '';
  await generateWithFallback(input, controller.signal, (text) => {
    transcript += text;
  });
  res.json({ transcript: transcript.trim() });
}));

app.post('/api/chat', asyncRoute(async (req, res) => {
  const { chatId, messages } = req.body ?? {};
  if (typeof chatId !== 'string' || !/^[0-9a-f-]{36}$/i.test(chatId)) {
    throw new HttpError(400, 'A valid chatId is required.');
  }
  if (!validChatMessages(messages) || messages[messages.length - 1].role !== 'user') {
    throw new HttpError(400, 'messages must end with a valid user message.');
  }
  const [chats] = await pool.execute(
    'SELECT id FROM chats WHERE id = ? AND user_id = ?',
    [chatId, req.session.user.id],
  );
  if (!chats.length) throw new HttpError(404, 'Chat not found.');

  const latest = messages[messages.length - 1];
  const userText = typeof latest.content === 'string'
    ? latest.content
    : latest.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .concat(latest.content.some((part) => part.type === 'image') ? '\n[Image attached]' : '')
      .trim();
  await pool.execute(
    'INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)',
    [chatId, 'user', userText || '[Image attached]'],
  );
  await pool.execute('UPDATE chats SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [chatId]);

  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    let reply = '';
    await generateWithFallback(toGeminiInput(messages), controller.signal, (text) => {
      reply += text;
      writeEvent(res, { t: 'text', v: text });
    });
    await pool.execute(
      'INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)',
      [chatId, 'assistant', reply],
    );
    await pool.execute('UPDATE chats SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [chatId]);
    writeEvent(res, { t: 'done' });
  } catch (error) {
    if (res.headersSent) {
      if (!controller.signal.aborted) writeEvent(res, { t: 'error', v: error.message || 'Gemini request failed' });
    } else if (!res.destroyed) {
      res.status(502).json({ error: error.message || 'Gemini request failed' });
    }
  } finally {
    if (res.headersSent && !res.writableEnded) res.end();
  }
}));

app.use(express.static(PUBLIC_DIR));

app.use((error, _req, res, _next) => {
  if (res.destroyed) return;
  if (res.headersSent) return res.end();
  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error('Request failed:', error);
  res.status(status).json({ error: status >= 500 ? 'The request could not be completed.' : error.message });
});

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chats (
      id CHAR(36) NOT NULL PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      title VARCHAR(120) NOT NULL DEFAULT 'New chat',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX chats_user_updated (user_id, updated_at),
      CONSTRAINT chats_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      chat_id CHAR(36) NOT NULL,
      role ENUM('user', 'assistant') NOT NULL,
      content MEDIUMTEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX messages_chat_id (chat_id, id),
      CONSTRAINT messages_chat_fk FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id VARCHAR(128) NOT NULL PRIMARY KEY,
      expires BIGINT UNSIGNED NOT NULL,
      data MEDIUMTEXT NOT NULL,
      INDEX sessions_expires (expires)
    ) ENGINE=InnoDB
  `);
  await pool.execute('DELETE FROM sessions WHERE expires <= ?', [Date.now()]);
}

try {
  await initializeDatabase();
  app.listen(PORT, () => console.log(`Kalam is running at http://localhost:${PORT}`));
} catch (error) {
  console.error('Could not initialize MySQL. Check DATABASE_URL and database permissions.', error);
  process.exitCode = 1;
}
