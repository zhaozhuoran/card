import { count } from "./meter.ts";
import { z } from "zod";
import {
  all,
  audit,
  base64,
  check,
  commit,
  Fault,
  id,
  now,
  random,
  sha,
  sql,
  unbase64,
  type Context,
} from "./core.ts";
const authority = "https://login.microsoftonline.com/consumers/oauth2/v2.0/";
const scope = "openid profile offline_access User.Read Files.ReadWrite";
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string(),
});
type Tokens = z.infer<typeof tokens>;
type Connection = {
  id: string;
  drive_id: string;
  microsoft_account_id: string;
  encrypted_tokens: string;
  token_expires_at: string;
};
function encryptionKey(value: string) {
  const encoded = value?.trim().replace(/^(["'])(.*)\1$/, "$2");
  check(encoded, "ONEDRIVE_KEY_ENCODING", 503);
  const base = encoded.replace(/^base64(url)?:/i, "").replace(/\s/g, "");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(base)) {
    const normalized = base
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(44, "=");
    return unbase64(normalized);
  }
  const hex = encoded.replace(/^(hex:|0x)/i, "");
  if (/^[a-f0-9]{64}$/i.test(hex)) {
    return Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
  }
  return null;
}
async function cipher(c: Context, label: string, iv: Uint8Array<ArrayBuffer>) {
  const secret = c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY;
  const raw = encryptionKey(secret);
  let version = "v1",
    material = secret;
  if (!raw) {
    check(
      !/^(?:hex:|0x|base64(?:url)?:)/i.test(secret.trim()),
      "ONEDRIVE_KEY_PREFIX",
      503,
    );
    if (/^[!-~]{32,128}$/.test(secret) && new Set(secret).size >= 16) {
      version = "v2";
    } else {
      // A legacy binding of unknown provenance must not be the only key input.
      const client = c.env.MICROSOFT_CLIENT_SECRET;
      check(
        secret.trim().length >= 32 &&
          secret.length <= 256 &&
          new Set(secret.trim()).size >= 8,
        "ONEDRIVE_KEY_STRENGTH",
        503,
      );
      check(
        client?.length >= 32 && new Set(client).size >= 16 && client !== secret,
        "ONEDRIVE_KEY_MATERIAL",
        503,
      );
      version = "v3";
      material = JSON.stringify([secret, client]);
    }
  }
  const utf8 = new TextEncoder();
  const key = raw
    ? await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ])
    : await crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: utf8.encode(c.owner),
          info: utf8.encode("knowledge-card/onedrive/" + version),
        },
        await crypto.subtle.importKey(
          "raw",
          utf8.encode(material),
          "HKDF",
          false,
          ["deriveKey"],
        ),
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
  return {
    version,
    key,
    params: {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(
        JSON.stringify([version, c.owner, label]),
      ),
    },
  };
}
async function seal(c: Context, label: string, data: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12)),
    { key, params, version } = await cipher(c, label, iv);
  return [
    version,
    base64(iv),
    base64(
      new Uint8Array(
        await crypto.subtle.encrypt(
          params,
          key,
          new TextEncoder().encode(JSON.stringify(data)),
        ),
      ),
    ),
  ].join(".");
}
async function open(c: Context, label: string, value: string) {
  const [v, nonce, body] = value.split(".");

  const { key, params, version } = await cipher(c, label, unbase64(nonce));
  check(v === version, "KEY_CONFIG", 500);
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(params, key, unbase64(body)),
    ),
  ) as unknown;
}
async function exchange(c: Context, args: Record<string, string>) {
  const res = await fetch(authority + "token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: c.env.MICROSOFT_CLIENT_ID,
      client_secret: c.env.MICROSOFT_CLIENT_SECRET,
      scope,
      ...args,
    }),
  });
  if (!res.ok)
    throw new Fault(
      res.status === 400 ? "ONEDRIVE_AUTH_REQUIRED" : "TOKEN_SERVICE_ERROR",
      503,
    );
  const t = tokens.parse(await res.json());
  check(
    t.scope
      .toLowerCase()
      .split(" ")
      .some((s) => s === "files.readwrite" || s.endsWith("/files.readwrite")),
    "ONEDRIVE_AUTH_REQUIRED",
    403,
  );
  return t;
}
export async function connect(c: Context) {
  check(
    c.env.MICROSOFT_CLIENT_ID?.trim() &&
      c.env.MICROSOFT_CLIENT_SECRET?.trim() &&
      c.env.MICROSOFT_REDIRECT_URI?.startsWith("https://"),
    "ONEDRIVE_CLIENT_CONFIG",
    503,
  );
  const state = random(),
    verifier = random(),
    session = id(),
    expires = now(600);
  const challenge = base64(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  const encrypted = await seal(c, "pkce:" + session, verifier);
  await c.env.DB.batch([
    sql(
      c,
      "INSERT INTO oauth_sessions(id,owner_id,state_hash,encrypted_pkce_verifier,expires_at,status,created_at) VALUES(?,?,?,?,?,'authorizing',?)",
      session,
      c.owner,
      await sha(state),
      encrypted,
      expires,
      now(),
    ),
    audit(c, "connect", "session", session),
  ]).catch(() => {
    throw new Fault("ONEDRIVE_SESSION_WRITE", 503);
  });
  return {
    session_id: session,
    expires_at: expires,
    authorization_url:
      authority +
      "authorize?" +
      new URLSearchParams({
        client_id: c.env.MICROSOFT_CLIENT_ID,
        response_type: "code",
        redirect_uri: c.env.MICROSOFT_REDIRECT_URI,
        response_mode: "query",
        scope,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account",
      }),
  };
}
export async function graphFetch(
  token: string,
  path: string,
  init: RequestInit = {},
) {
  return fetch("https://graph.microsoft.com/v1.0" + path, {
    ...init,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
}
const identity = z.object({ id: z.string().min(1) });
async function identities(c: Context, token: string) {
  async function get(path: string) {
    count(c.env, "onedrive_graph_calls");
    const r = await graphFetch(token, path);
    check(r.ok, "ONEDRIVE_AUTH_REQUIRED", 403);
    return identity.parse(await r.json()).id;
  }
  return {
    account: await get("/me?$select=id"),
    drive: await get("/me/drive?$select=id"),
  };
}
export async function callback(c: Context, params: URLSearchParams) {
  const state = params.get("state"),
    code = params.get("code");
  check(state && code, "INVALID_STATE");
  const s = await sql(
    c,
    "UPDATE oauth_sessions SET status='exchanging' WHERE owner_id=? AND state_hash=? AND status='authorizing' AND expires_at>? RETURNING id,encrypted_pkce_verifier",
    c.owner,
    await sha(state),
    now(),
  ).first<{ id: string; encrypted_pkce_verifier: string }>();
  check(s, "INVALID_STATE");
  const t = await exchange(c, {
    grant_type: "authorization_code",
    code,
    redirect_uri: c.env.MICROSOFT_REDIRECT_URI,
    code_verifier: String(
      await open(c, "pkce:" + s.id, s.encrypted_pkce_verifier),
    ),
  });
  check(t.refresh_token, "ONEDRIVE_AUTH_REQUIRED");
  const { account, drive } = await identities(c, t.access_token);
  const result = await sql(
    c,
    "UPDATE oauth_sessions SET status='pending_confirmation',encrypted_pkce_verifier=NULL,encrypted_pending_tokens=?,microsoft_account_id=?,drive_id=?,token_expires_at=? WHERE id=? AND status='exchanging' AND expires_at>?",
    await seal(c, "pending:" + s.id, t),
    account,
    drive,
    now(t.expires_in),
    s.id,
    now(),
  ).run();
  check(result.meta.changes, "INVALID_STATE");
}
export async function status(c: Context) {
  const sessions = await all<{ status: string }>(
    sql(
      c,
      "SELECT id,status,expires_at,microsoft_account_id,drive_id FROM oauth_sessions WHERE owner_id=? AND expires_at>? AND status IN ('pending_confirmation','authorizing') ORDER BY status DESC",
      c.owner,
      now(),
    ),
  );
  const connection = await sql(
    c,
    "SELECT id,status,microsoft_account_id,drive_id FROM onedrive_connections WHERE owner_id=? AND status!='disconnected' ORDER BY status LIMIT 1",
    c.owner,
  ).first();
  return {
    status: sessions[0]?.status ?? connection?.status ?? "disconnected",
    sessions,
    connection,
    attention: await all(
      sql(
        c,
        "SELECT id,type,entity_id,status,last_error FROM jobs WHERE status IN ('failed','blocked') ORDER BY updated_at DESC LIMIT 25",
      ),
    ),
    integrity: await all(
      sql(
        c,
        "SELECT id,integrity_status FROM attachments WHERE integrity_status IN ('missing','modified') LIMIT 25",
      ),
    ),
  };
}
const disable = (c: Context) =>
  sql(
    c,
    "UPDATE onedrive_connections SET status='disconnected',encrypted_tokens=NULL,refresh_lease=NULL,updated_at=? WHERE owner_id=? AND status!='disconnected'",
    now(),
    c.owner,
  );
export async function confirm(c: Context, session?: string) {
  check(c.actor === "mcp", "MCP_CONFIRMATION_REQUIRED", 403);
  const pending = await all<Connection & { encrypted_pending_tokens: string }>(
    sql(
      c,
      "SELECT * FROM oauth_sessions WHERE owner_id=? AND status='pending_confirmation' AND expires_at>? AND (? IS NULL OR id=?) LIMIT 2",
      c.owner,
      now(),
      session ?? null,
      session ?? null,
    ),
  );
  check(
    pending.length === 1,
    pending.length ? "SELECT_SESSION" : "INVALID_STATE",
  );
  const s = pending[0],
    t = tokens.parse(
      await open(c, "pending:" + s.id, s.encrypted_pending_tokens),
    );
  const { account, drive } = await identities(c, t.access_token);
  check(
    account === s.microsoft_account_id && drive === s.drive_id,
    "ACCOUNT_MISMATCH",
    403,
  );
  const key = id(),
    encrypted = await seal(c, "connection:" + key, t);
  // A stale confirmation aborts the entire batch, including disconnect.
  return commit(
    c,
    [
      sql(
        c,
        `SELECT CASE WHEN EXISTS(SELECT 1 FROM oauth_sessions WHERE id=? AND status='pending_confirmation' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND owner_id=?) THEN 1 ELSE json('INVALID_STATE') END`,
        s.id,
        c.owner,
      ),
      disable(c),
      sql(
        c,
        "INSERT INTO onedrive_connections VALUES(?,?,?,?,?,?,'connected',NULL,?,?)",
        key,
        c.owner,
        account,
        drive,
        encrypted,
        s.token_expires_at,
        now(),
        now(),
      ),
      sql(
        c,
        "UPDATE oauth_sessions SET status='confirmed',encrypted_pending_tokens=NULL WHERE id=?",
        s.id,
      ),
      sql(
        c,
        "UPDATE jobs SET status='pending',next_attempt_at=? WHERE status='blocked'",
        now(),
      ),
      audit(c, "confirm", "connection", key),
    ],
    { status: "connected", drive_id: drive },
  );
}
export function disconnect(c: Context) {
  return commit(
    c,
    [
      disable(c),
      sql(
        c,
        "UPDATE oauth_sessions SET status='expired',encrypted_pkce_verifier=NULL,encrypted_pending_tokens=NULL WHERE owner_id=? AND status!='confirmed'",
        c.owner,
      ),
      audit(c, "disconnect", "owner", c.owner),
    ],
    { status: "disconnected" },
  );
}
export function invalidate(c: Context, key: string, encrypted: string) {
  return sql(
    c,
    "UPDATE onedrive_connections SET status='reauthorization_required',encrypted_tokens=NULL,updated_at=? WHERE id=? AND encrypted_tokens=?",
    now(),
    key,
    encrypted,
  ).run();
}
export async function access(c: Context, drive?: string) {
  const row = await sql(
    c,
    "SELECT * FROM onedrive_connections WHERE owner_id=? AND status='connected'",
    c.owner,
  ).first<Connection>();
  check(
    row && (!drive || row.drive_id === drive),
    "ONEDRIVE_AUTH_REQUIRED",
    403,
  );
  const label = "connection:" + row.id;
  let t: Tokens = tokens.parse(await open(c, label, row.encrypted_tokens));
  if (row.token_expires_at <= now(120)) {
    const lease = now(60);
    const claim = await sql(
      c,
      "UPDATE onedrive_connections SET refresh_lease=? WHERE id=? AND encrypted_tokens=? AND (refresh_lease IS NULL OR refresh_lease<?)",
      lease,
      row.id,
      row.encrypted_tokens,
      now(),
    ).run();
    check(claim.meta.changes, "REFRESH_BUSY", 503);
    try {
      const next = await exchange(c, {
        grant_type: "refresh_token",
        refresh_token: t.refresh_token!,
      });
      t = { ...next, refresh_token: next.refresh_token ?? t.refresh_token };
      const encrypted = await seal(c, label, t);
      const saved = await sql(
        c,
        "UPDATE onedrive_connections SET encrypted_tokens=?,token_expires_at=?,refresh_lease=NULL,updated_at=? WHERE id=? AND encrypted_tokens=? AND refresh_lease=?",
        encrypted,
        now(t.expires_in),
        now(),
        row.id,
        row.encrypted_tokens,
        lease,
      ).run();
      check(saved.meta.changes, "REFRESH_BUSY", 503);
      row.encrypted_tokens = encrypted;
    } catch (e) {
      if (e instanceof Fault && e.message === "ONEDRIVE_AUTH_REQUIRED")
        await invalidate(c, row.id, row.encrypted_tokens);
      throw e;
    }
  }
  return {
    id: row.id,
    drive: row.drive_id,
    async request(path: string, init?: RequestInit) {
      count(c.env, "onedrive_graph_calls");
      const r = await graphFetch(t.access_token, path, init);
      if (r.status === 401) {
        await invalidate(c, row.id, row.encrypted_tokens);
        throw new Fault("ONEDRIVE_AUTH_REQUIRED", 403);
      }
      return r;
    },
  };
}
