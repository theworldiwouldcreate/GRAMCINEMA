"use strict";

const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ==========================================
// CONSTANTS & CONFIGURATION
// ==========================================
const PROVIDER_NAME = "GramCinema";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const TMDB_KEY = process.env.TMDB_API_KEY || "307b7b8ef035c6aa336900aef4e203bd";
const HH_API = "https://tga-hd.api.hashhackers.com";
const REFERER = "https://bollywood.eu.org/";
const MAX_LINKS = 6;

const AUDIO = [
  [/ddp.?51.*truehd.*71|truehd.*71.*ddp.?51/i, "DDP 5.1 + TrueHD 7.1"],
  [/ddp.?51.*ddp.?71|ddp.?71.*ddp.?51/i, "DDP 5.1 + DDP 7.1"],
  [/ddp.?51.*aac.?71|aac.?71.*ddp.?51/i, "DDP 5.1 + AAC 7.1"],
  [/ddp.?51/i, "DDP 5.1"],
  [/truehd/i, "TrueHD 7.1"],
  [/aac.*71|71.*aac/i, "AAC 7.1"],
  [/aac/i, "AAC 5.1"],
];

// ==========================================
// IN-MEMORY SERVER CACHE (WITH TTL & LIMIT)
// ==========================================
const CACHE_TTL_MS = 1000 * 60 * 30; // 30 minutes
const MAX_CACHE_ENTRIES = 500;
const streamCache = new Map();
const idMapCache = new Map();

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(map, key, data, ttl = CACHE_TTL_MS) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, { data, expiresAt: Date.now() + ttl });
}

// ==========================================
// CONFIG ENCODING / DECODING
// ==========================================
function cleanToken(raw) {
  return String(raw || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
}

function decodeConfig(configStr) {
  if (!configStr) return null;
  try {
    const normalized = configStr.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(normalized, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return {
      token: cleanToken(parsed.token),
      enable2160p: parsed.enable2160p !== false,
      enable1080p: parsed.enable1080p !== false,
      enable720p: parsed.enable720p === true,
    };
  } catch {
    return null;
  }
}

// ==========================================
// HTTP & SCRAPER HELPERS
// ==========================================
async function httpGetJsonWithStatus(url, options) {
  try {
    const res = await fetch(url, options || {});
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, networkError: err.message };
  }
}

async function httpGetJson(url, options) {
  const res = await httpGetJsonWithStatus(url, options);
  return res.ok ? res.data : null;
}

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return "";
  const units = ["Bytes", "KB", "MB", "GB", "TB"];
  const exp = Math.floor(Math.log(bytes) / Math.log(1024));
  return parseFloat((bytes / Math.pow(1024, exp)).toFixed(2)) + " " + units[exp];
}

function resolveQuality(text) {
  if (/2160p|4k|uhd/i.test(text)) return "2160P";
  if (/1080p/i.test(text)) return "1080P";
  if (/720p/i.test(text)) return "720P";
  if (/480p/i.test(text)) return "480P";
  return "1080P";
}

