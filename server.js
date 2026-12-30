const express = require("express");
const sharp = require("sharp");

const app = express();
const PORT = process.env.PORT || 7000;
const ADDON_BASE = "https://temp-moctale-addon.onrender.com";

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
        version: "1.1.0",
        name: "Moctale Logo Meter",
        description: "Overlays the 4-color Moctale Meter arc directly below movie and series logos.",
        resources: ["meta"],
        types: ["movie", "series"],
        idPrefixes: ["tt"],
        catalogs: []
    });
});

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
    return val > 0 && val < 1 ? "&lt;1%" : `${Math.round(val)}%`;
}

async function fetchStreamsById(type, id, tryBoth = false) {
    const enc = encodeURIComponent(id).replace(/%3A/gi, ":");
    const sEps = [`${ADDON_BASE}/stream/series/${enc}:1:1.json`, `${ADDON_BASE}/stream/series/${enc}.json`];
    const mEps = [`${ADDON_BASE}/stream/movie/${enc}.json`];
    let eps = type === "series" ? sEps : mEps;
    if (tryBoth) eps = type === "series" ? [...sEps, ...mEps] : [...mEps, ...sEps];

    for (const ep of eps) {
        try {
            const r = await fetch(ep);
            if (!r.ok) continue;
            const d = await r.json();
            if (d.streams && d.streams.length > 0) return d.streams;
        } catch (_) {}
    }
    return [];
}

async function findImdbViaCinemeta(title, type) {
    const q = cleanTitleForSearch(title);
    if (!q || q.length < 2) return null;
    try {
        const r = await fetch(`https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(q)}.json`);
        if (!r.ok) return null;
        const d = await r.json();
        const metas = (d && d.metas) || [];
        const normQ = normalizeTitle(q);
        const exact = metas.find(m => normalizeTitle(m.name) === normQ && /^tt\d+$/.test(m.id || ""));
        if (exact) return exact.id;
        const starts = metas.find(m => normalizeTitle(m.name).startsWith(normQ) && /^tt\d+$/.test(m.id || ""));
        return starts ? starts.id : null;
    } catch (_) { return null; }
}

async function getAniListEnglishTitle(title) {
    const q = cleanTitleForSearch(title);
    if (!q) return "";
    try {
        const r = await fetch("https://graphql.anilist.co", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
                query: "query ($s: String) { Media(search: $s, type: ANIME) { title { english } } }",
                variables: { s: q }
            })
        });
        if (!r.ok) return "";
        const d = await r.json();
        return (d?.data?.Media?.title?.english || "").trim();
    } catch (_) { return ""; }
}

async function searchMoctale(titles, type, year) {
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
            try {
                const r = await fetch(`${ADDON_BASE}/catalog/movie/moctale_search.json?search=${encodeURIComponent(q)}`);
                if (!r.ok) continue;
                const d = await r.json();
                const metas = d.metas || [];
                const exacts = metas.filter(m => {
                    const n = normalizeTitle(m.name);
                    const nb = normalizeTitle((m.name || "").split(/[:\-–—(]/)[0]);
                    return n === normQ || (nb === normQ && normQ.length >= 3);
                });
                if (exacts.length === 0) continue;
                const matchYear = m => year && (String(m.year || m.releaseInfo || "").includes(year) || String(m.id || "").endsWith(`-${year}`));
                const pick = exacts.find(m => m.type === type && matchYear(m)) || exacts.find(matchYear) || exacts.find(m => m.type === type) || exacts[0];
                return { id: pick.id, type: pick.type || type };
            } catch (_) {}
        }
    }
    return null;
}

async function getMoctaleRating(type, imdbId, title, year) {
    const key = `${type}:${imdbId}`;
    if (ratingCache.has(key)) return ratingCache.get(key);

    let streams = await fetchStreamsById(type, imdbId, false);
    let englishTitle = "";

    if (streams.length === 0 && title) {
        let cmImdb = await findImdbViaCinemeta(title, type);
        if (!cmImdb) {
            englishTitle = await getAniListEnglishTitle(title);
            if (englishTitle) cmImdb = await findImdbViaCinemeta(englishTitle, type);
        }
        if (cmImdb && cmImdb !== imdbId) {
            streams = await fetchStreamsById(type, cmImdb, true);
        }
    }

    if (streams.length === 0 && title) {
        const searchTitles = englishTitle ? [englishTitle, title] : [title];
        const found = await searchMoctale(searchTitles, type, year);
        if (found) streams = await fetchStreamsById(found.type, found.id, true);
    }

    const meterStream = streams.find(s => (s.name || "").toLowerCase().includes("meter")) || streams[0];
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
        result = { score: top.text, verdict: top.name, votes, color: top.color, breakdown };
    }
    ratingCache.set(key, result);
    return result;
}

