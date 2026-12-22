# 2. Website prompts (run in the `eicetech_latest_site` repo)

Run these in order, each in a fresh Claude Code session opened in the website repo.
Copy everything inside a prompt's box. Each prompt is self-contained. Do not skip the testing at the end of each one.
You commit and push; the prompts tell Claude not to.

Do document 1 (staging server) first, so you can test against the real backend.
Until then you can test locally (see "Local testing" below).

## Local testing (optional, before the server exists)

1. Chatbot repo: in `.env` set `TURNSTILE_ENFORCE=false`, run `npm run dev` (it listens on port 8080).
2. Website repo: `npm run dev` (port 3000). Prompt A adds a development-only proxy so `/chatbot-api/*` reaches port 8080.
3. In the website's `.env.local` leave `NEXT_PUBLIC_TURNSTILE_SITE_KEY` empty (the widget is skipped and the
   chatbot, with enforcement off, accepts that) and set `NEXT_PUBLIC_CHATBOT_ENABLED=true`.

---

## The backend contract (what the prompts rely on)

Base path on the website's own domain: `/chatbot-api/` (Nginx forwards it to the chatbot).

`POST /chatbot-api/session`
- Body: `{ "captchaToken": "<Turnstile token>" }`
- 200: `{ "sessionToken": "...", "expiresInSeconds": 1800 }`
- 403 verification failed, 429 too many attempts, 503 verification unavailable.

`POST /chatbot-api/chat`
- Header: `x-chat-session: <sessionToken>`
- Body: `{ "message": "<max 2000 chars>", "history": [ { "role": "user"|"assistant", "content": "..." } ] }`
  (send the last 6 turns, not including the new message)
- 200: `{ "reply": "text", "booking": { "wantsDemo": bool, "saved": bool, "bookingId": number|null, "lead"?: { "name", "email", "company", "message" } }, "sources": [ { "title", "url" } ] }`
- 401 `{ "code": "SESSION_REQUIRED" }`: the session is missing or expired. Get a new session and retry once.
- 429 `{ "error": "...", "code": "per-minute" | "per-ip-day" | "global-day" }`: show the `error` text.
- 400/413/502: show a generic "try again" message.

`reply` is plain text. Bullet lines start with `- `. It never contains HTML.
`booking.lead` appears only on the single turn where a NEW demo request was recorded.

---

# PROMPT A: the chat button and window

