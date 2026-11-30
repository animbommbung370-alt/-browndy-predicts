import { requirePremium } from "./premium.js";

const ALLOWED_SECTIONS = {
  fixture: (id) => `/fixtures?id=${id}`,
  statistics: (id) => `/fixtures/statistics?fixture=${id}`,
  events: (id) => `/fixtures/events?fixture=${id}`,
  lineups: (id) => `/fixtures/lineups?fixture=${id}`,
  injuries: (id) => `/injuries?fixture=${id}`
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

  const send = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers });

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
    // Check Premium access before using the cache or API.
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

    // Check the cache only after Premium access has been confirmed.
    const cache = caches.default;

    const cacheKey = new Request(
      `${url.origin}/api/research?fixture=${fixture}&section=${section}`
    );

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
        error: "API-Football returned an invalid response."
      }, 502);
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
      updatedAt: new Date().toISOString()
    };

    // Cache successful responses for 15 minutes.
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=900"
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
