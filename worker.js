/**
 * Cloudflare Worker: securely dispatch the portfolio price workflow.
 *
 * Required Worker secrets:
 *   GITHUB_TOKEN       Fine-grained PAT scoped to reza681/option with Actions: write
 *   REQUEST_SECRET     Long random secret shared with the portfolio page
 * Required variable:
 *   ALLOWED_ORIGIN     Exact site origin, e.g. https://reza681.github.io
 */
const OWNER = "reza681";
const REPO = "option";
const WORKFLOW = "prices.yml";
const API = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`;

function corsHeaders(origin, allowedOrigin) {
  return {
    "Access-Control-Allow-Origin": origin === allowedOrigin ? origin : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Refresh-Secret",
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

    if (!allowedOrigin || origin !== allowedOrigin) {
      return json({ error: "Origin is not allowed." }, 403, cors);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "POST") {
      return json({ error: "Method not allowed." }, 405, cors);
    }
    if (!env.GITHUB_TOKEN || !env.REQUEST_SECRET) {
      return json({ error: "Worker secrets are not configured." }, 500, cors);
    }

    const supplied = request.headers.get("X-Refresh-Secret") || "";
    if (!supplied || supplied.length !== env.REQUEST_SECRET.length) {
      return json({ error: "Unauthorized." }, 401, cors);
    }
    let same = 0;
    for (let i = 0; i < supplied.length; i++) same |= supplied.charCodeAt(i) ^ env.REQUEST_SECRET.charCodeAt(i);
    if (same !== 0) return json({ error: "Unauthorized." }, 401, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON." }, 400, cors); }
    if (body?.action !== "refresh-prices") return json({ error: "Unsupported action." }, 400, cors);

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
      // Do not return credentials or arbitrary upstream headers to the browser.
      return json({ error: "GitHub rejected the workflow dispatch.", status: upstream.status,
        detail: detail.slice(0, 300) }, 502, cors);
    }
    return json({ accepted: true, workflow: WORKFLOW }, 202, cors);
  },
};