```
You are working in the EICE website repo (Next.js 16, React 19, TypeScript, CSS Modules). Task: add a floating AI chat assistant ("EICE AI Assistant") that talks to a separate chatbot backend. Do NOT commit or push.

READ FIRST (mandatory):
1. AGENTS.md and the matching guides in node_modules/next/dist/docs/ (this Next.js version has breaking changes; check the guides for client components, next/dynamic / lazy loading, and cacheComponents).
2. doc/DEVELOPMENT_RULES.md. Follow it fully: WCAG 2.1 AA, Lighthouse 90+, one component per folder (Component.tsx + Component.module.css), reuse existing colour variables from src/app/globals.css and existing Icons (src/components/Icons/Icons.tsx has ChatBubbleIcon and CloseIcon), dark mode must work, respect prefers-reduced-motion.
3. src/components/TalkToExpert/TalkToExpert.tsx and its CSS (a fixed floating launcher at right 24px, bottom 24px, z-index 40; 16px on mobile), src/lib/captcha.ts and src/components/Captcha/Captcha.tsx (Cloudflare Turnstile helpers: loadTurnstile, SITE_KEY), and src/app/layout.tsx.

BACKEND CONTRACT (the backend already exists; do not change it):
- Same-origin base path: /chatbot-api/
- POST /chatbot-api/session  body {"captchaToken": string}  -> 200 {"sessionToken": string, "expiresInSeconds": number}. Errors: 403 verification failed, 429 too many attempts, 503 verification unavailable.
- POST /chatbot-api/chat  header "x-chat-session: <sessionToken>"  body {"message": string (max 2000 chars), "history": [{"role":"user"|"assistant","content":string}] (last 6 turns, excluding the new message)}
  -> 200 {"reply": string, "booking": {"wantsDemo": boolean, "saved": boolean, "bookingId": number|null, "lead"?: {"name":string,"email":string,"company":string,"message":string}}, "sources": [{"title":string,"url":string}]}
  -> 401 {"code":"SESSION_REQUIRED"}: session missing or expired: create a new session and retry the chat request ONCE.
  -> 429 {"error": string, "code": string}: show the error text. 400/413/502: show a generic "Sorry, something went wrong. Please try again." message.
- "reply" is plain text. Lines starting with "- " are bullet points. It never contains HTML.

BUILD:
1. New component src/components/ChatWidget/ (ChatWidget.tsx + ChatWidget.module.css) and a client helper src/lib/chat.ts (typed API calls, session handling: keep the session token in memory, create it lazily on first send, renew on 401 or when it is within a minute of expiring).
2. A separate floating round button, bottom-right, ABOVE the existing Talk to Expert launcher so they never overlap (measure the launcher's real size/offset from its CSS and place the chat button with a 12px gap above it; adjust for mobile where the launcher is at 16px). Use ChatBubbleIcon. aria-label "Open EICE AI Assistant chat", aria-expanded, aria-controls. Same z-index layer logic as the launcher; the open chat panel must sit above the page but not hide the Talk to Expert launcher state when that panel is open (check how TalkToExpert handles its own open state and avoid both panels being open at once if that is simple; otherwise just make sure neither is unusable).
3. Performance: the always-loaded part must be tiny (only the button). Load the chat panel code and Turnstile on first click with next/dynamic (ssr: false) or React.lazy. No new npm dependencies.
4. Chat panel: title "EICE AI Assistant"; a short greeting message shown locally ("Hi! I can help with EICE products, services and demo requests."); message list; textarea input with Enter to send and Shift+Enter for a new line; send button; visible typing indicator while waiting; input max length 2000 with the send button disabled while a request is pending or the text is empty. Keep the conversation in React state. Send the last 6 turns as history.
5. Rendering replies safely: render as text only. Never use dangerouslySetInnerHTML. Split the reply on newlines; consecutive lines starting with "- " become a <ul><li> list; other lines become paragraphs. Show "sources" as a small "Read more" list of links, but ONLY for URLs whose origin matches siteConfig.url (src/config/site.ts) or a relative path; ignore any other URL. Links open in the same tab.
6. Privacy line under the header or above the input: "AI-generated answers. Chats are processed by an AI service; please do not share sensitive information." with a link to /privacy-policy.
7. Turnstile for the chat session: on first open, render an INVISIBLE Cloudflare Turnstile widget (appearance "interaction-only", size "flexible") using loadTurnstile and SITE_KEY from src/lib/captcha.ts; take the token from the widget callback, POST it to /chatbot-api/session, then remove the widget. If SITE_KEY is empty (local development), skip Turnstile and send {"captchaToken": ""}. If the widget fails to load or verification fails, show "We could not verify your browser. Please refresh and try again." A Turnstile token works only once: never reuse it.
8. Accessibility: the panel is role="dialog" with aria-label; focus moves to the input when it opens and returns to the chat button when it closes; Esc closes it; the message list is a live region (role="log", aria-live="polite") so screen readers announce new replies; every control has a visible :focus-visible outline; contrast AA in light and dark themes; no keyboard traps; honour prefers-reduced-motion (no slide/fade animation when set). On mobile the panel is a full-width bottom sheet that does not exceed the viewport height (use dvh), with the input always visible above the on-screen keyboard.
9. Feature flag: render <ChatWidget /> from src/app/layout.tsx (next to <TalkToExpert />) ONLY when process.env.NEXT_PUBLIC_CHATBOT_ENABLED === "true" (read at build time). Add NEXT_PUBLIC_CHATBOT_ENABLED=true to env/staging.env and NEXT_PUBLIC_CHATBOT_ENABLED=false to env/production.env, each with a one-line comment. Also add a commented example to .env.example if the repo has one.
10. Local development proxy: in next.config.ts add a rewrites() entry that ONLY applies when process.env.NODE_ENV === "development": source "/chatbot-api/:path*" -> destination "http://localhost:8080/api/:path*". In production Nginx handles this path, so nothing must change there. Keep the existing redirects() and the rest of the config intact.
11. Do not touch any other component, the header/footer, or SEO files. The widget must not appear in the sitemap, must not add headings that disturb the page's single <h1> order (use a <div>/<p> inside the panel, not <h1>/<h2>), and must not cause layout shift.

WHEN DONE, run and fix until clean: npx tsc --noEmit, npx eslint src, npm run build. Then test in the browser (npm run dev, chatbot backend running on port 8080 with TURNSTILE_ENFORCE=false): open/close with mouse and keyboard; ask "I manage a fleet of 20 vehicles" (expect Easylogy), "list your products" (a bulleted list), "what is the capital of France" (a polite refusal); try it at 1440px, 1920px and 390px width in light and dark mode; confirm no console errors and no layout shift; run Lighthouse (Performance and Accessibility must stay 90+ on the home page with the widget enabled). Report exactly which checks you ran and the results. Do not commit or push.
```

