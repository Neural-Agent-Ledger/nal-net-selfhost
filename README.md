# nal-net-selfhost: run your own NAL NET hub

@entry

@decision(2026-10-01: the open hub is its own repository under PolyForm Noncommercial 1.0.0, ported from nal-net-free; billing, routing and payouts stay in the closed nal-net; the unmodified worker joins it through its free-pool slot)

A hub for [NAL NET](https://nal.digital) workers that you run yourself:
- one process and one SQLite file;
- no account service, no billing, nothing phoning home.

Point your own GPU machines at it, hand out pool keys to the people you trust, and use it as:
- a job queue for video, image, music and other generation;
- an OpenAI-compatible chat endpoint for the text models your machines serve.

It speaks the worker side of the NAL NET protocol byte for byte
([PROTOCOL.md](PROTOCOL.md)), so the **unmodified NAL NET worker** joins it
with two environment variables. A worker can serve your hub and the NAL NET
network at the same time, or your hub alone.

```
 your apps ──HTTP──▶  nal-net-selfhost  ◀──poll── NAL NET worker (your GPU)
 (pool key)          queue · accounts · files     ◀──poll── NAL NET worker (a friend's GPU)
```

**Licence: non-commercial.** This hub is free to run, study and change for any
non-commercial purpose, under the [PolyForm Noncommercial License 1.0.0](LICENSE).
Selling access to it, or to work done through it, needs a separate licence.
See [Licence](#licence) below.

**Пошаговая инструкция на русском: [docs/GUIDE.ru.md](docs/GUIDE.ru.md).**
The worker lives in [Neural-Agent-Ledger/nal-net-worker](https://github.com/Neural-Agent-Ledger/nal-net-worker).

## Quick start

With the published image:

```bash
docker run -d --name nal-hub --restart unless-stopped \
  -p 8787:8787 -v nal-hub-data:/data \
  ghcr.io/neural-agent-ledger/nal-net-selfhost:latest
docker exec nal-hub node src/cli.ts add "my gpu"
# -> the pool key (shown once) and the exact command that joins a worker with it
```

With Docker Compose, from this repository:

```bash
docker compose up -d
docker compose exec hub node src/cli.ts add "my gpu"
# -> {"account_id": "pool:…", "api_key": "nfp_…"}   the key is shown once
curl http://localhost:8787/health
```

Without Docker (Node 24 or newer; no `npm install` needed to run):

```bash
DATA_DIR=./data node src/server.ts
DATA_DIR=./data node src/cli.ts add "my gpu"
```

## Connect a worker

On the GPU machine (NVIDIA, Windows or Linux):

```bash
git clone https://github.com/Neural-Agent-Ledger/nal-net-worker
cd nal-net-worker
python launcher.py install                    # the WanGP engine, PyTorch and CUDA; once
export NAL_NET_FREE_POOL_URL=http://your-hub:8787
export NAL_NET_FREE_POOL_KEY=nfp_...          # from `cli.ts add`
python launcher.py start-earn                 # engine + agent; no NAL account needed
```

`cli.ts add` prints these two variables already filled in, for a POSIX shell
and for PowerShell. With a NAL account logged in as well, the worker serves the
NAL NET network first and your hub when it is idle.

The worker registers the models it can run, waits for work and uploads results to the hub. The worker's UI calls this source "the free pool": this hub is in that slot.

## Use it

Every request carries `Authorization: Bearer nfp_...`.

```bash
# a generation job
curl -X POST http://your-hub:8787/api/jobs -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{"model":"flux-schnell","model_class":"image_gen","params":{"prompt":"a fox"}}'
curl "http://your-hub:8787/api/jobs/<id>?wait=25" -H "Authorization: Bearer $KEY"

# chat, with any OpenAI client
curl http://your-hub:8787/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{"model":"qwen3","messages":[{"role":"user","content":"hi"}]}'
```

`GET /v1/models` and `GET /api/models` show what the online workers serve.

## Accounts

A pool key is an account. Its limits are counted where a job is admitted. A
refusal is a 429 that names the limit and carries `Retry-After`, and it costs
nothing.

```bash
node src/cli.ts add "Artem's box" --priority 1 --jobs-per-day -1
node src/cli.ts list
node src/cli.ts set <account_id> --max-active 8        # "default" restores the hub default
node src/cli.ts set <account_id> --disabled true       # pause
node src/cli.ts rotate-key <account_id>
node src/cli.ts admin-token                            # for the HTTP admin API below
```

- **Priority** (0–9) decides whose queued job a worker takes first. Give your own key 1, and your machines serve you before your guests.
- **Negative** means unlimited; **0** means none at all.
- The same operations are available over HTTP at `/admin/accounts` (GET, POST, `PATCH /admin/accounts/<id>`, `POST /admin/accounts/<id>/rotate-key`), with the admin token.
  - If `ADMIN_TOKEN` is not set, one is generated on first start into `DATA_DIR/admin-token`.

Only a key's SHA-256 is stored.

## Configuration

Environment variables:

| variable | default | |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | |
| `DATA_DIR` | `./data` (`/data` in Docker) | Holds the database, result files and the generated admin token. Back this up. |
| `PUBLIC_URL` | from the request's Host | The origin workers and callers use, e.g. `https://hub.example.org`. Set it behind a reverse proxy, because upload links are built from it. |
| `ADMIN_TOKEN` | generated | The HTTP admin API's token. |
| `POOL_NAME` | `selfhost` | What the hub calls itself in its answers. |
| `JOBS_PER_MINUTE` · `JOBS_PER_DAY` · `MAX_ACTIVE_JOBS` · `REQUESTS_PER_MINUTE` | `20` · `1000` · `4` · `600` | Per-account defaults. |
| `NETWORK_JOBS_PER_MINUTE` · `NETWORK_JOBS_PER_DAY` | `-1` (off) | Jobs per client network (IPv4 address or IPv6 /64), across accounts. |
| `CLIENT_IP_HEADER` | empty: the socket address | `x-forwarded-for`, `cf-connecting-ip`, … Set it **only** behind a proxy that overwrites the header; otherwise a client picks its own address. |
| `MAX_UPLOAD_MB` | `4096` | The largest result file accepted. |
| `KEEP_FINISHED_DAYS` | `7` | Finished jobs and their files are deleted after this. |

Malformed values stop the hub at start; it never runs on a guess.

## What it deliberately is not

- **Not the NAL NET network.** One process serialises every claim. That is what makes a claim atomic without a lock, and it is also the ceiling: hundreds of workers, not the whole network. Run one per group of people who trust each other.
- **No billing and no payouts.** `estimated_cost` is always 0, and workers are told `payable: false`.
- **No output verification and no reputation.** A pool key can register a worker, and that worker's results are taken as they come. Hand keys only to machines you trust.
- **No streaming chat, and no private groups** inside one hub.

## Development

```bash
npm install          # TypeScript and Node types, for the checker only
npm test             # node:test against a real server, real SQLite, real files
npm run typecheck
```

Node runs the `.ts` sources directly (type stripping), so there is no build
step. Only syntax that Node can erase is allowed.

## Licence

The hub is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).

```
Required Notice: Copyright (c) 2026 NAL (https://nal.digital)
```

Personal use, research, education, hobby projects and use by non-profits are
all covered, including running it for your friends or a club. **Commercial
use** is not covered. That includes charging for access, reselling GPU time
through it, or running it as part of a paid product. It needs a separate
licence from NAL; ask through [nal.digital](https://nal.digital).

The worker's generation engine is not part of this repository and comes with
its own licence. Some engines (WanGP among them) restrict commercial and
hosted use separately, so check theirs before you offer anything to anyone.
