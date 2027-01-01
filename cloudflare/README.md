# Hot Top 20 → Cloudflare Containers

Staging-first move off Render (plan: `../../cloudflare-move-plan.md`).
Dale approved ~$12–13/mo always-on on Jan 1, 2027. Nothing here is
deployed yet; Render remains the only live writer until cutover.

## Files
- `cloudflare/worker.js` — singleton Durable Object + container
  (`basic`, port 8077, hourly keepalive alarm, 5-min readiness).
- `wrangler.staging.jsonc` — `top20-stage`, writes prefixed `staging/`.
- `wrangler.production.jsonc` — `top20`, live keys, domain commented
  out until cutover. **Do not deploy production early** (second writer).
- `storage.js` `writeKey()` — staging isolation: reads live R2 keys,
  every put/delete lands under `TOP20_R2_WRITE_PREFIX`.

## Stop point reached Jan 1, 2027
Code + configs built and locally smoke-tested (`/version`, homepage
200 with staging env; writeKey unit-checked). This machine has no
Docker, no wrangler, no Cloudflare token — and payment/token steps are
Dale's clicks, warned before any approval card pops.

## Dale's exact next clicks (in order)
1. dash.cloudflare.com → sign in → **Compute → Workers plans →
   Upgrade** → Workers Paid **$5/mo** → payment method → **Confirm
   upgrade**. (Containers require Workers Paid; total expected
   $12–13/mo always-on, not $5 flat.)
2. Confirm the R2 bucket + hottop20.com zone are in that same account
   (R2 Object Storage in sidebar shows the bucket).
3. Then Buddy pushes these files to GitHub `Drlane123/top20`
   (approval card warning first) and connects Workers Builds:
   Workers & Pages → Create → connect repo → root = app folder →
   deploy command `npx wrangler deploy -c wrangler.staging.jsonc`.
   Workers Builds builds the Dockerfile itself — no Docker/token on
   this machine. Alternative: scoped API token + local Docker.
4. Set staging secrets in dashboard (Worker → Settings → Variables
   and Secrets) or `wrangler secret put -c wrangler.staging.jsonc`:
   R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
   RESEND_API_KEY, MAIL_FROM, OPENAI_API_KEY. Copy values from
   Render → top20 → Environment. Never paste them in chat/git.
5. Deploy staging → verify on workers.dev URL: restore counts match
   live, Stage plays, upload+judge, admin/Pick 3/Hot Spots, DJ drop,
   video <100MB, email, /version = cloudflare-staging. Confirm R2
   gained `staging/db/top20.db` and live `db/top20.db` untouched.
6. Cutover only after staging passes, per plan steps 3–7: quiet
   window, stop Render first, final snapshot counts, production
   deploy, attach hottop20.com, fresh-open check, Render kept
   stopped 48–72h as rollback, then delete Render + payment method.

Workers Builds connected to top20-stage Jan 1, 2027 — staging build trigger.
GitHub App repository access granted for top20 Jan 1, 2027 — staging build retrigger.
