# 1. Staging server setup (chatbot backend)

You do these steps once. After that, every push to the `staging` branch deploys by itself.
Nothing here needs the website repo. Do it before the website prompts (document 2).

Staging site: `https://staging.eicetechnology.com`
Chatbot on the VPS: folder `/opt/chatbot-staging`, port `3030` (only reachable from the VPS itself).

---

## Step 1. Put the chatbot code on GitHub

1. Create a GitHub repository for this folder. The workflow assumes `anupameice/eice-chatbot`.
   If the owner or name is different, change `IMAGE_NAME` in `.github/workflows/deploy.yml` and
   `image:` in `deploy/docker-compose.yml` (both say `anupameice/eice-chatbot`).
2. Make sure `.env` is NOT committed (it is in `.gitignore`). The `knowledge/` folder is not needed
   and can be left out.
3. Create the branches `staging` and `main`. Commit and push to `staging` only when Step 5 says so.

## Step 2. GitHub secrets

In the chatbot repo: **Settings > Secrets and variables > Actions**. Add the same values the website
repo uses for the same VPS:

| Secret | Value |
| --- | --- |
| `SSH_HOST` | the VPS address |
| `SSH_USER` | the deploy user |
| `SSH_PRIVATE_KEY` | the deploy key (whole private key) |
| `SSH_KNOWN_HOSTS` | output of `ssh-keyscan <host>` |
| `SSH_PORT` | only if not 22 |

Also create an **Environment** named `staging` (Settings > Environments).
Do NOT put the Anthropic key, Turnstile secret or SMTP password in GitHub. They go on the VPS (Step 3).

## Step 3. Create the folder and secrets on the VPS

Log in to the VPS and run:

```bash
sudo mkdir -p /opt/chatbot-staging
sudo chown "$USER":"$USER" /opt/chatbot-staging
cd /opt/chatbot-staging

# Database password: a long random value, used only inside Docker.
echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env
chmod 600 .env

# Session signing secret (used to sign chat sessions). Copy the printed value into app.env below.
openssl rand -hex 32
```

Create `/opt/chatbot-staging/app.env` (then `chmod 600 app.env`). Use UPPERCASE names on Linux:

```ini
PORT=8080
SITE_URL=https://staging.eicetechnology.com
ALLOWED_ORIGIN=https://staging.eicetechnology.com

# Anthropic key for STAGING (create a separate key for each environment in the Anthropic console)
LLM_API_KEY=<staging Anthropic key>

# Cloudflare Turnstile (same widget as the site and the LMS)
TURNSTILE_ENFORCE=true
TURNSTILE_SECRET_KEY=<the Turnstile secret key>
SESSION_SECRET=<the random value printed above>

# Limits (defaults shown; lower them on staging if you like)
CHAT_PER_MINUTE_LIMIT=20
CHAT_PER_IP_DAILY_LIMIT=150
CHAT_GLOBAL_DAILY_LIMIT=1000

# Demo-request emails to sales
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<smtp user>
SMTP_PASS=<smtp app password>
SMTP_FROM=<from address, the same Gmail account>
SALES_NOTIFY_EMAIL=info@eicetechnology.com
```

Rules:
- Do NOT add `DATABASE_URL`. Docker Compose sets it.
- The deploy rewrites `.env` each time but keeps the `DB_PASSWORD` line. Do not delete it.
- Never commit `app.env` or `.env`.

## Step 4. Nginx

The chatbot is reached through the website's own domain at `/chatbot-api/`, so there is no CORS setup.

1. Open the Nginx file that serves `staging.eicetechnology.com`
   (in the website repo it is `deploy/nginx/newstaging.eicetechnology.com`; on the VPS check
   `/etc/nginx/sites-available/` for the file whose `server_name` matches).
2. Copy the two parts from `deploy/nginx/chatbot-location.conf` in this repo:
   - Part 1 (`limit_req_zone ...`) goes at the very top of the file, outside any `server { }`.
   - Part 2 (the three `location` blocks) goes inside the HTTPS `server { }` block, above `location / { }`.
3. Check and reload:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

(The website repo gets the same block in its own copy through prompt C in document 2.
Doing it on the VPS now lets you test the chatbot before the website changes.)

## Step 5. First deploy

1. You commit and push the chatbot repo to the `staging` branch.
2. Watch **Actions** in GitHub. The run builds the image, copies the compose file to the VPS,
   starts the containers and runs the first crawl of the staging site (about 3 minutes).
3. If the run fails on "app.env is missing" or a missing `DB_PASSWORD`, go back to Step 3.

## Step 6. Check it works

On the VPS:

```bash
cd /opt/chatbot-staging
docker compose ps                                  # chatbot and db should be "running"/"healthy"
curl -s http://127.0.0.1:3030/api/health           # expect: "status":"ok", pages: more than 200, "llmConfigured":true
```

From any computer:

```bash
# Protected: must answer 401 SESSION_REQUIRED (proves Nginx reaches the chatbot and the bot check is on)
curl -i -X POST https://staging.eicetechnology.com/chatbot-api/chat \
  -H 'content-type: application/json' -d '{"message":"hello"}'

# Not public: must answer 404
curl -i https://staging.eicetechnology.com/chatbot-api/health
```

If `pages` is 0, the crawl did not finish. Run it by hand:

```bash
cd /opt/chatbot-staging && docker compose --profile tools run --rm crawl
```

## Step 7. Keep the knowledge fresh

The deploy already crawls after every chatbot release. For website changes, add a nightly crawl:

```bash
crontab -e
# add this line (runs at 02:00 every night):
0 2 * * * cd /opt/chatbot-staging && docker compose --profile tools run --rm crawl >> /var/log/chatbot-crawl.log 2>&1
```

Later, add the same crawl command as the last step of the website's deploy workflow so a site release
is picked up straight away.

## Day-to-day

```bash
cd /opt/chatbot-staging
docker compose logs --tail=100 chatbot        # recent logs
docker compose restart chatbot                # restart
docker compose --profile tools run --rm crawl # refresh the knowledge now
```

Check unsent sales emails (SMTP trouble shows as an empty `notified_at`):

```bash
docker compose exec db psql -U chatbot -d chatbot \
  -c "select id, visitor_name, visitor_email, created_at from demo_bookings where notified_at is null order by id desc;"
```

## Safety checklist

- Separate Anthropic key per environment, and a monthly spend limit set in the Anthropic console.
- `app.env` and `.env` are `chmod 600` and never in git.
- Rotate the Anthropic key, the Turnstile secret and the SMTP password if any of them is ever pasted into a chat, ticket or screenshot.
- To switch the chatbot off for visitors, turn the website flag off (document 2) and redeploy the website.
  The chatbot can keep running; nothing calls it.

## Production later

Same steps with: folder `/opt/chatbot-production`, port `3031`, `SITE_URL=https://www.eicetechnology.com`,
its own Anthropic key and database password, and the repo variable `PRODUCTION_ENABLED=true`
(Settings > Secrets and variables > Actions > Variables) so the `main` branch deploys.
