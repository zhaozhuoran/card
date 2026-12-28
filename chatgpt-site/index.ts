import contract from "./contract.json" with { type: "json" };
type Bindings = { SITES_TOKEN?: string; CARD_API_ORIGIN?: string };
type Call = {
  id?: number | string;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
};
export default {
  async fetch(req: Request, env: Bindings) {
    const path = new URL(req.url).pathname;
    const owner = req.headers.get("oai-authenticated-user-id");
    if (path === "/" && req.method === "GET")
      return new Response(
        owner
          ? "Card · Private MCP\nYour Site ID for backend setup is " + owner
          : "Card · Private MCP",
        {
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "text/plain;charset=utf-8",
          },
        },
      );
    if (path !== "/mcp" || req.method !== "POST")
      return new Response(null, { status: 404 });
    let call: Call;
    try {
      if (Number(req.headers.get("content-length")) > 270000)
        return new Response(null, { status: 413 });
      call = await req.json();
      if (!call || typeof call !== "object") throw Error();
    } catch {
      return Response.json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    const reply = (result: object) =>
      Response.json({ jsonrpc: "2.0", id: call.id ?? null, result });
    const fail = (text: string) =>
      reply({ isError: true, content: [{ type: "text", text }] });
    switch (call.method) {
      case "server/discover":
        return reply({
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          instructions: contract.instructions,
        });
      case "initialize":
        return reply({
          protocolVersion: "2025-06-18",
          serverInfo: { name: "Card", version: "1.0.0" },
          instructions: contract.instructions,
          capabilities: { tools: {} },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return reply({ tools: contract.tools });
      case "tools/call": {
        if (!owner) return fail("AUTHENTICATION_REQUIRED");
        if (!env.SITES_TOKEN || !env.CARD_API_ORIGIN)
          return fail("BACKEND_NOT_CONFIGURED");
        const name = call.params?.name;
        if (!contract.tools.some((t) => t.name === name))
          return fail("UNKNOWN_TOOL");
        const { request_id, ...args } = call.params?.arguments ?? {};
        const key = request_id ?? crypto.randomUUID();
        if (typeof key !== "string" || !/^[-\w.:@]{1,128}$/.test(key))
          return fail("INVALID_REQUEST_ID");
        try {
          const backend = new URL(env.CARD_API_ORIGIN);
          if (
            backend.protocol !== "https:" ||
            backend.origin !== env.CARD_API_ORIGIN
          )
            return fail("BACKEND_NOT_CONFIGURED");
          const r = await fetch(backend.origin + "/v1/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + env.SITES_TOKEN,
              "X-Card-Owner": owner,
              "X-Request-ID": key,
              "Idempotency-Key": key,
            },
            body: JSON.stringify({ name, arguments: args }),
            redirect: "error",
            signal: AbortSignal.timeout(50000),
          });
          const result = await r.json<{
            data?: unknown;
            error?: {
              code: string;
              rejected_subject?: string;
              supported_codes?: string[];
              message?: string;
            };
          }>();
          if (!r.ok) {
            const code = result.error?.code;
            if (code === "INVALID_SUBJECT")
              return fail(
                JSON.stringify({
                  error: result.error,
                  request_id: key,
                  status: r.status,
                }),
              );
            return fail(
              (code && /^[A-Z0-9_]{1,64}$/.test(code)
                ? code
                : "BACKEND_ERROR") +
                " · HTTP " +
                r.status +
                " · request_id " +
                key,
            );
          }
          if (!Object.hasOwn(result, "data"))
            return fail("INVALID_BACKEND_RESPONSE");
          return reply({
            content: [{ type: "text", text: JSON.stringify(result) }],
          });
        } catch {
          return fail("BACKEND_UNAVAILABLE · request_id " + key);
        }
      }
      default:
        return Response.json({
          jsonrpc: "2.0",
          id: call.id ?? null,
          error: { code: -32601, message: "Method not found" },
        });
    }
  },
};
