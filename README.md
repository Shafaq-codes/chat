# Guest Chat

Guest chat: pick a unique username (no password), search for someone online, chat 1-to-1.

## How it works
- **Account:** it lives in your browser and stays open until you clear this site's data (Chrome: Settings > Privacy > Delete browsing data > **Cookies and other site data**). Clearing only "cached images and files" does not log you out. After clearing (or on another browser or device) you create a new username.
- **Usernames are forever:** every username ever taken is saved in MongoDB. Nobody can register an old username again. **Leave** deletes your chats and retires your username for good.
- **Chats:** saved for **24 hours** and shown to both people. After that they disappear for both people and are deleted from MongoDB.
- **Nothing else is stored.** MongoDB holds only three things: usernames (plus the hash of the owner's secret and their block list), the list of retired usernames, and chats for 24 hours. Your browser keeps only the saved session.

## Spam protection: Cloudflare Turnstile CAPTCHA (free)
New accounts must pass a Cloudflare CAPTCHA. Returning users with a saved session are never asked.
1. Go to dash.cloudflare.com > **Turnstile** > **Add widget**. Add your site's domain (add `localhost` too while testing). Pick "Managed".
2. Copy the **Site key** and the **Secret key** into `.env` as `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET`. Set both, or neither (the server refuses to start with only one).
3. To test locally without a real widget, Cloudflare publishes dummy keys that always pass (see Cloudflare's Turnstile "testing" page). Never use dummy keys on a public site.

If both keys are empty the CAPTCHA is **off** and the server prints a warning. If Cloudflare cannot be reached, new sign-ups are refused until it can.

## Run locally
    npm install
    npm start            # http://localhost:3000, everything kept in memory

## With MongoDB
1. Copy `.env.example` to `.env` and fill in `MONGODB_URI` (never commit `.env`).
2. `npm run start:env` (Node 20.6 or newer), or set the same variables in your host's dashboard.

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | Atlas connection string. Empty = memory only (everything is lost on restart). |
| `MONGODB_DB` | Database name (default `guestchat`). |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | Cloudflare CAPTCHA keys (see above). |
| `MAX_ACCOUNTS_PER_IP` | New accounts one network may create per day (default 300, sized for a college Wi-Fi). |
| `MAX_SOCKETS_PER_IP` | Open connections from one network (default 500). |
| `MAX_JOINS_PER_IP` | Login and sign-up attempts per network per minute (default 200). |
| `MAX_USERS`, `MAX_MESSAGES` | Capacity limits (defaults 100000 each). |
| `MESSAGE_TTL_MINUTES` | How long chats live (default 1440 = 24 hours). |
| `TRUST_PROXY` | **Required on Render, Railway and similar hosts.** Set it to how many proxies sit in front of your server: `1` normally, `2` if Cloudflare's proxy is also in front. Without it, every student looks like one network (the host's) and the per-network limits would block everyone. |
| `FORCE_HTTPS`, `ALLOWED_ORIGINS` | Deployment settings, see `SECURITY.md`. |

Chats are removed by the server every 30 seconds and by a MongoDB expiry index (MongoDB checks about once a minute). Expired chats are never shown, even before they are removed.
