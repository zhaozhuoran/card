import { z } from "zod";
import { bytes, check, sha, type Context } from "./core.ts";
import { access } from "./oauth.ts";
type Drive = Awaited<ReturnType<typeof access>>;
const item = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().optional(),
  parentReference: z
    .object({ path: z.string().optional(), driveId: z.string().optional() })
    .optional(),
  folder: z.object({}).optional(),
});
export function safeName(name: string) {
  check(
    name.length > 0 &&
      name.length <= 180 &&
      !/[\x00-\x1f\x7f"*:<>?\\/|]/.test(name) &&
      !/^\s|[. ]$|^~\$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name),
  );
  return name;
}
const encoded = (path: string) =>
  path
    .split("/")
    .map((p) => encodeURIComponent(safeName(p)))
    .join("/");
function trusted(value: string) {
  const u = new URL(value);
  const allowed =
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    !u.port &&
    [
      ".1drv.com",
      ".onedrive.com",
      ".live.com",
      ".sharepoint.com",
      ".microsoft.com",
    ].some((s) => u.hostname.endsWith(s));
  if (!allowed) {
    const domain = u.hostname.split(".").slice(-3).join(".");
    console.warn(
      JSON.stringify({
        event: "graph_host",
        domain: /^[a-z0-9.-]{1,90}$/.test(domain) ? domain : "other",
      }),
    );
  }
  check(allowed, "GRAPH_HOST", 502);
  return u;
}
export async function download(d: Drive, key: string, size: number) {
  let res = await d.request(
    "/me/drive/items/" + encodeURIComponent(safeName(key)) + "/content",
  );
  if (res.status === 302)
    res = await fetch(trusted(res.headers.get("location")!), {
      redirect: "error",
      signal: AbortSignal.timeout(45000),
    });
  check(res.ok, res.status === 404 ? "MISSING" : "DOWNLOAD_FAILED", 502);
  return bytes(res.body, size + 1);
}
export async function lookup(d: Drive, key: string) {
  const res = await d.request("/me/drive/items/" + encodeURIComponent(key));
  if (res.status === 404) return null;
  check(res.ok, "GRAPH_LOOKUP", 502);
  const file = item.parse(await res.json());
  check(
    !file.parentReference?.driveId || file.parentReference.driveId === d.drive,
    "DRIVE_MISMATCH",
  );
  return file;
}
async function find(d: Drive, path: string) {
  const res = await d.request("/me/drive/root:/" + encoded(path));
  if (res.status === 404) return null;
  check(res.ok, "GRAPH_LOOKUP", 502);
  return item.parse(await res.json());
}
async function mkdir(d: Drive, path: string) {
  let parent = "";
  for (const name of path.split("/")) {
    const next = parent ? parent + "/" + name : name;
    const existing = await find(d, next);
    if (!existing) {
      const res = await d.request(
        "/me/drive/root" +
          (parent ? ":/" + encoded(parent) + ":" : "") +
          "/children",
        {
          method: "POST",
          body: JSON.stringify({
            name,
            folder: {},
            "@microsoft.graph.conflictBehavior": "fail",
          }),
        },
      );
      check(res.ok || res.status === 409, "GRAPH_FOLDER", 502);
    } else check(existing.folder, "PATH_CONFLICT", 409);
    parent = next;
  }
}
export function root(c: Context) {
  return c.env.ONEDRIVE_ROOT_PATH.replace(/^\/+|\/+$/g, "");
}
export async function putVerified(
  d: Drive,
  folder: string,
  name: string,
  data: ArrayBuffer,
) {
  const path = folder + "/" + safeName(name);
  check(path.length <= 400);
  let file = await find(d, path);
  if (!file) {
    await mkdir(d, folder);
    const session = await d.request(
      "/me/drive/root:/" + encoded(path) + ":/createUploadSession",
      {
        method: "POST",
        body: JSON.stringify({
          item: { name, "@microsoft.graph.conflictBehavior": "fail" },
        }),
      },
    );
    if (!session.ok) {
      const body = await session
        .json<{ error?: { code?: string } }>()
        .catch(() => null);
      const code = body?.error?.code ?? "";
      check(
        false,
        "UPLOAD_SESSION_" +
          session.status +
          "_" +
          (/^[a-zA-Z]{1,40}$/.test(code) ? code : "unknown"),
        502,
      );
    }
    const url = trusted(
      z.object({ uploadUrl: z.string() }).parse(await session.json()).uploadUrl,
    );
    const step = 10 * 320 * 1024;
    for (let start = 0; start < data.byteLength; start += step) {
      const end = Math.min(start + step, data.byteLength);
      const res = await fetch(url, {
        method: "PUT",
        body: data.slice(start, end),
        headers: {
          "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
        },
        redirect: "error",
        signal: AbortSignal.timeout(45000),
      });
      check(
        end === data.byteLength
          ? [200, 201].includes(res.status)
          : res.status === 202,
        "GRAPH_UPLOAD",
        502,
      );
      if (end === data.byteLength) file = item.parse(await res.json());
    }
  }
  check(file && file.size === data.byteLength, "MODIFIED", 409);
  check(
    (await sha(await download(d, file.id, data.byteLength))) ===
      (await sha(data)),
    "MODIFIED",
    409,
  );
  return { item: file.id, path: "/" + path };
}
