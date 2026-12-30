const express = require("express");
const sharp = require("sharp");

const app = express();
app.set("trust proxy", 1);

const PORT = process.env.PORT || 7000;
const ADDON_BASE = "https://temp-moctale-addon.onrender.com";
const KITSU_BASE = "https://anime-kitsu.strem.fun";
const UPSTREAM_META_BASE = (process.env.UPSTREAM_META_URL || "")
    .trim()
    .replace(/^stremio:\/\//i, "https://")
    .replace(/\/manifest\.json$/i, "")
    .replace(/\/+$/, "");

const TITLE_ALIASES = { "punjab 95": "Satluj" };
const SEGMENTS = [
    { key: "skip",       name: "Skip",       color: "#f46b78", rx: /Skip:\s*(\d+(?:\.\d+)?)%/i },
    { key: "timepass",   name: "Timepass",   color: "#f5b83d", rx: /Timepass:\s*(\d+(?:\.\d+)?)%/i },
    { key: "goForIt",    name: "Go for it",  color: "#5cd68d", rx: /Go\s*For\s*It:\s*(\d+(?:\.\d+)?)%/i },
    { key: "perfection", name: "Perfection", color: "#a855f7", rx: /Perfection:\s*(\d+(?:\.\d+)?)%/i }
];

const ratingCache = new Map();

app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    next();
});

app.get("/manifest.json", (req, res) => {
    res.json({
        id: "community.moctale.logo.meter",
        version: "1.6.1",
        name: "Moctale Logo Meter",
        description: "Overlays a Moctale Meter arc below logos (wide on TV/PC, compact large card on phones) with clickable Moctale links.",
        resources: ["meta"],
        types: ["movie", "series", "anime", "Anime.Series", "Anime.Movie"],
        idPrefixes: ["tt", "kitsu:", "mal:", "anilist:", "anidb:", "tmdb:", "tvdb:", "imdb:"],
        catalogs: []
    });
});

function isDesktopOrTvUa(ua) {
    return /windows|macintosh|x11|cros|electron|aft[a-z0-9]+|amazon|fire\s*tv|fire\s*os|android\s*tv|google\s*tv|smart\s*tv|shield|mibox|bravia|chromecast|\btv\b/i.test(ua);
}

// Logo endpoint: strictly triggers phone 2x2 card for Stremio Android Mobile (ktor-client) / mobile browsers
function isPhoneLogoClient(req) {
    const mode = String(req.query.mode || "").toLowerCase();
    if (mode === "phone") return true;
    if (mode === "tv" || mode === "desktop") return false;

    const ua = String(req.get("user-agent") || "");
    if (!ua || isDesktopOrTvUa(ua)) return false;
    return /ktor-client|android|mobile|iphone|ipad|ios/i.test(ua);
}

// Meta endpoint: native Stremio mobile sends blank UA (""); desktop/PC always sends Mozilla/5.0 (Windows...)
function isMobileMetaClient(req) {
    const mode = String(req.query.mode || "").toLowerCase();
    if (mode === "phone") return true;
    if (mode === "tv" || mode === "desktop") return false;

    const ua = String(req.get("user-agent") || "").trim();
    if (!ua) return true;
    if (isDesktopOrTvUa(ua)) return false;
    return /ktor-client|android|mobile|iphone|ipad|ios/i.test(ua);
}

