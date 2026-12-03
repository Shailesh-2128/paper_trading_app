# Docker Server Deployment Guide

This project includes a production multi-stage `Dockerfile`, Docker Compose stack with PostgreSQL 16, persistent scrip-master cache volume, `/health` probe, and an optional Nginx WebSocket reverse proxy.

## Structure

- `docker-compose.yml` — Orchestrates `postgres` (`postgres:16-alpine`), `app` (`./backend/Dockerfile`), and optional `nginx` (`--profile proxy`)
- `backend/Dockerfile` — Multi-stage Node 20 Debian Slim build (compiles `better-sqlite3`, runs as non-root `node` user in `Asia/Kolkata` timezone)
- `backend/.dockerignore` & `.dockerignore` — Keeps `node_modules`, local `.env` secrets, logs, and test artifacts out of container layers
- `deploy/nginx.conf` — Reverse proxy supporting HTTP + WebSocket upgrades (`ws://` / `wss://`)
- `.env.example` — Template for server environment variables

## 1. Quick Start on Server (Bundled PostgreSQL)

From `trading-app/`:

```bash
cp .env.example .env
# Edit .env with strong JWT_SECRET, POSTGRES_PASSWORD, and your ANGEL_* credentials
docker compose up -d --build
```

Check container status and logs:

```bash
docker compose ps
docker compose logs -f app
curl http://localhost:4000/health
```

## 2. Enabling the Built-In Nginx Reverse Proxy (Port 80)

```bash
docker compose --profile proxy up -d --build
```

For HTTPS (`wss://` and `https://`), place a TLS proxy (Caddy, Certbot + Nginx, or Cloudflare Tunnel) in front of port `80` or `4000`. Note that `server.js` enables `trust proxy` and `deploy/nginx.conf` forwards `Upgrade` / `Connection` headers for live market WebSockets.

## 3. Using an External Managed Database (e.g. Neon / RDS)

Set `DATABASE_URL` in `.env` (including `?sslmode=require`) and start only the app container:

```bash
docker compose up -d --build --no-deps app
```

## 4. Updating & Backups

- **Rebuild & redeploy**: `git pull && docker compose up -d --build`
- **Database backup**:
  ```bash
  docker compose exec postgres pg_dump -U trading_user trading_db > backup.sql
  ```
- **Persistent volumes**:
  - `postgres_data`: PostgreSQL database state
  - `scrip_data`: Cached daily Angel One scrip-master files (`/app/data`)

## 5. Deploying on a Hostinger VPS That Already Runs Another Project

Because `postgres` in `docker-compose.yml` has no host port mapping and `nginx` only starts with `--profile proxy`, you can run this app cleanly alongside an existing project in an isolated directory (for example `/opt/trading-app`):

1. **Check used ports on the VPS** so you pick a free port:
   ```bash
   ss -tulpn | grep -E '80|443|4000|4100'
   docker ps
   ```
2. **Keep the app on localhost + a free port** in `/opt/trading-app/.env`:
   ```env
   APP_BIND_IP=127.0.0.1
   APP_PORT=4100
   PORT=4000
   ```
   Start only `postgres` + `app` (do **not** enable `--profile proxy` because your existing project already uses ports `80`/`443`):
   ```bash
   docker compose up -d --build
   curl http://127.0.0.1:4100/health
   ```
3. **Route a subdomain (recommended) in your existing host Nginx** (avoid subpaths like `/trading` because UI routes and APIs use root paths like `/api/...`, `/calendar`, `/login`):
   Create `/etc/nginx/sites-available/trade.yourdomain.com`:
   ```nginx
   server {
       listen 80;
       server_name trade.yourdomain.com;

       location / {
           proxy_pass http://127.0.0.1:4100;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_read_timeout 3600s;
       }
   }
   ```
   Enable it, test, reload, and issue free HTTPS + WSS SSL via Certbot:
   ```bash
   sudo ln -s /etc/nginx/sites-available/trade.yourdomain.com /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d trade.yourdomain.com
   ```
   *(If your existing project uses Caddy, Coolify, or Nginx Proxy Manager instead of host Nginx, simply point the new subdomain proxy target to `http://127.0.0.1:4100` — or `http://host.docker.internal:4100` — with WebSocket support enabled.)*


