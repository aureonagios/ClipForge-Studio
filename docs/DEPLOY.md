# Deploying ClipForge Studio

## Option 1 — the whole stack with Docker (recommended)

```bash
cp .env.example .env
$EDITOR .env          # set the secrets at least
docker compose up -d
```

| Service | URL |
|---|---|
| ClipForge (API + dashboard) | <http://localhost:4318> |
| n8n | <http://localhost:5678> |
| Postiz | <http://localhost:4007> |

Only ClipForge is required. If you already run n8n or Postiz elsewhere, drop
their services from the compose file and point `N8N_URL` / `POSTIZ_URL` at
them.

### Secrets worth changing

| Variable | Why |
|---|---|
| `POSTIZ_JWT_SECRET` | Postiz signs its sessions with this |
| `N8N_POSTGRES_PASSWORD`, `POSTGRES_PASSWORD` | database credentials |
| `POSTIZ_AGENT_API_KEY` | ClipForge's key for the Postiz agent endpoint — set the same value in both stacks |
| `N8N_API_KEY` | n8n's REST API key, created in n8n under *Settings → n8n API* |

## Option 2 — bare metal / a small box

```bash
git clone https://github.com/mb2638512-a11y/ClipForge-Studio.git
cd ClipForge-Studio
./scripts/bootstrap.sh
npm run build
npm start
```

Run it under a process manager:

```ini
# /etc/systemd/system/clipforge.service
[Unit]
Description=ClipForge Studio
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/ClipForge-Studio
Environment=NODE_ENV=production
EnvironmentFile=/opt/ClipForge-Studio/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning apps/api/src/index.ts
Restart=always
User=clipforge

[Install]
WantedBy=multi-user.target
```

### Behind a reverse proxy

```nginx
server {
    listen 443 ssl;
    server_name studio.example.com;

    location / {
        proxy_pass http://127.0.0.1:4318;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;

        # rendered clips can be large
        client_max_body_size 2g;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Then set `CLIPFORGE_PUBLIC_URL=https://studio.example.com` — that value is
what gets handed to Postiz and n8n as the media URL, so it has to be the
address the outside world can reach.

## Storage

| Path | Holds | Back it up? |
|---|---|---|
| `data/clipforge.db` | sources, jobs, clips, the publish queue | yes |
| `data/media/` | rendered clips and thumbnails | yes, or re-render |
| `data/uploads/` | the original source files | optional |

The database is SQLite in WAL mode. Copy `data/clipforge.db` with
`sqlite3 data/clipforge.db ".backup out.db"` rather than `cp`, so you do not
catch it mid-write.

## Hardware

| | Minimum | Comfortable |
|---|---|---|
| CPU | 2 vCPU | 4+ vCPU |
| RAM | 2 GB | 8 GB |
| Disk | 10 GB | 50 GB+ (video is big) |
| GPU | not needed | NVENC makes the render ~5× faster |

`CLIPFORGE_CONCURRENCY` should stay at or below the core count. Two render
jobs on two vCPUs already saturate the box.

## Media and timeouts

Reverse proxies commonly cut long uploads and long renders. If a source
upload fails on a big file, raise `client_max_body_size` (nginx) or
`proxy_read_timeout` above.

## Upgrading

```bash
git pull
npm ci
npm run build
systemctl restart clipforge
```

The SQLite schema is applied on boot, so a fresh install never needs a
migration. If you upgrade across a schema change, take a backup first.