---

# PROMPT B: send demo requests to the LMS

Run after prompt A works.

```
You are working in the EICE website repo. The floating chat assistant (src/components/ChatWidget, src/lib/chat.ts) already exists. Task: when the chatbot records a NEW demo request, also send it to the LMS (LeadFlow) exactly like the website's enquiry forms do. Do NOT commit or push.

READ FIRST: AGENTS.md, doc/DEVELOPMENT_RULES.md, src/lib/forms.ts (how enquiries are posted to the LMS, including the x-form-session header), src/lib/captcha.ts, and the LMS contract in ../lms_backend/WEBSITE_FORMS_API.md if that folder exists next to this repo (otherwise use the summary below).

CONTRACT SUMMARY:
- The chat response is {"reply", "booking": {"wantsDemo", "saved", "bookingId", "lead"?: {"name","email","company","message"}}, "sources"}. "booking.lead" is present ONLY on the one turn where a new request was recorded.
- LMS endpoint: POST ${NEXT_PUBLIC_LMS_API_URL}/public/forms/enquiry, JSON. Required: formName, name, email. Use formName "enquiry". Also send company, message, captchaToken (a fresh Cloudflare Turnstile token), formStartedAt (epoch ms as a string; use the time the chat panel was opened) and keep the honeypot field contactPreferenceNote empty or omit it. Unknown fields are rejected with 400, so send ONLY: formName, name, email, company, message, captchaToken, formStartedAt.
- Limits: name max 80 characters, company max 120, message max 5000 (trim/truncate before sending). Do not send an empty email or name.
- The call MUST come from the visitor's browser (the API limits per visitor IP). Send the same x-form-session header that src/lib/forms.ts uses (export or reuse its formSession helper; do not duplicate the logic).
- A Turnstile token works once. Do NOT reuse the chat session's token. Get a fresh one: add a helper to src/lib/captcha.ts, e.g. getTurnstileToken(): Promise<string>, that loads Turnstile with the existing loadTurnstile, renders an invisible widget (appearance "interaction-only") in a temporary off-screen element, resolves with the token from the callback (timeout 10 s, reject on error), then removes the widget and element. If SITE_KEY is empty (local development) resolve with "".

BUILD:
1. In the chat flow, after a reply arrives with booking.lead, show the reply immediately, then in the background (do not block the UI) call a new function submitChatLead(lead, bookingId) in src/lib/chat.ts (or a new src/lib/chatLead.ts) that gets a fresh Turnstile token and POSTs to the LMS as above.
2. Send each bookingId at most once: remember sent ids in sessionStorage so a re-render, retry or page change never resubmits.
3. Failure handling: this must never disturb the visitor. The request is already saved and emailed by the chatbot backend, so on any LMS error (400, 403, 429, 500, 503, network, captcha failure) do nothing visible: just console.warn a short message without personal data. Do NOT show errors, and do not retry more than once.
4. Do not log names, emails or messages to the console.
5. Do not change the existing enquiry forms' behaviour; if you export something from src/lib/forms.ts, keep its current behaviour identical.

WHEN DONE run and fix until clean: npx tsc --noEmit, npx eslint src, npm run build. Test: with the chatbot backend running, start a chat, ask for a demo, give a name, a work email and a company; confirm in the browser's Network tab exactly one POST to /public/forms/enquiry with status 201 (use the LMS test setup from WEBSITE_FORMS_API.md, local API http://localhost:4000 and Turnstile test site key 1x00000000000000000000AA, or the staging LMS), that sending the same request again within the session does not resubmit, and that an LMS failure (stop the LMS or block the request) shows nothing to the visitor. Report exactly what you ran and saw. Do not commit or push.
```

