import { bytes, Fault, type Context } from "./core.ts";

// Only bounded metadata crosses the logging boundary. Never serialize a URL,
// request, response, Zod issue, or upstream exception.
export type Ingestion = {
  stage: string;
  category?: string;
  source_scheme?: string;
  source_host?: string;
  redirect_scheme?: string;
  redirect_host?: string;
  retries?: number;
  upload_id?: string;
  redirects: number;
  upstream_status?: number;
  content_length?: number;
  actual_size?: number;
  detected_mime?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function mime(value: unknown) {
  if (typeof value !== "string") return undefined;
  const type = value.split(";", 1)[0].trim().toLowerCase();
  return /^(image\/(jpeg|png|webp)|application\/(pdf|octet-stream)|text\/plain)$/.test(
    type,
  )
    ? type
    : "other";
}
function host(url: URL) {
  return /^[a-z0-9.:[\]-]{1,253}$/.test(url.hostname)
    ? url.hostname
    : "invalid";
}
function scheme(url: URL) {
  return /^(https?|ftp|file|data|blob|sandbox):$/.test(url.protocol)
    ? url.protocol
    : "other";
}
export function report(
  c: Context,
  raw: unknown,
  trace: Ingestion,
  fault?: Fault,
) {
  const x = record(raw),
    file = record(x.file);
  const source =
    x.file !== undefined
      ? "file"
      : x.download_url !== undefined
        ? "download_url"
        : x.drive_item_id !== undefined
          ? "drive_item_id"
          : "pending";
  const url = source === "file" ? file.download_url : x.download_url;
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  (fault ? console.warn : console.info)(
    JSON.stringify({
      event: fault ? "attachment_failure" : "attachment_accepted",
      request_id: c.request,
      actor: c.actor,
      source,
      representation:
        source === "file"
          ? Array.isArray(x.file)
            ? "array"
            : x.file === null
              ? "null"
              : typeof x.file
          : typeof x[source],
      has_file_id: typeof file.file_id === "string" && !!file.file_id,
      has_download_url: typeof url === "string",
      source_scheme: parsed ? scheme(parsed) : undefined,
      source_host: parsed ? host(parsed) : undefined,
      declared_mime: mime(x.mime_type),
      reference_mime: mime(file.mime_type),
      declared_size: Number.isSafeInteger(x.size_bytes)
        ? x.size_bytes
        : undefined,
      ...trace,
      category: trace.category ?? fault?.message,
      status: fault?.status ?? 200,
      code: fault?.message,
    }),
  );
}
export function reject(
  trace: Ingestion,
  category: string,
  code = "UNTRUSTED_SOURCE",
  status = 400,
): never {
  trace.category = category;
  if (code === "UNTRUSTED_SOURCE")
    code += category === "host_not_allowed" ? "_UNSUPPORTED" : "_NETWORK";
  throw new Fault(code, status);
}
export async function external(
  c: Context,
  url: string,
  size: number,
  chatFile: boolean,
  trace: Ingestion,
) {
  const signal = AbortSignal.timeout(30000);
  async function retry() {
    if (signal.aborted || trace.retries || !chatFile) return false;
    trace.retries = 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return !signal.aborted;
  }
  trace.stage = "initial_url";
  let u = URL.parse(url);
  for (;;) {
    if (!u) reject(trace, "invalid_url");
    const h = u.hostname;
    if (trace.redirects) {
      trace.redirect_host = host(u);
      trace.redirect_scheme = scheme(u);
      if (trace.redirects > 2) reject(trace, "redirect_limit");
    }
    if (u.protocol !== "https:") reject(trace, "scheme");
    if (u.username || u.password) reject(trace, "userinfo");
    if (u.port) reject(trace, "port");
    if (
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) ||
      /(^|\.)(local|internal|localhost|home\.arpa)$/.test(h)
    )
      reject(trace, "invalid_host");
    const allowed = chatFile
      ? h === "files.oaiusercontent.com" ||
        // Consumer ChatGPT also resolves directly to these verified Azure accounts.
        (c.actor === "mcp" &&
          (h === "oaisdmntprkoreacentral.blob.core.windows.net" ||
            h === "oaisdmntprindiasocentral.blob.core.windows.net")) ||
        /^sdmnt[a-z0-9-]+\.oaiusercontent\.com$/.test(h)
      : c.env.FILE_HOSTS.split(",").includes(h);
    if (!allowed) reject(trace, "host_not_allowed");
    trace.stage = "download";
    trace.upstream_status = undefined;
    try {
      const res = await fetch(u, {
        redirect: chatFile ? "manual" : "error",
        signal,
      });
      trace.upstream_status = res.status;
      if (chatFile && [301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        trace.stage = "redirect";
        trace.redirects++;
        trace.redirect_host = trace.redirect_scheme = undefined;
        const location = res.headers.get("location");
        if (!location) reject(trace, "missing_location");
        u = URL.parse(location, u);
        continue;
      }
      if (chatFile && [401, 403, 410].includes(res.status)) {
        await res.body?.cancel();
        reject(
          trace,
          "upstream_status_authorization",
          "SOURCE_AUTH_EXPIRED_OR_DENIED",
          410,
        );
      }
      if (chatFile && (res.status >= 500 || [408, 429].includes(res.status))) {
        await res.body?.cancel();
        if (await retry()) continue;
        reject(trace, "upstream_status_transient", "DOWNLOAD_TEMPORARY", 503);
      }
      const length = res.headers.get("content-length");
      if (length !== null && Number.isSafeInteger(Number(length)))
        trace.content_length = Number(length);
      if (
        res.status !== 200 ||
        (length !== null && trace.content_length !== size)
      ) {
        await res.body?.cancel();
        reject(
          trace,
          res.status !== 200 ? "upstream_status" : "content_length",
          "DOWNLOAD_FAILED",
          502,
        );
      }
      trace.stage = "read_body";
      if (!res.body) reject(trace, "missing_body", "DOWNLOAD_FAILED", 502);
      return await bytes(res.body, size);
    } catch (e) {
      if (e instanceof Fault) throw e;
      if (await retry()) continue;
      reject(
        trace,
        signal.aborted ? "timeout" : "transport",
        "DOWNLOAD_FAILED",
        502,
      );
    }
  }
}
