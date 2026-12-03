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

