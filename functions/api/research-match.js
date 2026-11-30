import { requirePremium } from "./premium.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });

function normalize(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(fc|cf|sc|afc|club|osc|aj)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;

  const parsed = new Date(`${date}T00:00:00Z`);

  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date;
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, OPTIONS"
      }
    });
  }

  if (request.method !== "GET") {
    return json({
      success: false,
      error: "GET requests only."
    }, 405);
  }

  // Check Premium access before using the cache.
  const access = await requirePremium(request, env);

  if (!access.allowed) {
    return json({
      success: false,
      error: access.error,
      login_required: access.status === 401,
      subscription_required: access.status === 403
    }, access.status);
  }

  if (!env.API_FOOTBALL_KEY) {
    return json({
      success: false,
      error: "API-Football key is missing."
    }, 500);
  }

  const url = new URL(request.url);

  const home = (url.searchParams.get("home") || "").trim();
  const away = (url.searchParams.get("away") || "").trim();
  const date = (url.searchParams.get("date") || "").trim();

  if (
    !home ||
    !away ||
    !date ||
    home.length > 100 ||
    away.length > 100 ||
    !validDate(date)
  ) {
    return json({
      success: false,
      error: "Valid home team, away team and date are required."
    }, 400);
  }

  const wantedHome = normalize(home);
  const wantedAway = normalize(away);

  if (!wantedHome || !wantedAway || wantedHome === wantedAway) {
    return json({
      success: false,
      error: "The team names are invalid."
    }, 400);
  }

  try {
    const cache = caches.default;

    const cacheUrl = new URL("/api/research-match", url.origin);
    cacheUrl.searchParams.set("home", wantedHome);
    cacheUrl.searchParams.set("away", wantedAway);
    cacheUrl.searchParams.set("date", date);

    const cacheKey = new Request(cacheUrl.toString());

    const cached = await cache.match(cacheKey);

    if (cached) {
      return new Response(cached.body, {
        status: cached.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }

    const apiUrl = new URL(
      "https://v3.football.api-sports.io/fixtures"
    );

    apiUrl.searchParams.set("date", date);

    const response = await fetch(apiUrl, {
      headers: {
        "x-apisports-key": env.API_FOOTBALL_KEY
      }
    });

    let data;

    try {
      data = await response.json();
    } catch {
      return json({
        success: false,
        error: "API-Football returned an invalid response."
      }, 502);
    }

    if (
      !response.ok ||
      (data.errors && Object.keys(data.errors).length > 0)
    ) {
      return json({
        success: false,
        error: data.errors || "API-Football request failed."
      }, 502);
    }

    const fixtures = Array.isArray(data.response)
      ? data.response
      : [];

    const candidates = fixtures.filter(item =>
      normalize(item.teams?.home?.name) === wantedHome &&
      normalize(item.teams?.away?.name) === wantedAway &&
      item.fixture?.id
    );

    if (candidates.length === 0) {
      return json({
        success: false,
        error: "No exact team match found for this date.",
        home,
        away,
        date
      }, 404);
    }

    if (candidates.length > 1) {
      return json({
        success: false,
        error: "More than one matching fixture was found. Please verify the match."
      }, 409);
    }

    const match = candidates[0];

    const result = {
      success: true,
      fixture: match.fixture.id,
      home: match.teams.home.name,
      away: match.teams.away.name,
      date: match.fixture.date,
      competition: match.league?.name || "Unknown competition"
    };

    // Cache successful matches for six hours.
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=21600"
        }
      })
    );

    return json(result);

  } catch (error) {
    return json({
      success: false,
      error: error.message || "Fixture matching failed."
    }, 500);
  }
}
