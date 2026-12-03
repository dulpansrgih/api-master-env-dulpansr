# Project AA: Environment Vault Gateway

This Next.js App Router project exposes API routes only; there are no public
pages. The root path returns a small JSON service status. `GET /v1/[idSlug]`
without a key returns safe deployment-status metadata, while a request with a
valid `x-env-vault-key` returns the environment and confirmation status.

The public status values are:

- `pending_confirmation`: the project exists and is enabled, but no consumer
  has yet made a valid authenticated request.
- `active`: an authenticated consumer request has confirmed the deployment.
- `disabled`: the project was disabled by the administrator.

Status responses contain no environment values or keys. Project existence and
deployment state are visible to anyone who knows the slug. The first valid
consumer request marks the project confirmed; rotating its key clears that
confirmation until the redeployed consumer calls again.

## Configuration

`.env.example` is a committed template with placeholders. Copy it to
`.env.local` for local development, replace the placeholder values there, and
keep `.env.local` out of Git. For deployment, configure the same variables in
the Project AA Vercel environment settings:

- `MASTER_VAULT_API_URL`: Project A endpoint base, ending in
  `/api/internal/env-vault`. For local development use
  `http://localhost:3000/api/internal/env-vault`; in production use a stable
  Dulpansr origin such as `https://dulpansr.co/api/internal/env-vault`. This
  is the gateway's private upstream and is independent of the public
  `NEXT_PUBLIC_APP_URL` returned to consumers.
- `GATEWAY_INTERNAL_SECRET`: the same high-entropy secret configured in
  Project A.
- `VAULT_CACHE_TTL_MS`: optional integer from 15000 through 30000 (default
  20000).

Project B-Z should set `ENV_VAULT_URL` to the complete endpoint and
`ENV_VAULT_KEY` to that project's random key. Locally, run the gateway on port
3001 and use `http://localhost:3001/v1/123-my-project`; in production use
`https://api.dulpansr.co/v1/123-my-project`. Keep this API hostname stable so
consumer projects do not need env changes when the public website domain or
hosting platform changes. The gateway forwards the key to Project A for
verification; it does not persist or log it. Project A returns the environment
and canonical app origin only after checking the project status and stored key
hash.

Both caches are process-local. Disabling a project can therefore take up to
the gateway TTL plus the consumer's 60-second cache TTL to take effect on a
warm instance. A consumer request that receives 401 or 403 immediately clears
its local cache.

Deploy this project as its own Vercel application. Keep `.env.local` and all
production secrets out of source control.