---

# PROMPT C: Nginx reference copies, flags and docs

```
You are working in the EICE website repo. Task: record the chatbot integration in the repo's deploy files and docs. Do NOT commit or push. Do not change application code.

1. deploy/nginx/newstaging.eicetechnology.com and deploy/nginx/www.eicetechnology.com: add the chatbot proxy so /chatbot-api/ reaches the chatbot container. Add, at the top of each file outside the server block: limit_req_zone $binary_remote_addr zone=chatbot:10m rate=30r/m; (use zone name chatbot_staging in the staging file and chatbot_production in the production file so they never clash if both files are loaded together). Inside each server block, ABOVE "location / {", add:
   location = /chatbot-api/chat { limit_req zone=<zone> burst=10 nodelay; client_max_body_size 32k; proxy_pass http://127.0.0.1:<PORT>/api/chat; proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-Proto $scheme; proxy_set_header Connection ""; proxy_read_timeout 60s; }
   location = /chatbot-api/session { limit_req zone=<zone> burst=5 nodelay; client_max_body_size 32k; proxy_pass http://127.0.0.1:<PORT>/api/session; (same proxy headers) proxy_read_timeout 15s; }
   location /chatbot-api/ { return 404; }
   with <PORT> 3030 for staging and 3031 for production. Keep each file's existing comments and style, and add a short comment explaining the block. Do not change any other existing line.
2. doc/DEPLOYMENT.md: add a short section "AI chat assistant" describing: the widget is behind NEXT_PUBLIC_CHATBOT_ENABLED (true on staging, false on production until go-live); the backend is a separate project deployed to /opt/chatbot-<env> on ports 3030 (staging) and 3031 (production); Nginx forwards /chatbot-api/chat and /chatbot-api/session; to switch the chat off, set the flag to false in env/<environment>.env and redeploy; the Nginx change must be applied on the VPS (copy the blocks, run sudo nginx -t, then sudo systemctl reload nginx).
3. doc/PROGRESS.md: add a dated entry for the AI chat assistant integration, following that file's existing format.

Then verify the Nginx files read correctly (balanced braces, no duplicate location) and show me the final diff of each file. Do not commit or push.
```

---

## After all three prompts

1. Commit and push the website to the `staging` branch yourself. The site deploys.
2. Apply the Nginx change on the VPS (document 1, Step 4) if you have not already.
3. Open https://staging.eicetechnology.com and test the chat button end to end:
   - the questions: fleet, laptop crash, machines in my network, list your products, a price, a client name, an off-topic question;
   - a full demo request: it should show a reference number, an email should reach `info@eicetechnology.com`,
     and a lead should appear in the LMS;
   - phone width, dark mode, keyboard only;
   - open the Network tab: `/chatbot-api/session` and `/chatbot-api/chat` should return 200, and no response or request should contain an API key.
4. Tell me what you see and I will fix anything on the chatbot side.
