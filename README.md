# 🧑‍🍳 Pantry Buddy

> An AI that lives in your flatmate group chat.

Pantry Buddy is a Telegram bot that manages your shared household pantry — tracking inventory, preventing food waste, and suggesting recipes. It runs **autonomously, for free**, on Cloudflare Workers, and uses **Gemini 2.5 Flash live** for every intelligent action.

---

## Demo

| Action | What happens |
|---|---|
| Send a fridge photo | Bot identifies every item, estimates quantity + expiry |
| Send a voice note | Bot transcribes, parses intent, updates inventory |
| `/cook` | Recipe using items expiring within 3 days |
| `/another` | Different recipe than the last one |
| `/have biryani` | Checks if you can make it + shopping list |
| `/list` | Inventory sorted by expiry with urgency tags |
| Every 8 AM | Auto-briefing with expiry alerts + recipe suggestion |

---

## Architecture

```
User (Telegram)
      │  photo / voice / text
      ▼
Telegram Bot API
      │  webhook POST
      ▼
Cloudflare Worker  ◄──►  Cloudflare KV  (inventory storage)
      │
      │  live API call for every intelligent action
      ▼
Gemini 2.5 Flash  (vision + language + audio)

Cloudflare Cron Trigger → fires daily at 02:30 UTC (08:00 IST)
```

**Zero npm dependencies.** The entire bot is a single `worker.js` file (~500 lines) using only standard Web APIs.

---

## Features

**Inventory management**
- Add by photo (multimodal Gemini vision call)
- Add by voice note (Gemini speech + intent parsing)
- Add by free-text `/add`
- `/used <amount> <item>` — partial quantity removal with soft matching
- `/undo` — reverts the last change
- `/list` — sorted by expiry with `[EXPIRED]`, `[TODAY]`, `[1d]` tags
- `/clear` — wipes inventory

**Cooking**
- `/cook` — recipe anchored on items expiring soonest
- `/cook <ingredient>` — force a specific ingredient
- `/another` — genuinely different from the last suggestion
- `/have <dish>` — feasibility check + what to buy

**Proactive**
- Daily 8 AM briefing via Cloudflare Cron (silent on quiet days)
- Briefing skipped automatically when nothing is expiring

**Multi-user**
- Works in private chats and group chats
- Each chat has isolated inventory (keyed by Telegram chat ID)

---

## Tech Stack

| Layer | Choice |
|---|---|
| Chat interface | Telegram Bot API |
| Compute | Cloudflare Workers (free tier) |
| Storage | Cloudflare KV (free tier) |
| AI model | Gemini 2.5 Flash (free tier) |
| Language | JavaScript (single file, 0 npm packages) |

**Estimated monthly cost: ₹0.**

---

## Setup

### Prerequisites
- Cloudflare account (free)
- Google AI Studio account (free) — for Gemini API key
- Telegram account

### 1. Create a Telegram bot
Message `@BotFather` on Telegram:
```
/newbot
```
Save the **bot token** it gives you.

### 2. Get a Gemini API key
Go to [aistudio.google.com](https://aistudio.google.com) → Get API Key → Create API key.

### 3. Deploy to Cloudflare Workers
1. Go to [workers.cloudflare.com](https://workers.cloudflare.com) → Create Worker
2. Paste the contents of `worker.js` into the editor
3. Click **Deploy**

### 4. Add secrets
In your Worker dashboard → **Settings → Variables → Secrets**:
```
BOT_TOKEN       →  your Telegram bot token
GEMINI_API_KEY  →  your Gemini API key
```

### 5. Create KV namespace
Cloudflare Dashboard → **Workers & Pages → KV → Create namespace**
- Name it `PANTRY`
- In your Worker Settings → **Variables → KV Namespace Bindings**
- Add binding: Variable name = `PANTRY`, KV namespace = the one you just created

### 6. Set webhook
Open this URL in your browser (replace values):
```
https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook?url=https://<YOUR_WORKER_NAME>.<YOUR_SUBDOMAIN>.workers.dev
```

### 7. Set up cron trigger (for 8 AM briefing)
Worker dashboard → **Triggers → Cron Triggers → Add Cron Trigger**
```
30 2 * * *
```
(fires at 02:30 UTC = 08:00 IST)

### 8. Set command menu (optional but nice)
Message `@BotFather`:
```
/setcommands
```
Then paste:
```
list - Show pantry inventory
cook - Suggest a recipe using expiring items
another - Different recipe than the last one
have - Check if you can make a dish (/have biryani)
used - Mark item as used (/used 3 eggs)
add - Add item manually (/add milk 1L)
undo - Revert last change
briefing - Today's expiry update and recipe
clear - Wipe inventory
help - Show all commands
```

---

## Usage

Add your bot to a Telegram group (or use it in DMs):

```
https://t.me/YourBotUsername
```

Send `/start` or `/help` to see all commands.

---

## Cost Analysis

One week of real usage by 3 flatmates:

| Resource | Free tier limit | Observed usage |
|---|---|---|
| Cloudflare Workers requests | 100,000/day | ~30/day |
| Cloudflare KV reads | 100,000/day | ~50/day |
| Cloudflare KV writes | 1,000/day | ~15/day |
| Gemini requests/day | 250/day | ~17/day |

No credit card required. Hard caps mean no accidental bills.

---

## Roadmap

- [ ] Tap-to-mark-used inline buttons in Telegram messages
- [ ] Voice commands for cooking queries
- [ ] Hindi / regional language support
- [ ] Receipt photo → bulk inventory add
- [ ] Grocery delivery integration (Blinkit, Zepto)

---

## License

MIT
