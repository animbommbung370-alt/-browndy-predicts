
import { requirePremium } from "./premium.js";

const corsHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

function cleanText(value, max = 1200) {
  if (typeof value !== "string") return "";
  return value.slice(0, max);
}

function getPrediction(source) {
  if (!source || typeof source !== "object") return null;
  return source.prediction && typeof source.prediction === "object"
    ? source.prediction
    : source;
}

function parseJSON(text) {
  if (!text || typeof text !== "string") {
    throw new Error("The analyst returned an empty response.");
  }

  const cleaned = text
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error("The analyst response was not valid JSON.");
  }

  return JSON.parse(cleaned.slice(start, end + 1));
}

function normalizeVerdict(data) {
  const fields = [
    "correctScore",
    "result",
    "doubleChance",
    "overUnder25",
    "btts",
    "confidence",
    "agreementLevel",
    "reasoning"
  ];

  const verdict = {};

  for (const field of fields) {
    verdict[field] = cleanText(data?.[field], 1200);
  }

  verdict.limitations = Array.isArray(data?.limitations)
    ? data.limitations
        .filter(item => typeof item === "string")
        .slice(0, 8)
        .map(item => item.slice(0, 300))
    : [];

  return verdict;
}

function sourceStatus(input) {
  return {
    statistics: Boolean(input.statistical),
    gemini: Boolean(input.gemini),
    groq: Boolean(input.groq),
    research: Boolean(
      input.research &&
      (
        input.research.research ||
        input.research.sections ||
        input.research.fixture ||
        input.research.statistics
      )
    )
  };
}

function buildPrompt(match, sources, statuses) {
  return `
You are the final independent analyst for Browndy Predicts.

Your job is to compare the supplied football prediction systems and available research.
Do not pretend that missing systems succeeded. Do not invent statistics, injuries,
lineups, form, head-to-head records, or research findings.

MATCH:
${JSON.stringify(match)}

STATISTICAL MODEL:
${JSON.stringify(sources.statistical)}

GEMINI:
${JSON.stringify(sources.gemini)}

GROQ:
${JSON.stringify(sources.groq)}

DEEP RESEARCH:
${JSON.stringify(sources.research)}

SYSTEM AVAILABILITY:
${JSON.stringify(statuses)}

IMPORTANT RULES:
1. Use only the supplied evidence.
2. Compare disagreements between the systems.
3. Give one final selection for each market.
4. Do not automatically choose a draw or 1-1 score.
5. The correct score must be consistent with the match result and goal markets.
6. If evidence is weak or missing, say "Insufficient data" for the affected market.
7. Confidence means your assessment of the evidence, not a guaranteed chance of winning.
8. Agreement level describes how closely the available systems agree. It is NOT a probability.
9. Never claim all four systems agreed if some systems failed or were unavailable.
10. Explain important disagreements and limitations honestly.
11. Do not claim Deep Research was completed unless research data was supplied.
12. Do not promise a winning bet.

Return ONLY valid JSON using these exact fields:
{
  "correctScore": "example: 2-1 or Insufficient data",
  "result": "Home Win, Draw, Away Win, or Insufficient data",
  "doubleChance": "1X, X2, 12, or Insufficient data",
  "overUnder25": "Over 2.5, Under 2.5, or Insufficient data",
  "btts": "Yes, No, or Insufficient data",
  "confidence": "Low, Medium, or High",
  "agreementLevel": "Low, Moderate, or High",
  "reasoning": "A short explanation of the final decision",
  "limitations": ["Any missing information or important disagreement"]
}
`;
}

async function callGemini(apiKey, prompt) {
  const models = [
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite"
  ];

  let lastError = "Gemini analysis failed.";

  for (const model of models) {
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: prompt }]
            }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 900,
              responseMimeType: "application/json"
            }
          }),
          signal: AbortSignal.timeout(25000)
        }
      );

      const data = await response.json();

      if (!response.ok) {
        lastError = data?.error?.message || `Gemini returned ${response.status}.`;
        continue;
      }

      const text = data?.candidates?.[0]?.content?.parts
        ?.map(part => part.text || "")
        .join("");

      return {
        provider: "Google Gemini",
        model,
        verdict: normalizeVerdict(parseJSON(text))
      };
    } catch (error) {
      lastError = error.message || lastError;
    }
  }

  throw new Error(lastError);
}

async function callGroq(apiKey, prompt) {
  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages: [
          {
            role: "system",
            content: "You are the final football analyst. Return only valid JSON."
          },
          {
            role: "user",
            content: prompt
          }
        ],
        response_format: { type: "json_object" },
        temperature: 0.2,
        max_completion_tokens: 900
      }),
      signal: AbortSignal.timeout(25000)
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error?.message || `Groq returned ${response.status}.`
    );
  }

  const text = data?.choices?.[0]?.message?.content || "";

  return {
    provider: "Groq",
    model: "openai/gpt-oss-20b",
    verdict: normalizeVerdict(parseJSON(text))
  };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }

  if (request.method !== "POST") {
    return reply({
      success: false,
      error: "Method not allowed."
    }, 405);
  }

  const premium = await requirePremium(request, env);

  if (!premium.allowed) {
    return reply({
      success: false,
      error: premium.error
    }, premium.status || 403);
  }

  try {
    const input = await request.json();

    const home = cleanText(input.home || input.match?.home, 100);
    const away = cleanText(input.away || input.match?.away, 100);

    if (!home || !away || home.toLowerCase() === away.toLowerCase()) {
      return reply({
        success: false,
        error: "Please provide two different team names."
      }, 400);
    }

    const match = {
      home,
      away,
      competition: cleanText(input.competition || input.match?.competition, 120),
      date: cleanText(input.date || input.match?.date, 40)
    };

    const sources = {
      statistical: getPrediction(input.statistical),
      gemini: getPrediction(input.gemini),
      groq: getPrediction(input.groq),
      research: input.research || null
    };

    const statuses = sourceStatus(input);

    if (
      !sources.statistical &&
      !sources.gemini &&
      !sources.groq &&
      !sources.research
    ) {
      return reply({
        success: false,
        error: "No prediction or research data was supplied."
      }, 400);
    }

    const prompt = buildPrompt(match, sources, statuses);

    let analyst;
    let analystError = "";

    if (env.GEMINI_API_KEY) {
      try {
        analyst = await callGemini(env.GEMINI_API_KEY, prompt);
      } catch (error) {
        analystError = error.message || "Gemini final analysis failed.";
      }
    }

    if (!analyst && env.GROQ_API_KEY) {
      try {
        analyst = await callGroq(env.GROQ_API_KEY, prompt);
      } catch (error) {
        analystError = error.message || "Groq final analysis failed.";
      }
    }

    if (!analyst) {
      return reply({
        success: false,
        error: "The final analyst is temporarily unavailable.",
        details: analystError || "No final analyst API key is configured.",
        systems: statuses
      }, 503);
    }

    const failedSystems = [];

    for (const [name, available] of Object.entries(statuses)) {
      if (!available) failedSystems.push(name);
    }

    return reply({
      success: true,
      match,
      provider: analyst.provider,
      model: analyst.model,
      verdict: analyst.verdict,
      systems: statuses,
      failedSystems,
      partial: failedSystems.length > 0,
      completedAt: new Date().toISOString()
    });

  } catch (error) {
    console.error("Final Verdict error:", error);

    return reply({
      success: false,
      error: "Unable to generate the final verdict.",
      details: error.message || "Unexpected server error."
    }, 500);
  }
}
