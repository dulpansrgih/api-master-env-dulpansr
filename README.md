# Project AA: Environment Vault Gateway

This Next.js App Router project exposes only `GET /v1/[idSlug]`. The root path
returns JSON 404; there are no public pages.

## Configuration

`.env.example` is a committed template with placeholders. Copy it to
`.env.local` for local development, replace the placeholder values there, and
keep `.env.local` out of Git. For deployment, configure the same variables in
the Project AA Vercel environment settings:

- `MASTER_VAULT_API_URL`: Project A endpoint base, ending in
  `/api/internal/env-vault`.
- `GATEWAY_INTERNAL_SECRET`: the same high-entropy secret configured in
  Project A.
- `VAULT_CACHE_TTL_MS`: optional integer from 15000 through 30000 (default
  20000).

Project B-Z should set `ENV_VAULT_URL` to the complete endpoint, for example
`https://api.dulpansr.co/v1/123-my-project`, and `ENV_VAULT_KEY` to that
project's random key. The gateway forwards the key to Project A for
verification; it does not persist or log it. Project A returns the environment
only after checking the project status and stored key hash.

Both caches are process-local. Disabling a project can therefore take up to
the gateway TTL plus the consumer's 60-second cache TTL to take effect on a
warm instance. A consumer request that receives 401 or 403 immediately clears
its local cache.

Deploy this project as its own Vercel application. Keep `.env.local` and all
production secrets out of source control.
