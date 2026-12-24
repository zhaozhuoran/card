import { base64, check, random, type Env } from "./core.ts";

// The capability travels in the fragment and a dedicated header, never in request URLs.
async function signature(env: Env, key: string, expires: number) {
  const utf8 = new TextEncoder();
  check(env.API_TOKEN?.length >= 32, "UPLOAD_CONFIG", 503);
  const secret = await crypto.subtle.importKey(
    "raw",
    utf8.encode(env.API_TOKEN),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = JSON.stringify([
    "upload-v1",
    env.OWNER_ALLOWLIST,
    key,
    expires,
  ]);
  return base64(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", secret, utf8.encode(payload)),
    ),
  );
}
export async function uploadLink(env: Env, key: string) {
  const expires = Date.now() + 600000;
  const url = new URL("/upload", env.MICROSOFT_REDIRECT_URI);
  url.hash = key + "." + expires + "." + (await signature(env, key, expires));
  return url.href;
}
export async function validateUpload(env: Env, key: string, token: string) {
  const [target, time, mac, ...extra] = token.split(".");
  check(
    !extra.length &&
      target === key &&
      Number(time) > Date.now() &&
      mac?.length === 44,
    "UPLOAD_EXPIRED",
    403,
  );
  const expected = await signature(env, key, Number(time));
  const encode = new TextEncoder();
  check(
    /^[a-zA-Z0-9+/=]+$/.test(mac) &&
      crypto.subtle.timingSafeEqual(
        encode.encode(mac),
        encode.encode(expected),
      ),
    "UPLOAD_DENIED",
    403,
  );
}
export function uploadPage() {
  const nonce = random();
  return new Response(
    `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
 <title>Card · 上传原件</title><main><h1>上传原件</h1><p>请选择与本次记录对应的原始文件。链接十分钟内有效。</p>
 <input type="file" aria-label="选择文件"><button>上传</button><p role="status"></p></main>
 <script nonce="${nonce}">
 const token=location.hash.slice(1),key=token.split('.')[0]
 history.replaceState(null,'','/upload')
 const button=document.querySelector('button'),message=document.querySelector('[role=status]')
 button.onclick=async()=>{
 const file=document.querySelector('input').files[0]
 if(!file||!/^[a-f0-9-]{36}$/.test(key))return
 button.disabled=true
 try{
 const res=await fetch('/v1/uploads/'+key,{method:'PUT',headers:{'X-Card-Upload':token},body:file})
 if(!res.ok)throw Error()
 message.textContent='原件已暂存，归档状态请返回 ChatGPT 查看。'
 }catch{message.textContent='上传失败，请核对文件或重新获取链接。';button.disabled=false}
 }
 </script></html>`,
    {
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; script-src 'nonce-" +
          nonce +
          "'",
      },
    },
  );
}
