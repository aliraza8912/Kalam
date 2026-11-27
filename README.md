# Kalam

A chat app with streaming replies, Markdown and code blocks, image input, voice dictation, read-aloud, and light/dark themes.

## Run it

Requires Node 20.6 or newer.

```bash
npm install
cp .env.example .env     # then put your Google AI Studio key in .env
npm run dev
```

Open http://localhost:3000. On a hosting service, set `GEMINI_API_KEY` as an environment variable and use `npm start`.

The server uses the Gemini Interactions API with `gemini-3.8-flash` by default. For high-demand errors before text starts streaming, it retries once and then falls back to `gemini-3.6-flash`. You can override the primary model with `GEMINI_MODEL`.

## Deploy to Render

Push this project to a GitHub repository without committing `.env`, then create a Render Blueprint from that repository. Render reads `render.yaml`; enter your Gemini API key as the `GEMINI_API_KEY` environment variable when prompted. The health check is available at `/api/health`.

## How it fits together

- `server.js` receives the chat, calls the model with your API key (kept on the server), and streams the reply back.
- `public/index.html` is the whole front end: chat list, message rendering, image attach, voice.
- Chats are saved in the browser (`localStorage`) for now. Images are not saved after a reload.

## API

`GET /api/health`

Returns service status and the configured model.

`POST /api/chat`

Accepts a JSON body with a `messages` array. Messages may contain text or base64 image blocks:

```json
{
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

## Next steps

1. MySQL: add users and `chats` / `messages` tables, and replace `load()` / `save()` in `index.html` with API calls.
2. Login: bcrypt for passwords, JWT or sessions.
3. Video: pull frames in the browser with a `<canvas>`, send them as images, and transcribe the audio separately.
4. Deploy to Render using the `render.yaml` Blueprint and set `GEMINI_API_KEY` there.
