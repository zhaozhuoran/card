import { embeddingModel, embeddingDimensions } from "./src/embedding-config.ts";
import { bindings as b, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
declare const process: { env: Record<string, string | undefined> };
export default defineConfig((ctx) => {
  const prod = ctx.mode === "production";
  const name = (s: string) => (prod ? s : s + "-local");
  const env = process.env;
  const setting = (key: string, fallback = "") => {
    const value = env[key] ?? fallback;
    if (prod && !value) throw Error("Missing " + key);
    return value;
  };
  const archive = name("card-attachments"),
    embed = name("card-embeddings");
  const consumers = [archive, embed].map((queue) =>
    triggers.queue({
      name: queue,
      deadLetterQueue: queue + "-dlq",
      maxBatchSize: 1,
      maxBatchTimeout: 3,
      maxRetries: 5,
      maxConcurrency: 2,
    }),
  );
  const backup = setting("BACKUP_CRON", "0 18 * * *"),
    verify = setting("VERIFY_CRON", "0 19 * * 0");
  return {
    worker: {
      name: name("card-api"),
      compatibilityDate: "2026-12-24",
      entrypoint,
      workersDev: false,
      previewUrls: false,
      domains: prod ? ["card.example.com"] : [],
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: false },
        traces: { enabled: false },
      },
      triggers: [
        ...consumers,
        ...["*/5 * * * *", backup, verify].map((schedule) =>
          triggers.scheduled({ schedule }),
        ),
      ],
      env: {
        DB: b.d1({
          name: name("card"),
          id: prod
            ? setting("CARD_D1_ID")
            : env.CARD_D1_ID || undefined,
        }),
        STAGING: b.r2({ name: name("card-staging") }),
        ATTACHMENTS: b.queue({ name: archive }),
        EMBEDDINGS: b.queue({ name: embed }),
        ATTACHMENTS_DLQ: b.queue({ name: archive + "-dlq" }),
        EMBEDDINGS_DLQ: b.queue({ name: embed + "-dlq" }),
        INDEX: b.vectorize({
          name: embed,
        }),
        LIMITER: b.rateLimit({
          namespace: prod ? "1000" : "1001",
          simple: { limit: 120, period: 60 },
        }),
        OWNER_ALLOWLIST: b.text(setting("OWNER_ALLOWLIST")),
        MICROSOFT_CLIENT_ID: b.text(setting("MICROSOFT_CLIENT_ID")),
        MICROSOFT_REDIRECT_URI: b.text(
          prod
            ? "https://card.example.com/oauth/onedrive/callback"
            : "http://localhost:8787/oauth/onedrive/callback",
        ),
        ONEDRIVE_ROOT_PATH: b.text(setting("ONEDRIVE_ROOT_PATH", "/示例/Card")),
        EMBEDDING_BASE_URL: b.text(
          setting("EMBEDDING_BASE_URL", "https://openrouter.ai/api/v1"),
        ),
        EMBEDDING_MODEL: b.text(embeddingModel),
        EMBEDDING_DIMENSIONS: b.text(String(embeddingDimensions)),
        EMBEDDING_MAX_BYTES: b.text(setting("EMBEDDING_MAX_BYTES", "8000")),
        INDEX_VERSION: b.text(setting("INDEX_VERSION", "v1")),
        FILE_HOSTS: b.text(env.FILE_HOSTS ?? ""),
        BACKUP_CRON: b.text(backup),
        VERIFY_CRON: b.text(verify),
        API_TOKEN: b.secret(),
        SITES_TOKEN: b.secret(),
        MICROSOFT_CLIENT_SECRET: b.secret(),
        ONEDRIVE_TOKEN_ENCRYPTION_KEY: b.secret(),
        EMBEDDING_API_KEY: b.secret(),
      },
    },
  };
});