function normalizeForMatch(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[._-]+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreFileMatch(fileName, metadata, mediaType, season, episode) {
  const normFile = ` ${normalizeForMatch(fileName)} `;
  const normTitle = normalizeForMatch(metadata && metadata.title);
  const year = String((metadata && metadata.year) || "").trim();

  if (!normTitle) return 0;

  const titleWords = normTitle.split(" ").filter((w) => w.length > 1);
  const effectiveWords = titleWords.length > 0 ? titleWords : normTitle.split(" ").filter(Boolean);

  let matchedWords = 0;
  for (const word of effectiveWords) {
    if (normFile.includes(` ${word} `)) matchedWords += 1;
  }

  const wordRatio = effectiveWords.length > 0 ? matchedWords / effectiveWords.length : 0;
  let score = wordRatio * 100;

  if (normFile.includes(` ${normTitle} `)) score += 35;

  if (year) {
    if (normFile.includes(` ${year} `)) {
      score += 25;
    } else {
      const yearsInFile = normFile.match(/\b(19\d\d|20\d\d)\b/g) || [];
      if (yearsInFile.length > 0 && !yearsInFile.includes(year)) {
        score -= 45;
      }
    }
  }

  // Match S01E07, S01 E07, S1E7, 1x07, or Episode 07
  if (mediaType === "tv" && season != null && episode != null) {
    const sPad = String(season).padStart(2, "0");
    const ePad = String(episode).padStart(2, "0");
    const sRaw = String(Number(season));
    const eRaw = String(Number(episode));

    const exactSePatterns = [
      new RegExp(`\\bs0?${sRaw}\\s*e0?${eRaw}\\b`, "i"), // S01E07, S01 E07, S1E7
      new RegExp(`\\b${sRaw}x0?${eRaw}\\b`, "i"),        // 1x07, 1x7
      new RegExp(`\\bseason\\s*0?${sRaw}\\b.*\\b(?:ep|episode)\\s*0?${eRaw}\\b`, "i"),
    ];

    const anyOtherEpisodePattern = /\bs\d{1,2}\s*e\d{1,2}\b|\b\d{1,2}x\d{1,2}\b/i;

    if (exactSePatterns.some((rx) => rx.test(normFile))) {
      score += 45;
    } else if (anyOtherEpisodePattern.test(normFile)) {
      score -= 60; // Strongly penalize wrong episode of the same show
    } else if (new RegExp(`\\b(?:ep|episode|e)\\s*${ePad}\\b`, "i").test(normFile)) {
      score += 20;
    }
  }

  return score;
}

function selectRelevantFiles(fileEntries, metadata, mediaType, season, episode) {
  const videoFiles = fileEntries.filter(
    (f) => f && f.file_name && /\.(mkv|mp4|avi|webm)$/i.test(f.file_name.trim())
  );
  if (videoFiles.length === 0) return [];

  const scored = videoFiles
    .map((file) => ({
      file,
      score: scoreFileMatch(file.file_name, metadata, mediaType, season, episode),
    }))
    .sort((a, b) => b.score - a.score);

  // For TV episodes, avoid returning completely wrong episodes
  if (mediaType === "tv") {
    const validEpMatches = scored.filter((item) => item.score >= 40);
    if (validEpMatches.length > 0) {
      return validEpMatches.slice(0, MAX_LINKS).map((i) => i.file);
    }
    return [];
  }

  const strongMatches = scored.filter((item) => item.score >= 55);
  if (strongMatches.length > 0) return strongMatches.slice(0, MAX_LINKS).map((i) => i.file);

  const decentMatches = scored.filter((item) => item.score >= 30);
  if (decentMatches.length > 0) return decentMatches.slice(0, MAX_LINKS).map((i) => i.file);

  return scored.slice(0, MAX_LINKS).map((i) => i.file);
}

function buildStreamResult(rawFilename, streamUrl, sizeLabel) {
  let combined;
  try {
    combined = (String(rawFilename || "") + " " + decodeURIComponent(streamUrl)).toLowerCase();
  } catch {
    combined = (String(rawFilename || "") + " " + streamUrl).toLowerCase();
  }

  const quality = resolveQuality(combined);

  const langParts = [];
  if (/\b(?:english|eng)\b/.test(combined)) langParts.push("English");
  if (/\bhindi\b/.test(combined)) langParts.push("Hindi");
  if (/\btamil\b/.test(combined)) langParts.push("Tamil");
  if (/\btelugu\b/.test(combined)) langParts.push("Telugu");

  let source = "WEB-DL";
  if (/\bremux\b/.test(combined)) source = "Blu-ray";
  else if (/\bblu[-\s]?ray\b/.test(combined)) source = "Blu-ray";
  else if (/\b(?:webrip|hdrip)\b/.test(combined)) source = "WEB-Rip";

  const cdnMatch = streamUrl.match(/cdn(\d+)/i);
  const cdnLabel = cdnMatch ? "CDN" + cdnMatch[1] : streamUrl.includes("tga-hd") ? "TGA-CDN" : "CDN1";

  let hdrTag = "";
  if (/\b(?:hdr10\+|hdr10p)\b/.test(combined)) hdrTag = "HDR10+";
  else if (/\bhdr10\b/.test(combined)) hdrTag = "HDR10";
  else if (/\bhdr\b/.test(combined)) hdrTag = "HDR";
  else if (/\bsdr\b/.test(combined)) hdrTag = "SDR";

  const bit10Tag = /\b10bit\b/.test(combined) ? "10Bit" : "";
  const dvTag = /\b(?:dv|dolby\s*vision)\b/.test(combined) ? "DV" : "";
  const isRemux = /\bremux\b/.test(combined);
  const isImax = /\bimax\b/.test(combined);
  const codec = /\b(?:hevc|x265|265)\b/.test(combined) || quality === "2160P" ? "H.265" : "H.264";

  let audio = "DDP 5.1";
  for (let i = 0; i < AUDIO.length; i++) {
    if (AUDIO[i][0].test(combined)) {
      audio = AUDIO[i][1];
      break;
    }
  }
  if (/\batmos\b/.test(combined)) audio += " Atmos";

  const mainTitle = [PROVIDER_NAME, quality, sizeLabel].filter(Boolean).join(" • ");
  const line1 = langParts.join(" • ");
  const line2 = [source, isRemux && "REMUX", isImax && "IMAX", cdnLabel].filter(Boolean).join(" • ");
  const line3 = [bit10Tag, dvTag, hdrTag, codec, audio].filter(Boolean).join(" • ");
  const metaBlock = [line1, line2, line3].filter(Boolean).join("\n");

  const cleanUrl = streamUrl.replace(/ /g, "%20");

  return {
    name: mainTitle,
    title: `${metaBlock}\n📁 ${rawFilename}`,
    url: cleanUrl,
    quality,
    size: sizeLabel,
    filename: rawFilename,
    metaBlock,
    behaviorHints: {
      notWebReady: true,
      filename: rawFilename,
      proxyHeaders: {
        request: {
          Referer: REFERER,
          Origin: "https://bollywood.eu.org",
        },
      },
    },
  };
}

function sortStreamsByResolution(streams) {
  const weight = (q) => {
    const v = (q || "").toUpperCase();
    if (v === "2160P" || v === "4K") return 4;
    if (v === "1080P") return 3;
    if (v === "720P") return 2;
    return 1;
  };
  return streams.slice().sort((a, b) => weight(b.quality) - weight(a.quality));
}

function deduplicateByUrl(streams) {
  const seen = new Set();
  return streams.filter((s) => s.url && !seen.has(s.url) && seen.add(s.url));
}

function applyResolutionFilter(streams, settings) {
  return streams.filter((s) => {
    const q = (s.quality || "").toUpperCase();
    if (q === "2160P" && !settings.enable2160p) return false;
    if (q === "1080P" && !settings.enable1080p) return false;
    if (q === "720P" && !settings.enable720p) return false;
    return true;
  });
}

async function resolveToTmdbId(rawId, mediaType) {
  const str = String(rawId || "").trim();
  if (str.startsWith("tmdb:")) return str.replace("tmdb:", "");
  if (/^\d+$/.test(str)) return str;

  if (str.startsWith("tt")) {
    const cacheKey = `${mediaType}:${str}`;
    const cached = getCached(idMapCache, cacheKey);
    if (cached) return cached;

    const data = await httpGetJson(
      `${TMDB_BASE_URL}/find/${encodeURIComponent(str)}?api_key=${TMDB_KEY}&external_source=imdb_id`
    );
    if (!data) return null;

    const list = mediaType === "tv" ? data.tv_results : data.movie_results;
    if (list && list.length > 0 && list[0].id) {
      const tmdbId = String(list[0].id);
      setCached(idMapCache, cacheKey, tmdbId, 1000 * 60 * 60 * 24);
      return tmdbId;
    }
  }
  return null;
}

async function fetchTmdbMetadata(tmdbId, mediaType) {
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const data = await httpGetJson(
    `${TMDB_BASE_URL}/${endpoint}/${tmdbId}?api_key=${TMDB_KEY}&language=en-US`
  );
  if (!data) return null;
  return {
    title: mediaType === "tv" ? data.name : data.title,
    year: (data.release_date || data.first_air_date || "").slice(0, 4),
    poster: data.poster_path ? `https://image.tmdb.org/t/p/w342${data.poster_path}` : null,
  };
}

async function resolveStreamLinks(candidates, requestHeaders) {
  const settled = await Promise.allSettled(
    candidates.map(async (file) => {
      const linkData = await httpGetJson(
        `${HH_API}/genLink?type=mix_media&id=${file.id}`,
        { headers: requestHeaders }
      );
      if (!linkData || !linkData.success || !linkData.url) return null;
      return buildStreamResult(
        file.file_name,
        linkData.url,
        formatFileSize(parseInt(file.file_size, 10))
      );
    })
  );

  return settled
    .filter((r) => r.status === "fulfilled" && r.value !== null)
    .map((r) => r.value);
}

// ==========================================
// MULTI-QUERY SEARCH CORE
// ==========================================
function buildSearchQueries(metadata, mediaType, season, episode) {
  const queries = [];
  const cleanTitle = metadata.title.replace(/[:\-–—]/g, " ").replace(/\s+/g, " ").trim();

  if (mediaType === "tv") {
    const s = String(season).padStart(2, "0");
    const e = String(episode).padStart(2, "0");
    queries.push(`${cleanTitle} S${s}E${e}`);
    queries.push(`${cleanTitle} ${metadata.year} S${s}E${e}`.trim());
    queries.push(`${cleanTitle} S${s} E${e}`);
    queries.push(`${cleanTitle} S${s}`);
    queries.push(`${cleanTitle}`);
  } else {
    queries.push(`${cleanTitle} ${metadata.year}`.trim());
    queries.push(`${cleanTitle}`);
  }

  return [...new Set(queries)];
}

async function fetchStreamsCore({ tmdbId, mediaType, season, episode, token, forceRefresh = false }) {
  const normalizedToken = cleanToken(token);
  if (!normalizedToken) {
    return { streams: [], cached: false, error: "Missing GramCinema cookie/token" };
  }

  const cacheKey = `${mediaType}:${tmdbId}:${season || 0}:${episode || 0}`;
  if (!forceRefresh) {
    const cachedStreams = getCached(streamCache, cacheKey);
    if (cachedStreams) {
      return { streams: cachedStreams, cached: true };
    }
  }

  const metadata = await fetchTmdbMetadata(tmdbId, mediaType);
  if (!metadata || !metadata.title) {
    return { streams: [], cached: false, error: "TMDB metadata not found" };
  }

  const requestHeaders = {
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0.1 Mobile/15E148 Safari/604.1",
    Accept: "*/*",
    Authorization: `Bearer ${normalizedToken}`,
    Origin: "https://bollywood.eu.org",
    Referer: REFERER,
  };

  const queries = buildSearchQueries(metadata, mediaType, season, episode);
  let candidates = [];
  let lastHttpStatus = 200;

  for (const q of queries) {
    const searchRes = await httpGetJsonWithStatus(
      `${HH_API}/mix_media_files/search?q=${encodeURIComponent(q)}&page=1`,
      { headers: requestHeaders }
    );

    if (!searchRes.ok) {
      lastHttpStatus = searchRes.status;
      if (searchRes.status === 401 || searchRes.status === 403) {
        return {
          streams: [],
          cached: false,
          error: `Token rejected by GramCinema API (HTTP ${searchRes.status}). Check your cookie/token.`,
        };
      }
      continue;
    }

    const files = (searchRes.data && searchRes.data.files) || [];
    if (files.length > 0) {
      const matched = selectRelevantFiles(files, metadata, mediaType, season, episode);
      if (matched.length > 0) {
        candidates = matched;
        break;
      }
    }
  }

  if (candidates.length === 0) {
    return {
      streams: [],
      cached: false,
      metadata,
      error:
        lastHttpStatus !== 200
          ? `Upstream API error (HTTP ${lastHttpStatus})`
          : `No matching files found on GramCinema for "${metadata.title}"`,
    };
  }

  const rawStreams = await resolveStreamLinks(candidates, requestHeaders);
  const sortedStreams = deduplicateByUrl(sortStreamsByResolution(rawStreams));

  if (sortedStreams.length > 0) {
    setCached(streamCache, cacheKey, sortedStreams);
  }

  return {
    streams: sortedStreams,
    cached: false,
    metadata,
    error: sortedStreams.length === 0 ? "Found files, but genLink failed to generate playable URLs." : null,
  };
}

// ==========================================
// MANIFEST BUILDER
// ==========================================
function buildManifest(configured) {
  return {
    id: "org.gramcinema.addon",
    version: "1.2.1",
    name: configured ? "GRAM • Configured" : "GRAM • Setup Required",
    description: "GramCinema • Up-to 4K • Movie & TV Streams for Stremio & Nuvio",
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb:"],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !configured,
    },
  };
}

