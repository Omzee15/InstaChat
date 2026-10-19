# InstaChat — Comment Concierge

**Turn Instagram comments into conversations.** When someone comments on one of your reels or posts, this bot replies to the comment publicly, DMs them the resource they asked for, and — if you want — only hands it over once they follow you. It runs on Netlify (Functions + Blobs), uses Instagram's official API, and comes with a small password-protected dashboard.

<p>
  <b>Typical flow:</b> a reel says <i>"Comment PLAYBOOK and I'll send it to you"</i> → someone comments <code>PLAYBOOK</code> or <code>🔥</code> → the bot replies <i>"Sent to your DMs 📩"</i> → it DMs them a button message → they tap <b>I'm following ✅</b> → the bot checks they follow you → it sends the link.
</p>

---

## Contents
1. [Features](#features)
2. [How it works](#how-it-works)
3. [What you need](#what-you-need)
4. [Setup guide](#setup-guide)
5. [Using the dashboard](#using-the-dashboard)
6. [Configuration](#configuration)
7. [Limits & things to know](#limits--things-to-know)
8. [Troubleshooting](#troubleshooting)
9. [Development](#development)
10. [Project structure](#project-structure)
11. [Security & privacy](#security--privacy)

---

## Features
- **Per-post automations** — pick any post or reel, attach a resource link, set the messages.
- **Public reply + DM** — a random reply from your list (so it doesn't look like spam), then a private reply (DM) to the commenter.
- **Follow gate** — non-followers get a message with an *I'm following ✅* button. When they tap it the bot checks again, and keeps asking until they follow.
- **Comment matching** — answer *every* comment, or only comments containing specific words.
- **Smart filtering** — emoji and 1–3 word comments are answered automatically; longer comments and questions are flagged **Needs you** instead of getting a canned reply.
- **Existing comments** — when you automate a post that already has comments, you choose whether to answer those too or only new ones.
- **Dry-run mode** — a Live switch; while it's off the bot only *previews* what it would send.
- **Safe by default** — each comment is handled once, your own comments are ignored, comments you already replied to are skipped.
- **Instant or polling** — a webhook gives near-instant replies; a one-minute scheduled poll is the safety net.
- **Self-maintaining** — the long-lived Instagram token refreshes itself.

## How it works

```
                    ┌──────────────────────────────┐
 Instagram ───────► │ /webhook  (Netlify Function) │──┐   instant events
 (comments, taps)   └──────────────────────────────┘  │
                                                       ▼
 every minute ────► poll (scheduled Function) ───►  core logic (lib/core.js)
                                                       │
 You (browser) ───► dashboard + /api/* (Function) ─────┤
                                                       ▼
                                              Netlify Blobs (rules, activity, state)
```

**The follow gate, step by step**

1. A new comment arrives on an automated post.
2. If it's a short comment that matches your rule, the bot posts a public reply.
3. It sends the commenter a **private reply** (Instagram allows one per comment): *"Your resource is ready — I can only send it to followers. Tap the button below."*
   - Instagram will not tell an app whether a stranger follows you until they have messaged you, so this first message is always the gate. People you've chatted with before get the resource immediately.
4. The person taps **I'm following ✅**. That message opens the conversation, so the bot can now check `is_user_follow_business`.
5. Follows you → resource sent. Doesn't → *"Looks like you're not following yet"* with the button again. Repeat until they follow (gives up after 7 days).

## What you need

| Requirement | Notes |
|---|---|
| Instagram **Business or Creator** account | Personal accounts can't use the API. Switch in the Instagram app: *Settings → Account type and tools*. |
| A **Facebook account** + [Meta for Developers](https://developers.facebook.com) | Free. Registration asks for a phone number. |
| A [**Netlify**](https://www.netlify.com) account | The free tier is enough. |
| **Node.js 20+** and the **Netlify CLI** | `npm i -g netlify-cli` |
| A public **privacy-policy URL** | Meta requires one to publish the app. This repo ships a page at `/privacy`. |
| (optional) a custom domain | Nicer URLs for the Meta settings; the `*.netlify.app` URL works too. |

---

## Setup guide

The order matters a little: Meta needs your site's URLs, and your site needs a Meta token. Follow the steps in order.

### 1. Prepare the Instagram account
1. Make sure it's a **Business** or **Creator** account.
2. In the Instagram app: *Settings → Messages and story replies → Message controls* → allow **access to messages** for connected tools. (The wording shifts between app versions; the point is that connected apps must be allowed to read/send DMs.)

### 2. Create the Meta app and get a token
1. Go to <https://developers.facebook.com/apps/> and **Create app**.
   - Use case: **Manage messaging & content on Instagram**.
   - Give it any name (it isn't shown to commenters).
2. Open **Use cases → Customize → API setup with Instagram login**.
3. Under **1. Add required messaging permissions**, make sure these three are listed:
   - `instagram_business_basic`
   - `instagram_business_manage_comments`
   - `instagram_business_manage_messages`
4. Under **2. Generate access tokens**, click **Add account**, log in to your Instagram account and approve the permissions. If the account isn't offered, first add it as an **Instagram Tester** under *App roles → Roles* and accept the invite in the Instagram app (*Settings → Website permissions → Tester invites*).
5. Click **Generate token** next to your account and **copy it**. This is your `IG_ACCESS_TOKEN`. (It lasts ~60 days; the bot refreshes it automatically from then on.)

### 3. Deploy to Netlify
```bash
git clone https://github.com/Omzee15/InstaChat.git
cd InstaChat
npm install

netlify login
netlify sites:create --name your-site-name        # creates and links the site

# secrets (use any strong password for the dashboard)
netlify env:set IG_ACCESS_TOKEN "<token from step 2>" --secret --context production
netlify env:set ADMIN_PASSWORD  "<a strong password>"  --secret --context production
netlify env:set VERIFY_TOKEN    "$(openssl rand -hex 16)"

netlify deploy --prod
```
Your site is now at `https://your-site-name.netlify.app`. Opening it shows a login screen — use your `ADMIN_PASSWORD`. (Optionally add a custom domain in the Netlify dashboard.)

> **Before you deploy, edit `public/privacy.html`** — it names the Instagram account (`@om.buildwithom`) and a date. Replace those with yours. Meta and your commenters will read this page.

### 4. Finish the Meta app settings
Open the app → **App settings → Basic** and fill in:

| Field | Value |
|---|---|
| App domains | `your-site-name.netlify.app` (or your custom domain) |
| Privacy policy URL | `https://<your-site>/privacy` |
| User data deletion → *Data deletion instructions URL* | `https://<your-site>/data-deletion` |
| Category | e.g. *Business and pages* |
| App icon | a 1024×1024 PNG (`public/app-icon.png` is included if you want to reuse it) |

Click **Save Changes**.

### 5. Connect the webhook
Back in **Use cases → Customize → API setup with Instagram login → 3. Configure webhooks**:
1. **Callback URL:** `https://<your-site>/webhook`
2. **Verify token:** the value of `VERIFY_TOKEN` (`netlify env:get VERIFY_TOKEN`)
3. Click **Verify and save**.
4. In *Webhook fields*, make sure **comments** and **messaging_postbacks** (and **messages**) are **Subscribed**.

Optional but recommended: set your app secret so the bot can verify webhook signatures —
`netlify env:set APP_SECRET "<Instagram app secret>" --secret --context production` (shown on the same API-setup page).

### 6. Publish the app
Meta only sends webhooks, and only shows you comments from the public, once the app is **Published**.
**Publish** (left sidebar) → the checklist should read *"All required app settings are complete"* → **Publish**.

> While an app is in *development mode*, Instagram only returns comments from accounts that have a role on the app. If your dashboard shows a post with comments but the bot sees none, this is why.
> Because the bot only manages *your own* account, publishing is normally enough. If Meta later asks for App Review / Advanced Access for the permissions, follow their prompts.

### 7. Create your first automation
1. Open your site and log in.
2. Click a post → fill in the resource name and link → choose the options (see below) → **Save**.
3. Leave the switch on **Dry run** first. Click **Check now** and look at the *Recent activity* feed — it shows exactly what would be sent.
4. When you're happy, flip the switch to **Live**.

From here it runs by itself: a one-minute scheduled job plus the webhook.

---

## Using the dashboard

For each post you can set:

| Setting | What it does |
|---|---|
| **Automation on** | Master switch for that post. |
| **Resource name / link** | What you're sending. |
| **DM text** (optional) | Custom message. Placeholders: `{username}`, `{resource_url}`. Empty = a default message with the link. |
| **Only send to followers** | Turns on the follow gate (button + re-check). |
| **Message for non-followers** | The text shown with the *I'm following ✅* button. |
| **Reply to the comment** | Public reply. Put **one option per line** — one is picked at random. `{username}` is replaced. |
| **Which comments get a reply?** | *Every comment*, or *only comments containing specific words* (comma-separated, case-insensitive). |
| **Comments already on this post** | Asked when the post already has comments: reply only to **new** comments, or also to the **existing** ones (sent gradually, ~10/min, once Live). |

**Activity statuses:** *Delivered* (resource sent) · *Waiting for follow* · *Needs you* (a real comment/question left for you) · *Preview* (dry-run) · *Error* · *Expired* (never followed in 7 days).

**Header controls:** the **Dry run / Live** switch, **Check now** (manual poll), and sign out.

## Configuration

Environment variables (set on Netlify; `.env.example` lists them for local dev):

| Variable | Required | Purpose |
|---|---|---|
| `IG_ACCESS_TOKEN` | yes | Instagram API token from step 2. The bot refreshes it itself and keeps the newest copy in Blobs; if you set a *new* `IG_ACCESS_TOKEN`, the new one is used automatically. |
| `ADMIN_PASSWORD` | yes | Dashboard/API password. |
| `VERIFY_TOKEN` | for webhook | Must match the verify token in Meta. |
| `APP_SECRET` | recommended | Instagram app secret; lets the webhook reject forged requests. |
| `MIN_DELAY` / `MAX_DELAY` | no | Seconds of random pause between actions (default `1` / `3`). |
| `GRAPH_BASE` | no | Override the Graph API base URL (used by tests). |

**Where data lives:** [Netlify Blobs](https://docs.netlify.com/blobs/overview/) (store `bot`): `rules`, `activity` (last 300), `awaiting` (people who haven't followed yet), `settings` (Live switch, refreshed token), and one tiny `seen/<id>` marker per handled comment. It's site-level storage, so redeploying doesn't reset anything. Deleting the Netlify site does.

## Limits & things to know
- **One DM per comment.** Instagram allows a single private reply per comment, within 7 days of it. Everything after that depends on the person replying/tapping (which opens a 24-hour messaging window).
- **Follow status is hidden from strangers.** See [How it works](#how-it-works) — that's why the first message is always the gate.
- **Button support.** The bot sends a button template; if Instagram rejects it, it falls back to a quick-reply, then to plain text ("reply *following*").
- **Rate & spam.** Use several public-reply variations, keep Live mode's pace as is (a random delay between actions), and avoid blasting identical text.
- **Serverless time limit.** Each poll has a ~24-second budget; large backlogs are worked through over several minutes automatically.
- **Resource links must be publicly viewable**, or your followers will hit a login wall.
- Only comments on **your own account's** media are handled.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Post shows *N comments*, bot sees none | App is still in development mode — **Publish** it (step 6). |
| Dashboard says *unauthorized* | Wrong `ADMIN_PASSWORD`, or the env var isn't set for the **production** context. |
| *Verify and save* fails in Meta | `VERIFY_TOKEN` in Netlify ≠ the one typed in Meta, or the site isn't deployed. Test: `curl "https://<site>/webhook?hub.verify_token=<token>&hub.challenge=ok"` should print `ok`. |
| `User consent is required to access user profile` (code 230) | Expected for people who never messaged you. The bot treats it as "unknown" and sends the follow button first. |
| Replies show `Hey !` with no name | Update to the latest code — the commenter name is read from `from.username`. |
| DMs fail with a permissions error | Token missing `instagram_business_manage_messages`, or *Allow access to messages* is off in Instagram. Regenerate the token after fixing. |
| Token expired | The bot refreshes every ~20 days. If it was offline too long, generate a new token (step 2), run `netlify env:set IG_ACCESS_TOKEN "<new>" --secret --context production` and redeploy — the new token takes over automatically. |
| `netlify env:set --secret` errors | Add `--context production` (secrets can't be set for the *dev* context). |

Function logs: `netlify logs:function poll` / `netlify logs:function webhook`.

## Development
```bash
npm install
npm test          # end-to-end tests against a fake Instagram server — sends nothing real
npm run dev       # netlify dev (local site + functions)
npm run deploy    # netlify deploy --prod
```
`test/e2e.mjs` spins up a fake Instagram API and drives the real bot logic with an in-memory store: dry-run behaviour, follow gate, button taps (polling and webhook), de-duplication, and "needs a human" filtering.

## Project structure
```
lib/core.js                   bot logic (storage- and HTTP-agnostic)
lib/stores.js                 storage adapters: Netlify Blobs + in-memory (tests)
netlify/functions/api.mjs     dashboard API (password protected)
netlify/functions/webhook.mjs Instagram webhook receiver
netlify/functions/poll.mjs    scheduled job, every minute
public/index.html             dashboard (single file, no build step)
public/privacy.html           privacy policy page required by Meta
test/e2e.mjs                  end-to-end tests
netlify.toml                  build, redirects, headers
PALETTE.md                    colour tokens used by the UI
```

## Security & privacy
- The dashboard and API require `ADMIN_PASSWORD` (compared in constant time). Use a long random one.
- The token and password live in Netlify environment variables (marked secret), never in the repo — `.env`, `.admin-password` and `.netlify/` are git-ignored.
- The bot stores commenter usernames/IDs and message text only as long as needed (activity is capped; pending follow checks expire after 7 days). Keep `public/privacy.html` accurate for what you actually do.
- Set `APP_SECRET` so forged webhook calls are rejected.
- You are responsible for using this within [Instagram's platform terms](https://developers.facebook.com/terms/) and your local messaging/privacy laws; don't message people who haven't engaged with you.
