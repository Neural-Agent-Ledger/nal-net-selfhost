# The NAL NET hub protocol, as this hub speaks it

@canon(nal-net-hub-protocol)

This is the contract between a hub and a NAL NET worker (`worker_agent` in
wan2gp), and between a hub and whoever submits work. The NAL NET hub and this
self-hosted hub both speak it. A worker built for one reaches the other by
changing only its base URL. The tests in `test/` replay these requests.

Every route takes `Authorization: Bearer <pool key>`, except `/health` and
`/files/...`. The prefix `/v1/net` is accepted and stripped, so
`https://hub.example.org/v1/net/api/jobs` and `https://hub.example.org/api/jobs`
are the same route.

## The worker's half

`worker_id` is always a **query parameter**, never a body field.

| route | body / query | answer the worker acts on |
|---|---|---|
| `POST /api/workers/register` | `{worker_name, gpu_model?, vram_mb?, available_models: [slug], text_models: [slug]}` | 200. A worker registered under another account gets 403. Registering again resets `ready` to true. |
| `POST /api/workspaces/mine` | — | 200 `{id, name, private:false}`. A hub has no private groups. |
| `GET /api/workers/poll` | `?worker_id&capabilities=a,b&timeout=10` | 200 `{job_id, job_type, model, params, workspace}`, or **204** when nothing came within `timeout` seconds (held for at most 25 s). **404 `Unknown worker`** means the worker should re-register. **403 whose first 500 bytes contain `available_models`** means a capability was not declared; re-register with the full list. |
| `POST /api/workers/{id}/readiness` | `{ready: bool, reason?, evidence?}` | A worker that is not ready is not handed jobs. |
| `POST /api/workers/{id}/telemetry` | anything | `{accepted:false}`. This hub keeps no telemetry. |
| `POST /api/workers/{id}/diagnostics` | `{reports:[...]}` | `{stored: n}`. `n` is exactly the number KEPT; the worker deletes that many reports from its spool. |
| `GET /api/workers/mine` | — | The caller's machines, each with `online`, `heartbeating`, `not_ready_reason`, `payable:false`. |
| `POST /api/jobs/{id}/progress` | `?worker_id`; `{progress: 0..1, partial_text?}` | `{accepted}`. Progress outside 0..1 is a 422. |
| `GET /api/jobs/{id}/upload-url` | `?worker_id&filename` | `{upload_url, result_url, expires_in}`. PUT the file to `upload_url` (chunked is fine). The URL is valid only while this worker holds the claim. |
| `POST /api/jobs/{id}/complete` | `?worker_id`; `{result_text?, result_url?, metadata?}` | `{status:"completed", earned:0, payable:false, payout_blocked_reason}`. A job that is already terminal answers `{already_finalized:true}`. |
| `POST /api/jobs/{id}/fail` | `?worker_id`; `{error, error_code?}` | Recorded as `worker:<error_code>`. A worker can only blame itself. |
| `POST /api/jobs/{id}/release` | `?worker_id`; `{reason?}` | "I cannot run this one." The job goes back to the queue. After 5 declines it fails with `hub:no_worker_accepts`. |

Leases:
- A claimed job with no progress for 180 s goes back to the queue.
- The third expiry fails the job with `worker:lease_expired`.
- A queued job that nobody takes within 30 minutes fails with `hub:no_capacity`.

## The caller's half

| route | what |
|---|---|
| `POST /api/jobs` | `{model, model_class, params}`. Answers the job view: `{id, status, progress, result_text, result_url, error, error_code, ...}`. `estimated_cost` is always 0. |
| `GET /api/jobs/{id}?wait=N` | Holds the answer up to N ≤ 25 s until the job is terminal. |
| `POST /api/jobs/{id}/cancel` · `GET /api/jobs/{id}/result` | `result` redirects (302) to the file, or returns the text. |
| `POST /v1/chat/completions` | OpenAI-compatible, `stream=false` only. Returns 503 `no_worker` at once when nobody serves the model. |
| `GET /v1/models` · `GET /api/models` | What the online workers serve. |
| `GET /api/account` | Your limits and what you have used. |

`model_class` is one of `video_gen image_gen llm enhance image_segment music vlm inpaint scrape embed decide`.
Someone else's job answers 404, the same as a job that does not exist.

## Refusals

Every refusal names itself:

- **429.** `{error: {code}}`, where `code` is one of:
  - `jobs_per_minute`
  - `jobs_per_day`
  - `max_active_jobs`
  - `requests_per_minute`
  - `network_jobs_per_minute`
  - `network_jobs_per_day`

  It also carries a `Retry-After` header.
- **401.** No key, or an unknown key.
- **403.** The account is paused.

A refused request uses up none of the quota it was refused for.