function normalizeTitle(str) {
    return (str || "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function cleanTitleForSearch(str) {
    return (str || "")
        .replace(/\s*[-–—]\s*[^-–—]+[-–—]?\s*$/, "")
        .replace(/\s*:?\s*((the\s+)?final\s+season|season\s*\d+|\d+(st|nd|rd|th)\s+season|(part|cour)\s*\d+).*$/i, "")
        .replace(/[;:!?'"’`~()[\]{}]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function formatPct(val) {
    return val > 0 && val < 1 ? "<1%" : `${Math.round(val)}%`;
}

function escapeXml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function estimateTextWidth(str, fontSize, isBold = false) {
    let w = 0;
    for (const ch of String(str || "")) {
        if ("ilI.,:;'|! ".includes(ch)) w += 0.31;
        else if ("rtfj()[]•".includes(ch)) w += 0.39;
        else if ("mwMW".includes(ch)) w += 0.84;
        else if (ch === "%") w += 0.88;
        else if (/[A-Z]/.test(ch)) w += 0.64;
        else if (/[0-9]/.test(ch)) w += 0.58;
        else w += 0.52;
    }
    return w * fontSize * (isBold ? 1.06 : 1.0);
}

function isBadMeta(meta) {
    if (!meta || typeof meta !== "object") return true;
    const name = String(meta.name || "").trim();
    const desc = String(meta.description || "").trim();
    if (!name) return true;
    if (/^[❌✖⚠]|aiometadata/i.test(name)) return true;
    if (/^403(\s*[-–]\s*forbidden)?$/i.test(desc) || /^failed to fetch/i.test(desc)) return true;
    return false;
}

function extractImdbId(rawId, meta) {
    const fromId = String(rawId || "").match(/(tt\d+)/);
    if (fromId) return fromId[1];
    if (meta && meta.imdb_id) {
        const m = String(meta.imdb_id).match(/(tt\d+)/);
        if (m) return m[1];
    }
    if (meta && Array.isArray(meta.links)) {
        for (const l of meta.links) {
            const m = String(l.url || "").match(/imdb\.com\/title\/(tt\d+)/i);
            if (m) return m[1];
        }
    }
    return "";
}

async function fetchJson(url, options = {}, timeoutMs = 5000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            ...(options.headers || {})
        };
        const r = await fetch(url, { ...options, headers, signal: ctrl.signal });
        if (!r.ok) return null;
        return await r.json();
    } catch (_) {
        return null;
    } finally {
        clearTimeout(t);
    }
}

async function fetchUpstreamMeta(type, id) {
    const encType = encodeURIComponent(type);
    const encId = encodeURIComponent(id).replace(/%3A/gi, ":");
    const isMovie = String(type).toLowerCase().includes("movie");
    const urls = [];

    if (/^(imdb:)?tt\d+/.test(id)) {
        const tt = id.match(/(tt\d+)/)[1];
        urls.push({ src: "cinemeta", url: `https://v3-cinemeta.strem.io/meta/${isMovie ? "movie" : "series"}/${tt}.json` });
    } else if (id.startsWith("kitsu:")) {
        urls.push({ src: "kitsu", url: `${KITSU_BASE}/meta/${encType}/${encId}.json` });
        if (type !== "anime") urls.push({ src: "kitsu", url: `${KITSU_BASE}/meta/anime/${encId}.json` });
        if (type !== "series") urls.push({ src: "kitsu", url: `${KITSU_BASE}/meta/series/${encId}.json` });
    }

    if (UPSTREAM_META_BASE) {
        urls.push({ src: "upstream", url: `${UPSTREAM_META_BASE}/meta/${encType}/${encId}.json` });
    }

    for (const item of urls) {
        const data = await fetchJson(item.url, {}, 4500);
        if (data && !isBadMeta(data.meta)) return { data, src: item.src };
    }
    return null;
}

async function fetchStreamsById(type, id, tryBoth = false) {
    const enc = encodeURIComponent(id).replace(/%3A/gi, ":");
    const sEps = [`${ADDON_BASE}/stream/series/${enc}:1:1.json`, `${ADDON_BASE}/stream/series/${enc}.json`];
    const mEps = [`${ADDON_BASE}/stream/movie/${enc}.json`];
    let eps = type === "series" ? sEps : mEps;
    if (tryBoth) eps = type === "series" ? [...sEps, ...mEps] : [...mEps, ...sEps];

    for (const ep of eps) {
        const d = await fetchJson(ep, {}, 5500);
        if (d && d.streams && d.streams.length > 0) return d.streams;
    }
    return [];
}

async function findImdbViaCinemeta(title, type) {
    const q = cleanTitleForSearch(title);
    if (!q || q.length < 2) return null;
    const d = await fetchJson(`https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(q)}.json`);
    const metas = (d && d.metas) || [];
    const normQ = normalizeTitle(q);
    const exact = metas.find(m => normalizeTitle(m.name) === normQ && /^tt\d+$/.test(m.id || ""));
    if (exact) return exact.id;
    const starts = metas.find(m => normalizeTitle(m.name).startsWith(normQ) && /^tt\d+$/.test(m.id || ""));
    return starts ? starts.id : null;
}

async function getAniListEnglishTitle(title) {
    const q = cleanTitleForSearch(title);
    if (!q) return "";
    const d = await fetchJson("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
            query: "query ($s: String) { Media(search: $s, type: ANIME) { title { english } } }",
            variables: { s: q }
        })
    });
    return (d?.data?.Media?.title?.english || "").trim();
}