// ==========================================
// STREMIO / NUVIO ROUTES
// ==========================================
app.get("/manifest.json", (req, res) => {
  res.json(buildManifest(false));
});

app.get("/:config/manifest.json", (req, res) => {
  const cfg = decodeConfig(req.params.config);
  res.json(buildManifest(Boolean(cfg && cfg.token)));
});

app.get(["/configure", "/:config/configure"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/:config/stream/:type/:id.json", async (req, res) => {
  try {
    const cfg = decodeConfig(req.params.config);
    if (!cfg || !cfg.token) {
      return res.json({ streams: [] });
    }

    const stremioType = req.params.type;
    const rawId = decodeURIComponent(req.params.id);
    const parts = rawId.split(":");

    let baseId = parts[0];
    let season = null;
    let episode = null;

    if (parts[0] === "tmdb" && parts.length >= 2) {
      baseId = `tmdb:${parts[1]}`;
      if (stremioType === "series") {
        season = parts[2];
        episode = parts[3];
      }
    } else if (stremioType === "series") {
      season = parts[1];
      episode = parts[2];
    }

    const mediaType = stremioType === "series" ? "tv" : "movie";
    if (mediaType === "tv" && (season == null || episode == null)) {
      return res.json({ streams: [] });
    }

    const tmdbId = await resolveToTmdbId(baseId, mediaType);
    if (!tmdbId) {
      return res.json({ streams: [] });
    }

    const result = await fetchStreamsCore({
      tmdbId,
      mediaType,
      season,
      episode,
      token: cfg.token,
    });

    const filtered = applyResolutionFilter(result.streams, cfg);
    res.json({ streams: filtered });
  } catch {
    res.json({ streams: [] });
  }
});

