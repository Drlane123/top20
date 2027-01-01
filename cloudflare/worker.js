// Hot Top 20 on Cloudflare Containers (Jan 1, 2027 move off Render).
//
// ONE Durable Object ("top20-singleton") fronts ONE container running
// the existing Dockerfile unchanged. Exactly one instance may ever run:
// the app holds in-memory rooms/timers and snapshots its SQLite record
// book to R2 — two writers would split-brain the book. The singleton
// name is the lock; never route by random/session id.
//
// Staging vs production is decided by Worker vars/secrets, not code:
//   staging    TOP20_R2_WRITE_PREFIX=staging/  (reads live book/media,
//              every R2 write lands under staging/ — cannot overwrite
//              or delete live data; see storage.js writeKey)
//   production no prefix (writes go to the live keys) — only after
//              Render is stopped, per cloudflare-move-plan.md cutover.
//
// Secrets (wrangler secret put, never in git): R2_ENDPOINT, R2_BUCKET,
// R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, RESEND_API_KEY, MAIL_FROM,
// OPENAI_API_KEY. They are forwarded into the container at start().
import { DurableObject } from "cloudflare:workers";

const PORT = 8077;
// setInactivityTimeout caps at 6h. An hourly DO alarm pings the app so
// the container (and its in-app timers: hotspot email sweep, snapshot
// interval, midnight chart) stays awake 24/7 — the always-on
// $12-13/mo shape Dale approved, no Render-style sleep.
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const KEEPALIVE_MS = 60 * 60 * 1000;
const READY_DEADLINE_MS = 5 * 60 * 1000; // 537MB image + DB restore + seed media

const FORWARDED_ENV = [
  "R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
  "RESEND_API_KEY", "MAIL_FROM", "OPENAI_API_KEY",
  "TOP20_R2_WRITE_PREFIX", "TOP20_BUILD",
];

export class Top20Container extends DurableObject {
  starting;
  monitoring;

  constructor(ctx, env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        await this.armKeepalive();
      });
      this.observeExit();
    }
  }

  async armKeepalive() {
    const existing = await this.ctx.storage.getAlarm();
    if (!existing) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  // Hourly wake: counts as DO activity, renews the inactivity window,
  // and proves the app still answers. If the container died, the next
  // real request restarts it (startAndWaitForPort); alarm just re-arms.
  async alarm() {
    try {
      if (this.ctx.container?.running) {
        await this.ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
        const res = await this.ctx.container.getTcpPort(PORT)
          .fetch("http://container/version", { signal: AbortSignal.timeout(10000) });
        await res.body?.cancel();
      }
    } catch (e) {
      console.error("keepalive ping failed:", e);
    }
    await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  async fetch(request) {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    // App trusts proxy headers for https share links (trust proxy=1).
    forwarded.headers.set("x-forwarded-proto", "https");
    forwarded.headers.set("x-forwarded-host", new URL(request.url).host);
    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container.running) {
      const env = { NODE_ENV: "production", PORT: String(PORT) };
      for (const name of FORWARDED_ENV) {
        if (this.env[name]) env[name] = this.env[name];
      }
      container.start({
        image: container.images.base,
        instance: "basic", // 1/4 vCPU, 1 GiB, 4 GB disk; lite (256MiB) < 384MB heap cap
        enableInternet: true, // R2, Resend, OpenAI, judging fetches
        env,
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.armKeepalive();

    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + READY_DEADLINE_MS;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const res = await port.fetch("http://container/version", {
          signal: AbortSignal.timeout(2000),
        });
        await res.body?.cancel();
        if (res.ok) return;
        lastError = new Error(`readiness /version -> ${res.status}`);
      } catch (e) {
        lastError = e;
      }
      await scheduler.wait(1000);
    }
    throw new Error("Top20 container did not become ready on port 8077", { cause: lastError });
  }

  observeExit() {
    if (this.monitoring) return;
    this.monitoring = this.ctx.container.monitor()
      .then(() => console.log("Top20 container exited"))
      .catch((e) => console.error("Top20 container failed:", e))
      .finally(() => { this.monitoring = undefined; });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  fetch(request, env) {
    // Singleton: every request, same Durable Object, same container.
    return env.TOP20.getByName("top20-singleton").fetch(request);
  },
};
