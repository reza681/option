/**
 * Public price-refresh endpoint.
 * Secrets: GITHUB_TOKEN (fine-grained PAT, Actions: write), TURNSTILE_SECRET_KEY.
 * Variables: ALLOWED_ORIGIN (e.g. https://reza681.github.io).
 * The browser only receives the public Turnstile site key.
 */
const OWNER = "reza681";
const REPO = "option";
const WORKFLOW = "prices.yml";
const API = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`;

function corsHeaders(origin, allowedOrigin) {
  return {
    "Access-Control-Allow-Origin": origin === allowedOrigin ? origin : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = (env.ALLOWED_ORIGIN || "").replace(/\/$/, "");
    const cors = corsHeaders(origin, allowedOrigin);
    if (!allowedOrigin || origin !== allowedOrigin) return json({ error: "Origin is not allowed." }, 403, cors);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, cors);
    if (!env.GITHUB_TOKEN || !env.TURNSTILE_SECRET_KEY) return json({ error: "Worker secrets are not configured." }, 500, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON." }, 400, cors); }
    if (body?.action !== "refresh-prices" || typeof body.turnstileToken !== "string" || !body.turnstileToken)
      return json({ error: "Security verification is required." }, 400, cors);

    const verification = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET_KEY,
        response: body.turnstileToken,
        remoteip: request.headers.get("CF-Connecting-IP") || "",
      }),
    });
    const verdict = await verification.json().catch(() => ({}));
    let expectedHostname = "";
    try { expectedHostname = new URL(allowedOrigin).hostname; } catch {}
    if (!verdict.success || (expectedHostname && verdict.hostname !== expectedHostname))
      return json({ error: "Security verification failed. Please try again." }, 403, cors);

    const upstream = await fetch(API, {
      method: "POST",
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "portfolio-price-refresh-worker",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    if (upstream.status !== 204) {
      const detail = await upstream.text().catch(() => "");
      return json({ error: "GitHub rejected the workflow dispatch.", status: upstream.status, detail: detail.slice(0, 250) }, 502, cors);
    }
    return json({ accepted: true, workflow: WORKFLOW }, 202, cors);
  },
};