async function searchMoctale(titles, prefType, year) {
    const tried = new Set();
    for (const raw of titles) {
        if (!raw) continue;
        const cleaned = cleanTitleForSearch(raw);
        const candidates = [raw.trim(), cleaned];
        const alias = TITLE_ALIASES[normalizeTitle(raw)];
        if (alias) candidates.unshift(alias);
        const base = raw.split(/[:\-–—(]/)[0].trim();
        if (base && base.length >= 2) candidates.push(base);

        for (const q of candidates) {
            const normQ = normalizeTitle(q);
            if (!normQ || tried.has(normQ)) continue;
            tried.add(normQ);
            const d = await fetchJson(`${ADDON_BASE}/catalog/movie/moctale_search.json?search=${encodeURIComponent(q)}`);
            const metas = (d && d.metas) || [];
            const exacts = metas.filter(m => {
                const n = normalizeTitle(m.name);
                const nb = normalizeTitle((m.name || "").split(/[:\-–—(]/)[0]);
                return n === normQ || (nb === normQ && normQ.length >= 3);
            });
            if (exacts.length === 0) continue;
            const matchYear = m => year && (String(m.year || m.releaseInfo || "").includes(year) || String(m.id || "").endsWith(`-${year}`));
            const pick = exacts.find(m => m.type === prefType && matchYear(m))
                || exacts.find(matchYear)
                || exacts.find(m => m.type === prefType)
                || exacts[0];
            return { id: pick.id, type: pick.type || prefType };
        }
    }
    return null;
}

async function getMoctaleRating(type, rawId, imdbId, title, year) {
    const key = `${type}:${rawId}:${imdbId}`;
    const cached = ratingCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;

    const lookupType = String(type || "").toLowerCase().includes("movie") ? "movie" : "series";
    const isAnime = String(type || "").toLowerCase().includes("anime") || !rawId.startsWith("tt");
    let streams = [];
    let englishTitle = "";

    if (imdbId && /^tt\d+$/.test(imdbId)) {
        streams = await fetchStreamsById(lookupType, imdbId, isAnime);
    }

    if (streams.length === 0 && title) {
        let cmImdb = await findImdbViaCinemeta(title, lookupType);
        if (!cmImdb) {
            englishTitle = await getAniListEnglishTitle(title);
            if (englishTitle) cmImdb = await findImdbViaCinemeta(englishTitle, lookupType);
        }
        if (cmImdb && cmImdb !== imdbId) {
            streams = await fetchStreamsById(lookupType, cmImdb, true);
        }
    }

    if (streams.length === 0 && title) {
        const searchTitles = englishTitle ? [englishTitle, title] : [title];
        const found = await searchMoctale(searchTitles, lookupType, year);
        if (found) streams = await fetchStreamsById(found.type, found.id, true);
    }

    let url = "https://www.moctale.in/explore";
    for (const s of streams) {
        if (s.externalUrl && s.externalUrl.includes("moctale.in")) {
            url = s.externalUrl;
            break;
        }
    }

    const meterStream = streams.find(s => /meter|interest/i.test(s.name || "")) || streams[0];
    const desc = meterStream ? (meterStream.description || "") : "";
    const voteMatch = desc.match(/([\d.,]+[kKmM]?\s*votes?)/i);
    const votes = voteMatch ? voteMatch[1] : "";

    const breakdown = [];
    for (const seg of SEGMENTS) {
        const m = desc.match(seg.rx);
        if (m) breakdown.push({ ...seg, val: parseFloat(m[1]), text: formatPct(parseFloat(m[1])) });
    }

    let result = null;
    if (breakdown.length > 0) {
        const top = breakdown.reduce((a, b) => (b.val > a.val ? b : a));
        result = { url, score: top.text, verdict: top.name, votes, color: top.color, breakdown };
    } else {
        const intMatch = desc.match(/([\d.,]+[kKmM]?)\s*(?:users?\s*)?interested/i);
        if (intMatch) {
            result = { url, score: intMatch[1], verdict: "Interested", votes: "Unreleased", color: "#38bdf8", breakdown: [] };
        }
    }

    ratingCache.set(key, { value: result, expires: Date.now() + (result ? 6 * 3600e3 : 10 * 60e3) });
    return result;
}

// Exact v1.5.0 wide single-row bar for Fire TV & PC (untouched)
function buildBadgeSVG(data) {
    const boxH = 142;
    const arcCx = 82;
    const arcCy = 106;
    const arcR = 56;
    const arcPath = `M ${arcCx - arcR} ${arcCy} A ${arcR} ${arcR} 0 0 1 ${arcCx + arcR} ${arcCy}`;
    const arcLen = Math.PI * arcR;

    const active = (data.breakdown || []).filter(s => s.val > 0);
    const total = active.reduce((s, x) => s + x.val, 0);
    const gap = active.length > 1 ? 4 : 0;

    let offset = 0;
    const paths = total > 0 ? active.map(seg => {
        const raw = (seg.val / total) * arcLen;
        const draw = Math.max(raw - gap, 2);
        const p = `<path d="${arcPath}" fill="none" stroke="${seg.color}" stroke-width="14" stroke-linecap="butt" stroke-dasharray="${draw.toFixed(2)} ${arcLen.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
        offset += raw;
        return p;
    }).join("") : "";

    const textX = 162;
    const dotR = 7;
    const itemGap = 15;
    const titleFontSize = 31;
    const votesFontSize = 24;
    const legendFontSize = 23;

    const titlePlain = `Moctale • ${data.verdict}`;
    const votesPlain = data.votes || "";
    const row1W = estimateTextWidth(titlePlain, titleFontSize, true)
        + (votesPlain ? 14 + estimateTextWidth(votesPlain, votesFontSize, false) : 0);

    let legendSvg = "";
    let row2W = 0;

    if (data.breakdown && data.breakdown.length > 0) {
        let curX = textX;
        for (let i = 0; i < data.breakdown.length; i++) {
            const seg = data.breakdown[i];
            const plain = `${seg.name} ${seg.text}`;
            const labelW = estimateTextWidth(plain, legendFontSize, false);
            legendSvg += `<circle cx="${curX + dotR}" cy="96" r="${dotR}" fill="${seg.color}" />`;
            legendSvg += `<text x="${curX + dotR * 2 + 7}" y="104" fill="#d1d5db" font-family="sans-serif" font-size="${legendFontSize}" font-weight="500">${escapeXml(plain)}</text>`;
            curX += dotR * 2 + 7 + labelW + (i < data.breakdown.length - 1 ? itemGap : 0);
        }
        row2W = curX - textX;
    } else {
        const sub = "Users interested on Moctale";
        row2W = estimateTextWidth(sub, legendFontSize, false);
        legendSvg = `<text x="${textX}" y="104" fill="#d1d5db" font-family="sans-serif" font-size="${legendFontSize}" font-weight="500">${escapeXml(sub)}</text>`;
    }

    const boxW = Math.ceil(Math.max(textX + Math.max(row1W, row2W) + 34, 560));
    const scoreFontSize = data.score.length > 3 ? 23 : 30;
    const votesSvg = votesPlain
        ? `<tspan dx="14" fill="#9ca3af" font-size="${votesFontSize}" font-weight="500">${escapeXml(votesPlain)}</tspan>`
        : "";

    const svg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${boxH}" viewBox="0 0 ${boxW} ${boxH}">
      <rect x="2" y="2" width="${boxW - 4}" height="${boxH - 4}" rx="18" fill="#12121c" fill-opacity="0.88" stroke="${data.color}" stroke-opacity="0.5" stroke-width="2.5" />
      <path d="${arcPath}" fill="none" stroke="#2e2e40" stroke-width="14" stroke-linecap="round" />
      ${paths}
      <text x="${arcCx}" y="101" text-anchor="middle" fill="${data.color}" font-family="sans-serif" font-size="${scoreFontSize}" font-weight="800">${escapeXml(data.score)}</text>
      <text x="${textX}" y="58" fill="${data.color}" font-family="sans-serif" font-size="${titleFontSize}" font-weight="700">${escapeXml(titlePlain)}${votesSvg}</text>
      ${legendSvg}
    </svg>`);

    return { svg, boxW, boxH };
}

// Compact large 2x2 card strictly for portrait phone screens (ktor-client)
function buildPhoneBadgeSVG(data) {
    const boxH = 204;
    const arcCx = 94;
    const arcCy = 114;
    const arcR = 60;
    const arcPath = `M ${arcCx - arcR} ${arcCy} A ${arcR} ${arcR} 0 0 1 ${arcCx + arcR} ${arcCy}`;
    const arcLen = Math.PI * arcR;

    const active = (data.breakdown || []).filter(s => s.val > 0);
    const total = active.reduce((s, x) => s + x.val, 0);
    const gap = active.length > 1 ? 4.5 : 0;

    let offset = 0;
    const paths = total > 0 ? active.map(seg => {
        const raw = (seg.val / total) * arcLen;
        const draw = Math.max(raw - gap, 2);
        const p = `<path d="${arcPath}" fill="none" stroke="${seg.color}" stroke-width="16" stroke-linecap="butt" stroke-dasharray="${draw.toFixed(2)} ${arcLen.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
        offset += raw;
        return p;
    }).join("") : "";

    const textX = 182;
    const dotR = 8.5;
    const titleFontSize = 35;
    const legendFontSize = 26;
    const votesFontSize = 22;

    const titlePlain = `Moctale • ${data.verdict}`;
    const headerRight = textX + estimateTextWidth(titlePlain, titleFontSize, true) * 1.06;

    let legendSvg = "";
    let legendRight = textX;

    if (data.breakdown && data.breakdown.length > 0) {
        const col0 = [data.breakdown[0], data.breakdown[2]].filter(Boolean);
        const col1 = [data.breakdown[1], data.breakdown[3]].filter(Boolean);
        const itemW = seg => dotR * 2 + 10 + estimateTextWidth(`${seg.name} ${seg.text}`, legendFontSize, true) * 1.06;
        const col0MaxW = col0.length ? Math.max(...col0.map(itemW)) : 0;
        const col1MaxW = col1.length ? Math.max(...col1.map(itemW)) : 0;
        const col1X = textX + col0MaxW + 22;
        legendRight = col1.length ? col1X + col1MaxW : textX + col0MaxW;

        data.breakdown.forEach((seg, i) => {
            const x = i % 2 === 0 ? textX : col1X;
            const y = i < 2 ? 118 : 164;
            const plain = `${seg.name} ${seg.text}`;
            legendSvg += `<circle cx="${x + dotR}" cy="${y - 8}" r="${dotR}" fill="${seg.color}" />`;
            legendSvg += `<text x="${x + dotR * 2 + 10}" y="${y}" fill="#e5e7eb" font-family="sans-serif" font-size="${legendFontSize}" font-weight="600">${escapeXml(plain)}</text>`;
        });
    } else {
        const sub = "Users interested on Moctale";
        legendRight = textX + estimateTextWidth(sub, legendFontSize, false) * 1.06;
        legendSvg = `<text x="${textX}" y="128" fill="#d1d5db" font-family="sans-serif" font-size="${legendFontSize}" font-weight="500">${escapeXml(sub)}</text>`;
    }

    const boxW = Math.ceil(Math.max(headerRight, legendRight, 480) + 30);
    const scoreFontSize = data.score.length > 3 ? 26 : 35;
    const votesSvg = data.votes
        ? `<text x="${arcCx}" y="164" text-anchor="middle" fill="#9ca3af" font-family="sans-serif" font-size="${votesFontSize}" font-weight="500">${escapeXml(data.votes)}</text>`
        : "";

    const svg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${boxH}" viewBox="0 0 ${boxW} ${boxH}">
      <rect x="2" y="2" width="${boxW - 4}" height="${boxH - 4}" rx="20" fill="#12121c" fill-opacity="0.90" stroke="${data.color}" stroke-opacity="0.55" stroke-width="2.5" />
      <path d="${arcPath}" fill="none" stroke="#2e2e40" stroke-width="16" stroke-linecap="round" />
      ${paths}
      <text x="${arcCx}" y="110" text-anchor="middle" fill="${data.color}" font-family="sans-serif" font-size="${scoreFontSize}" font-weight="800">${escapeXml(data.score)}</text>
      ${votesSvg}
      <text x="${textX}" y="62" fill="${data.color}" font-family="sans-serif" font-size="${titleFontSize}" font-weight="700">${escapeXml(titlePlain)}</text>
      ${legendSvg}
    </svg>`);

    return { svg, boxW, boxH };
}

function buildTitleSVG(title, boxW, centered = false) {
    const clean = (title || "").trim();
    const maxW = boxW - 12;
    let fontSize = 54;
    let lines = [clean];

    if (estimateTextWidth(clean, fontSize, true) > maxW) {
        fontSize = 42;
        const words = clean.split(/\s+/);
        lines = [];
        let cur = "";
        for (const w of words) {
            const test = cur ? `${cur} ${w}` : w;
            if (cur && estimateTextWidth(test, fontSize, true) > maxW && lines.length < 1) {
                lines.push(cur);
                cur = w;
            } else {
                cur = test;
            }
        }
        if (cur) lines.push(cur);
    }

    const lineH = Math.round(fontSize * 1.15);
    const height = lines.length * lineH + 8;
    const xPos = centered ? Math.round(boxW / 2) : 4;
    const anchor = centered ? ' text-anchor="middle"' : "";
    const textEls = lines.map((line, idx) =>
        `<text x="${xPos}" y="${Math.round(fontSize + idx * lineH)}"${anchor} fill="#ffffff" font-family="sans-serif" font-size="${fontSize}" font-weight="800">${escapeXml(line)}</text>`
    ).join("");

    const svg = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${height}" viewBox="0 0 ${boxW} ${height}">
      ${textEls}
    </svg>`);

    return { svg, height };
}

app.get("/meta/:type/:id.json", async (req, res) => {
    const { type, id } = req.params;
    const mobileMeta = isMobileMetaClient(req);
    const ua = String(req.get("user-agent") || "").slice(0, 90);
    res.setHeader("Vary", "User-Agent");

    try {
        const upstream = await fetchUpstreamMeta(type, id);
        if (!upstream || !upstream.data || !upstream.data.meta) {
            console.log(`[META] ${type}/${id} mobileMeta=${mobileMeta} ua="${ua}" -> passthrough`);
            return res.json({ meta: null });
        }

        const { data, src } = upstream;
        const imdbId = extractImdbId(id, data.meta);
        const title = data.meta.name || "";
        const year = String(data.meta.releaseInfo || data.meta.year || "").slice(0, 4);

        const TIMEOUT = Symbol("timeout");
        const ratingRes = await Promise.race([
            getMoctaleRating(type, id, imdbId, title, year),
            new Promise(resolve => setTimeout(() => resolve(TIMEOUT), 4000))
        ]);

        const rating = ratingRes === TIMEOUT ? null : ratingRes;
        console.log(`[META] ${type}/${id} (${src}) mobileMeta=${mobileMeta} ua="${ua}" title="${title}" -> ${rating ? `${rating.verdict} ${rating.score}` : (ratingRes === TIMEOUT ? "async" : "unrated")}`);

        if (rating && rating.url) {
            if (!Array.isArray(data.meta.links)) data.meta.links = [];
            const exists = data.meta.links.some(l => /moctale\.in/i.test(l.url || ""));
            if (!exists) {
                if (mobileMeta) {
                    const existingGenre = data.meta.links.find(l => /^genres?$/i.test(l.category || ""));
                    data.meta.links.unshift({
                        name: `Moctale • ${rating.verdict} ${rating.score} ↗`,
                        category: existingGenre ? existingGenre.category : "Genres",
                        url: rating.url
                    });
                } else {
                    data.meta.links.push({
                        name: `Open on Moctale (${rating.verdict} ${rating.score})`,
                        category: "Moctale",
                        url: rating.url
                    });
                }
            }
        }

        if ((rating || ratingRes === TIMEOUT) && (data.meta.logo || title)) {
            const host = `${req.protocol}://${req.get("host")}`;
            const encId = encodeURIComponent(id).replace(/%3A/gi, ":");
            const params = new URLSearchParams({
                orig: data.meta.logo || "",
                title,
                imdb: imdbId,
                year,
                v: "1.6.1"
            });
            data.meta.logo = `${host}/logo/${encodeURIComponent(type)}/${encId}.png?${params.toString()}`;
        }

        res.json(data);
    } catch (e) {
        console.log(`[META ERR] ${type}/${id}: ${e.message}`);
        res.json({ meta: null });
    }
});

app.get("/logo/:type/:id.png", async (req, res) => {
    const { type, id } = req.params;
    const { orig, title, imdb, year } = req.query;
    const phone = isPhoneLogoClient(req);
    const ua = String(req.get("user-agent") || "").slice(0, 90);
    res.setHeader("Vary", "User-Agent");

    try {
        const [imgRes, rating] = await Promise.all([
            orig ? fetch(orig).catch(() => null) : Promise.resolve(null),
            getMoctaleRating(type, id, imdb || "", title, year)
        ]);

        console.log(`[LOGO] ${type}/${id} phone=${phone} ua="${ua}" -> ${rating ? `${rating.verdict} ${rating.score}` : "unrated"}`);

        let logoBuf = null;
        if (imgRes && imgRes.ok) {
            logoBuf = Buffer.from(await imgRes.arrayBuffer());
        }

        if (!rating) {
            if (logoBuf) {
                res.setHeader("Content-Type", "image/png");
                res.setHeader("Cache-Control", "public, max-age=3600");
                return res.send(logoBuf);
            }
            return res.status(404).end();
        }

        const { svg: badgeSvg, boxW, boxH } = phone ? buildPhoneBadgeSVG(rating) : buildBadgeSVG(rating);
        let topInput;
        let topH;
        let topLeft = 0;

        if (logoBuf) {
            let cleanLogo = logoBuf;
            try {
                const trimmed = await sharp(logoBuf)
                    .ensureAlpha()
                    .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 10 })
                    .toBuffer();
                if (trimmed.length > 0) cleanLogo = trimmed;
            } catch (_) {}

            const maxW = phone ? Math.round(boxW * 0.80) : Math.round(boxW * 0.72);
            const maxH = phone ? 92 : 88;
            const resized = await sharp(cleanLogo)
                .resize({ width: maxW, height: maxH, fit: "inside", withoutEnlargement: false })
                .toBuffer({ resolveWithObject: true });

            topInput = resized.data;
            topH = resized.info.height || 80;
            if (phone && resized.info.width) {
                topLeft = Math.max(0, Math.round((boxW - resized.info.width) / 2));
            }
        } else {
            const titleGraphic = buildTitleSVG(title, boxW, phone);
            topInput = titleGraphic.svg;
            topH = titleGraphic.height;
        }

        const gap = phone ? 12 : 10;
        const finalH = topH + gap + boxH;

        const out = await sharp({
            create: { width: boxW, height: finalH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
        })
        .composite([
            { input: topInput, top: 0, left: topLeft },
            { input: badgeSvg, top: topH + gap, left: 0 }
        ])
        .png()
        .toBuffer();

        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "public, max-age=21600");
        res.send(out);
    } catch (_) {
        if (orig) return res.redirect(orig);
        res.status(404).end();
    }
});

app.listen(PORT, () => console.log(`Moctale Logo Meter v1.6.1 running on port ${PORT}`));
