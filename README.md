# Kalam

A chat app with streaming replies, Markdown and code blocks, image input, voice dictation, read-aloud, and light/dark themes.

## Run it

Requires Node 20.6 or newer.

```bash
npm install
cp .env.example .env
npm run dev
```

Before starting, set `GEMINI_API_KEY`, `DATABASE_URL` for your MySQL database, and a long random `SESSION_SECRET` in `.env`. On Windows PowerShell, copy the template with `Copy-Item .env.example .env`. Keep `.env` private.

Generate a session secret with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Open http://localhost:3000. The app creates its MySQL tables when it starts.

The server uses the Gemini Interactions API with `gemini-3.8-flash` by default. For high-demand errors before text starts streaming, it retries once and then falls back to `gemini-3.6-flash`. You can override the primary model with `GEMINI_MODEL`.

## Deploy to Render

Push this project to a GitHub repository without committing `.env`, then create a Render Blueprint from that repository. Render reads `render.yaml`; set `GEMINI_API_KEY`, `DATABASE_URL`, and `SESSION_SECRET` as environment variables. Use a MySQL service reachable from Render. The health check is available at `/api/health`.

## How it fits together

- `server.js` receives the chat, calls the model with your API key (kept on the server), and streams the reply back.
- `public/index.html` is the front end: sign-in/register, chat list, image/video attach, voice dictation, and read-aloud.
- Users, chats, messages, and sessions are stored in MySQL. Image/video frames are sent to Gemini but not stored in the database.

## API

`GET /api/health`

Returns service status and the configured model.

`POST /api/auth/register`, `POST /api/auth/login`, and `POST /api/auth/logout`

Register or sign in with an email and password (minimum 8 characters). Authentication uses secure, HTTP-only session cookies.

`GET /api/auth/me`

Returns the current signed-in user, or `{"user":null}`.

`GET /api/chats`, `POST /api/chats`, `GET /api/chats/:id/messages`, `PATCH /api/chats/:id`, `DELETE /api/chats/:id`

Authenticated endpoints for a user's chat history.

`POST /api/chat`

Accepts `chatId` and a `messages` array. Messages may contain text or base64 image blocks:

```json
{
  "chatId": "your-chat-uuid",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Explain this image" },
        {
          "type": "image",
          "source": {
            "type": "base64",
            "media_type": "image/png",
            "data": "<base64>"
          }
        }
      ]
    }
  ]
}
```

The server forwards requests to Gemini's Interactions API and streams the reply to the browser using Server-Sent Events. Text chunks look like `{"t":"text","v":"..."}`, completion is `{"t":"done"}`, and API errors are `{"t":"error","v":"..."}`.

`POST /api/transcribe` accepts a base64 audio recording and returns a separate transcript. Video uploads are limited to 50 MB and 120 seconds; the browser samples one frame every 2 seconds.

Video audio capture requires a browser that supports `HTMLMediaElement.captureStream()` and `MediaRecorder`.