// ==========================================
// SIDE-PAGE SEARCH & PRE-CACHE API ROUTES
// ==========================================
app.get("/api/tmdb/search", async (req, res) => {
  const query = String(req.query.q || "").trim();
  const type = req.query.type === "tv" ? "tv" : "movie";
  if (!query) return res.json({ results: [] });

  const data = await httpGetJson(
    `${TMDB_BASE_URL}/search/${type}?api_key=${TMDB_KEY}&language=en-US&query=${encodeURIComponent(query)}&page=1`
  );

  if (!data || !Array.isArray(data.results)) {
    return res.json({ results: [] });
  }

  const results = data.results.slice(0, 12).map((item) => ({
    id: item.id,
    title: type === "tv" ? item.name : item.title,
    year: (item.release_date || item.first_air_date || "").slice(0, 4),
    poster: item.poster_path ? `https://image.tmdb.org/t/p/w200${item.poster_path}` : null,
    overview: item.overview || "",
    mediaType: type,
  }));

  res.json({ results });
});

app.post("/api/cache/fetch", async (req, res) => {
  const { tmdbId, mediaType, season, episode, token, forceRefresh } = req.body || {};
  if (!tmdbId || !token) {
    return res.status(400).json({ error: "TMDB ID and GramCinema Cookie/Token are required." });
  }

  const normalizedType = mediaType === "tv" ? "tv" : "movie";
  const result = await fetchStreamsCore({
    tmdbId: String(tmdbId),
    mediaType: normalizedType,
    season: normalizedType === "tv" ? Number(season || 1) : null,
    episode: normalizedType === "tv" ? Number(episode || 1) : null,
    token: cleanToken(token),
    forceRefresh: Boolean(forceRefresh),
  });

  res.json({
    cached: result.cached,
    cacheCount: streamCache.size,
    streams: result.streams,
    error: result.error || null,
  });
});

app.get("/api/cache/stats", (req, res) => {
  res.json({
    entries: streamCache.size,
    maxEntries: MAX_CACHE_ENTRIES,
    ttlMinutes: CACHE_TTL_MS / 60000,
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", cachedStreams: streamCache.size });
});

app.listen(PORT, () => {
  console.log(`GramCinema Addon running on port ${PORT}`);
});
