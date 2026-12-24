import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const apiKey = Deno.env.get("SUPABASE_ANON_KEY") ??
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? serviceKey;
  if (!base || !serviceKey || !apiKey) return json(503, { error: "diagnostic_service_not_configured" });

  const authorization = req.headers.get("Authorization") ?? "";
  const userToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!userToken) return json(401, { error: "authentication_required" });

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 2048) return json(413, { error: "payload_too_large" });
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "invalid_json" });
  }

  const side = body.side;
  const stopPips = Number(body.stop_pips);
  const targetPips = Number(body.target_pips);
  if ((side !== "buy" && side !== "sell") ||
      !Number.isFinite(stopPips) || stopPips < 2 || stopPips > 50 ||
      !Number.isFinite(targetPips) || targetPips < 2 || targetPips > 100) {
    return json(400, { error: "invalid_diagnostic_parameters" });
  }

  try {
    const identity = await fetch(base + "/auth/v1/user", {
      headers: { apikey: apiKey, Authorization: "Bearer " + userToken },
    });
    if (!identity.ok) return json(401, { error: "invalid_or_expired_session" });
    const user = await identity.json();
    if (!user?.id) return json(401, { error: "authenticated_user_not_found" });
    const configuredUserId = Deno.env.get("FXBOT_USER_ID") ?? "";
    if (!configuredUserId || user.id !== configuredUserId) {
      return json(403, { error: "user_not_configured_for_mt5_execution" });
    }

    const response = await fetch(base + "/rest/v1/rpc/create_fxbot_demo_diagnostic_order", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: "Bearer " + serviceKey,
      },
      body: JSON.stringify({
        p_user_id: user.id,
        p_side: side,
        p_stop_pips: stopPips,
        p_target_pips: targetPips,
      }),
    });
    const raw = await response.text();
    if (!response.ok) {
      console.error("diagnostic_order_rpc_failed", response.status, raw.slice(0, 500));
      return json(503, { error: "diagnostic_backend_unavailable" });
    }
    const result = raw ? JSON.parse(raw) : null;
    return json(200, result ?? { queued: false, reason: "empty_backend_result" });
  } catch (error) {
    console.error("demo_diagnostic_order_failed", String((error as Error)?.message ?? error));
    return json(503, { error: "diagnostic_service_unavailable" });
  }
});
