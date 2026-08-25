# 🔑 TokenReply KeyPool Rotator

**GeminiForJanitors, but for TokenReply.** One endpoint, unlimited keys.
JanitorAI sees a single proxy; behind it, every prompt rotates to the next key
in your pool — so one key's daily limit is no longer your limit.

```
JanitorAI  →  https://your-app.onrender.com/v1  →  api.tokenreply.com
              (rotates your keys per prompt)        (sees normal requests)
```

## 🚀 Deploy on Render

1. **Put this repo on GitHub**: create a new repository (leave all checkboxes
   unchecked), then on the next page click **"uploading an existing file"** and
   drag in all these files plus the `public` folder. Commit.
2. **Deploy the blueprint**: on [dash.render.com](https://dashboard.render.com) →
   **New +** → **Blueprint** → connect your repo. Render reads `render.yaml`.
3. **Add your keys**: Render service → **Environment**:
   - `KEYS` → paste **all** your TokenReply API keys (commas or new lines)
   - `MASTER_KEY` → auto-generated; reveal it with the 👁 icon and copy it
4. Your app URL: `https://<your-app>.onrender.com`

## 🤖 Hook it into JanitorAI

JanitorAI → chat → **API Settings** → custom/OpenAI-compatible proxy:

| JanitorAI field | Value |
|---|---|
| **Proxy URL** | `https://<your-app>.onrender.com/v1` |
| **Proxy key** | your `MASTER_KEY` from Render |
| **Model** | any model your TokenReply account can call, e.g. `gpt-4o` |

Every prompt now hits TokenReply with a fresh key from your pool. Watch the
dashboard at `https://<your-app>.onrender.com/` (unlock with the master key).

## ⚙️ Environment variables

| Var | Required | Purpose |
|---|---|---|
| `KEYS` (or `TOKENREPLY_KEYS`) | ✅ | All your TokenReply keys |
| `MASTER_KEY` | recommended | Protects endpoint + dashboard |
| `UPSTREAM_BASE` | – | default `https://api.tokenreply.com/v1` |
| `ROTATION` | – | `round-robin` (default), `least-used`, `random` |
| `COOLDOWN_SECONDS` | – | rest time after a 429 (default `60`) |
| `MAX_ATTEMPTS` | – | keys to try per request (default `6`) |

## 💻 Run locally

```bash
node server.js     # http://localhost:8080
```

Paste keys in the dashboard; they persist in `data/store.json`.
(On Render always use the `KEYS` env var — its disk is wiped per redeploy.)

## 📝 Notes

- Render free tier sleeps after ~15 min idle. Optional keep-warm: free
  [UptimeRobot](https://uptimerobot.com) monitor on `https://<app>.onrender.com/health` every 5 min.
- This spreads usage across **your own** keys — stay within TokenReply's ToS.
- Health check: `GET /health` · Admin API: `GET /api/state` (`x-admin-key: MASTER_KEY`)
