import { requirePremium } from "./premium.js";

const ALLOWED_SECTIONS = {
  fixture: (id) => `/fixtures?id=${id}`,
  statistics: (id) => `/fixtures/statistics?fixture=${id}`,
  events: (id) => `/fixtures/events?fixture=${id}`,
  lineups: (id) => `/fixtures/lineups?fixture=${id}`,
  injuries: (id) => `/injuries?fixture=${id}`
};

// Different cache periods for different types of research.
const CACHE_TIMES = {
  fixture: 3600,
  statistics: 1800,
  events: 900,
  lineups: 1800,
  injuries: 1800
};

export async function onRequest(context) {
  const { request, env } = context;

  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, OPTIONS"
  };

  const send = (body, status = 200, extraHeaders = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...headers, ...extraHeaders }
    });

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  if (request.method !== "GET") {
    return send({
      success: false,
      error: "GET requests only."
    }, 405);
  }

  try {
    // Always verify Premium before accessing research data.
    const access = await requirePremium(request, env);

    if (!access.allowed) {
      return send({
        success: false,
        error: access.error || "Premium access is required.",
        login_required: access.status === 401,
        subscription_required: access.status === 403
      }, access.status || 403);
    }

    if (!env.API_FOOTBALL_KEY) {
      return send({
        success: false,
        error: "API-Football key is missing."
      }, 500);
    }

    const url = new URL(request.url);
    const fixture = url.searchParams.get("fixture");
    const section = url.searchParams.get("section");

    if (!fixture || !/^\d+$/.test(fixture)) {
      return send({
        success: false,
        error: "A valid fixture ID is required."
      }, 400);
    }

    if (!section || !ALLOWED_SECTIONS[section]) {
      return send({
        success: false,
        error: "Choose fixture, statistics, events, lineups or injuries."
      }, 400);
    }

    const cache = caches.default;

    const cacheKey = new Request(
      `${url.origin}/api/research?fixture=${fixture}&section=${section}`
    );

    // Reuse previously collected research whenever possible.
    const cached = await cache.match(cacheKey);

    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        headers
      });
    }

    const apiUrl =
      `https://v3.football.api-sports.io${ALLOWED_SECTIONS[section](fixture)}`;

    const response = await fetch(apiUrl, {
      headers: {
        "x-apisports-key": env.API_FOOTBALL_KEY
      }
    });

    let data;

    try {
      data = await response.json();
    } catch {
      return send({
        success: false,
        fixture,
        section,
        error: "API-Football returned an invalid response."
      }, 502);
    }

    // Handle API-Football rate limits separately.
    if (response.status === 429) {
      const retryAfter =
        response.headers.get("Retry-After") || "60";

      return send({
        success: false,
        fixture,
        section,
        rateLimit: true,
        retryAfter: Number(retryAfter) || 60,
        error: "API-Football request limit reached. Please wait before trying again."
      }, 429, {
        "Retry-After": retryAfter
      });
    }

    if (!response.ok) {
      return send({
        success: false,
        fixture,
        section,
        error: `API-Football request failed (${response.status}).`,
        details: data.errors || null
      }, 502);
    }

    if (
      data.errors &&
      (
        Array.isArray(data.errors)
          ? data.errors.length > 0
          : Object.keys(data.errors).length > 0
      )
    ) {
      return send({
        success: false,
        fixture,
        section,
        error: "API-Football reported an error.",
        details: data.errors
      }, 502);
    }

    const result = {
      success: true,
      fixture,
      section,
      research: {
        [section]: Array.isArray(data.response)
          ? data.response
          : []
      },
      unavailable: [],
      updatedAt: new Date().toISOString(),
      cachedFor: CACHE_TIMES[section]
    };

    // Cache only successful results.
    const cacheSeconds = CACHE_TIMES[section];

    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${cacheSeconds}`
        }
      })
    );

    return send(result);

  } catch (error) {
    return send({
      success: false,
      error: error.message || "Research request failed."
    }, 500);
  }
}