function buildBadgeSVG(data, width) {
    const arcPath = "M 16 54 A 36 36 0 0 1 88 54";
    const arcLen = Math.PI * 36;
    const active = data.breakdown.filter(s => s.val > 0);
    const total = active.reduce((s, x) => s + x.val, 0);
    const gap = active.length > 1 ? 2.5 : 0;

    let offset = 0;
    const paths = active.map(seg => {
        const raw = (seg.val / total) * arcLen;
        const draw = Math.max(raw - gap, 1.5);
        const p = `<path d="${arcPath}" fill="none" stroke="${seg.color}" stroke-width="8" stroke-dasharray="${draw.toFixed(2)} ${arcLen.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
        offset += raw;
        return p;
    }).join("");

    const legend = data.breakdown.map(b => `${b.name} ${b.text}`).join("  •  ");
    const boxW = Math.min(Math.max(width, 460), 620);

    return Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="74" viewBox="0 0 ${boxW} 74">
      <rect x="1" y="1" width="${boxW - 2}" height="72" rx="14" fill="rgba(16,16,26,0.88)" stroke="${data.color}" stroke-opacity="0.55" stroke-width="2" />
      <path d="${arcPath}" fill="none" stroke="#2e2e40" stroke-width="8" stroke-linecap="round" />
      ${paths}
      <text x="52" y="51" text-anchor="middle" fill="${data.color}" font-family="sans-serif" font-size="16" font-weight="800">${data.score}</text>
      <text x="108" y="31" fill="${data.color}" font-family="sans-serif" font-size="17" font-weight="700">Moctale • ${data.verdict} <tspan fill="#9ca3af" font-size="14" font-weight="500"> ${data.votes}</tspan></text>
      <text x="108" y="55" fill="#e5e7eb" font-family="sans-serif" font-size="13" font-weight="500">${legend}</text>
    </svg>`);
}

app.get("/meta/:type/:id.json", async (req, res) => {
    const { type, id } = req.params;
    try {
        const r = await fetch(`https://v3-cinemeta.strem.io/meta/${type}/${id}.json`);
        if (!r.ok) return res.json({ meta: null });
        const data = await r.json();
        if (data.meta && data.meta.logo) {
            const host = `${req.protocol}://${req.get("host")}`;
            const params = new URLSearchParams({
                orig: data.meta.logo,
                title: data.meta.name || "",
                year: String(data.meta.releaseInfo || data.meta.year || "").slice(0, 4)
            });
            data.meta.logo = `${host}/logo/${type}/${id}.png?${params.toString()}`;
        }
        res.json(data);
    } catch (_) {
        res.json({ meta: null });
    }
});

app.get("/logo/:type/:id.png", async (req, res) => {
    const { type, id } = req.params;
    const { orig, title, year } = req.query;
    if (!orig) return res.status(400).end();

    try {
        const [imgRes, rating] = await Promise.all([
            fetch(orig),
            getMoctaleRating(type, id, title, year)
        ]);
        const logoBuf = Buffer.from(await imgRes.arrayBuffer());

        if (!rating) {
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Cache-Control", "public, max-age=3600");
            return res.send(logoBuf);
        }

        const meta = await sharp(logoBuf).metadata();
        const logoW = meta.width || 500;
        const logoH = meta.height || 200;
        const badgeSvg = buildBadgeSVG(rating, logoW);
        const badgeMeta = await sharp(badgeSvg).metadata();

        const finalW = Math.max(logoW, badgeMeta.width);
        const finalH = logoH + 18 + badgeMeta.height;

        const out = await sharp({
            create: { width: finalW, height: finalH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
        })
        .composite([
            { input: logoBuf, top: 0, left: 0 },
            { input: badgeSvg, top: logoH + 18, left: 0 }
        ])
        .png()
        .toBuffer();

        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "public, max-age=21600");
        res.send(out);
    } catch (_) {
        res.redirect(orig);
    }
});

app.listen(PORT, () => console.log(`Moctale Logo Meter v1.1.0 running on port ${PORT}`));
