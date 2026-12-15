(function () {
    const MANIFEST_BASE = (typeof manifest !== 'undefined' && manifest && manifest.baseUrl)
        ? String(manifest.baseUrl).replace(/\/+$/, '')
        : 'https://anisakura.xyz';

    const ANILIST_URL = 'https://graphql.anilist.co';
    const ANIZIP_URL = 'https://api.ani.zip/mappings?anilist_id=';
    const TVMAZE_SEARCH_URL = 'https://api.tvmaze.com/singlesearch/shows?q=';
    const WIKIMEDIA_API_URL = 'https://commons.wikimedia.org/w/api.php';
    const CUSTOM_LOGOS_URL = 'https://raw.githubusercontent.com/parabamol63/AniSakura/master/SkyStream/custom_logos.json';
    const A2ME_BASE = 'https://a2me.jp/wp-json/wp/v2';
    const IS_JP_MODE = (typeof manifest !== 'undefined' && manifest && manifest.providerId === 'jp');

    // Session-level in-memory caches so repeat Home/Details loads are near-instant
    let _homeCacheData = null;
    let _homeCacheTime = 0;
    const HOME_CACHE_TTL_MS = 10 * 60 * 1000;
    let _a2meCatalog = null;
    let _a2meCatalogPromise = null;
    let _customLogosCache = null;
    let _customLogosPromise = null;
    const _a2meMediaUrlCache = {};

    const DEFAULT_HEADERS = {
        'Referer': MANIFEST_BASE + '/',
        'Origin': MANIFEST_BASE,
    };

    const MEDIA_FIELDS = `
        id
        idMal
        format
        status
        seasonYear
        averageScore
        episodes
        bannerImage
        description(asHtml: false)
        genres
        title {
            english
            romaji
            native
        }
        coverImage {
            extraLarge
            large
        }
        nextAiringEpisode {
            episode
            airingAt
        }
        relations {
            edges {
                relationType
                node {
                    id
                    type
                    bannerImage
                }
            }
        }
    `;

    function pickTitle(media) {
        if (!media || !media.title) return 'Untitled';
        return media.title.english || media.title.romaji || media.title.native || 'Untitled';
    }

    function pickPoster(media, azArt) {
        const cov = (media && media.coverImage) || {};
        const isSequel = !!extractPrequelId(media);
        // TVDB posters are 680x1000 (50% higher resolution than AniList 460x653 covers);
        // for sequels keep AniList season key visual so Season 2/3 art stays season-specific.
        if (!isSequel && azArt && azArt.poster) return azArt.poster;
        return cov.extraLarge || cov.large || (azArt && azArt.poster) || (azArt && azArt.fanart) || (media && media.bannerImage) || '';
    }

    function cleanHtml(text) {
        if (!text) return '';
        return String(text)
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    function safeJson(raw) {
        if (!raw) return null;
        try {
            const text = typeof raw === 'string' ? raw : (raw.body !== undefined ? raw.body : String(raw));
            if (!text || text[0] === '<') return null;
            return JSON.parse(text);
        } catch (e) {
            return null;
        }
    }

    async function gqlPost(query) {
        const res = await http_post(
            ANILIST_URL,
            {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Referer': MANIFEST_BASE + '/',
            },
            JSON.stringify({ query: query })
        );
        const parsed = safeJson(res);
        return parsed && parsed.data ? parsed.data : null;
    }

    async function fetchJsonGet(url) {
        try {
            const res = await http_get(url, {
                'Accept': 'application/json',
                'Referer': MANIFEST_BASE + '/',
            });
            const status = res && (res.statusCode || res.status || res.code || 0);
            if (status >= 200 && status < 300) {
                return safeJson(res);
            }
            return safeJson(res);
        } catch (e) {
            return null;
        }
    }

    async function batchGetJson(urls) {
        if (!urls || urls.length === 0) return [];
        const CHUNK = 16;
        const out = [];
        for (let i = 0; i < urls.length; i += CHUNK) {
            const slice = urls.slice(i, i + CHUNK);
            try {
                const reqs = slice.map(function (u) {
                    return {
                        method: 'GET',
                        url: u,
                        headers: {
                            'Accept': 'application/json',
                            'Referer': MANIFEST_BASE + '/',
                        },
                    };
                });
                const responses = await http_parallel(reqs);
                for (let j = 0; j < slice.length; j++) {
                    const r = responses && responses[j];
                    const code = r ? (r.statusCode || r.status || r.code || 0) : 0;
                    if (r && (code === 0 || (code >= 200 && code < 300))) {
                        out.push(safeJson(r.body));
                    } else {
                        out.push(null);
                    }
                }
            } catch (e) {
                for (let j = 0; j < slice.length; j++) out.push(null);
            }
        }
        return out;
    }

    function isValidArtUrl(url) {
        if (!url || typeof url !== 'string') return false;
        const trimmed = url.trim();
        if (!trimmed.startsWith('http')) return false;
        if (trimmed.indexOf('/blank/') !== -1) return false;
        return true;
    }

    function wrapFittedBanner(url) {
        if (!isValidArtUrl(url)) return undefined;
        // Pass native widescreen 16:9+ artwork edge-to-edge without solid letterbox
        // sidebars so DetailsDesktopHero (Alignment.centerRight) has no vertical black edge.
        return url;
    }

    function buildArtApiUrl(media, azRaw) {
        const mappings = azRaw && azRaw.mappings;
        const tvdbId = mappings && mappings.thetvdb_id;
        const tmdbId = mappings && mappings.themoviedb_id;
        const isMovie = media && media.format === 'MOVIE';
        if (isMovie && tmdbId) {
            return MANIFEST_BASE + '/api/art?tmdb=' + encodeURIComponent(String(tmdbId)) + '&movie=1';
        }
        if (tvdbId && Number(tvdbId) > 0) {
            return MANIFEST_BASE + '/api/art?tvdb=' + tvdbId;
        }
        const title = pickTitle(media);
        const alt = media && media.title && media.title.romaji;
        const parts = ['title=' + encodeURIComponent(title)];
        if (alt && alt !== title) parts.push('alt=' + encodeURIComponent(alt));
        if (media && media.seasonYear) parts.push('year=' + media.seasonYear);
        if (isMovie) parts.push('movie=1');
        return MANIFEST_BASE + '/api/art?' + parts.join('&');
    }

    function parseAniZip(az) {
        const result = {
            logoUrl: null,
            fanartUrl: null,
            bannerUrl: null,
            posterUrl: null,
            episodes: {},
        };
        if (!az || typeof az !== 'object') return result;

        const images = Array.isArray(az.images) ? az.images : [];
        let fallbackLogo = null;
        for (let i = 0; i < images.length; i++) {
            const img = images[i];
            if (!img || !isValidArtUrl(img.url)) continue;
            const kind = String(img.coverType || '').toLowerCase();
            if (kind === 'clearlogo' || kind === 'logo') {
                if (img.url.toLowerCase().indexOf('.png') !== -1 && !result.logoUrl) {
                    result.logoUrl = img.url;
                } else if (!fallbackLogo) {
                    fallbackLogo = img.url;
                }
            } else if ((kind === 'fanart' || kind === 'background') && !result.fanartUrl) {
                result.fanartUrl = img.url;
            } else if (kind === 'banner' && !result.bannerUrl) {
                result.bannerUrl = img.url;
            } else if (kind === 'poster' && !result.posterUrl) {
                result.posterUrl = img.url;
            }
        }
        if (!result.logoUrl) result.logoUrl = fallbackLogo;

        if (az.episodes && typeof az.episodes === 'object') {
            const keys = Object.keys(az.episodes);
            for (let k = 0; k < keys.length; k++) {
                const key = keys[k];
                const ep = az.episodes[key];
                if (!ep || typeof ep !== 'object') continue;
                const num = parseInt(key, 10);
                if (!num || num <= 0) continue;
                const titleObj = ep.title || {};
                const epTitle = titleObj.en || titleObj['x-jat'] || titleObj.ja || '';
                result.episodes[num] = {
                    title: epTitle ? String(epTitle).trim() : '',
                    image: isValidArtUrl(ep.image) ? ep.image : null,
                    overview: ep.overview ? cleanHtml(ep.overview) : '',
                    runtime: ep.runtime || ep.length || 0,
                    airDate: ep.airDate || ep.airdate || '',
                };
            }
        }
        return result;
    }

    function extractPrequelId(media) {
        if (!media || !media.relations || !Array.isArray(media.relations.edges)) return null;
        const edges = media.relations.edges;
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            if (e && e.relationType === 'PREQUEL' && e.node && e.node.type === 'ANIME' && e.node.id) {
                return e.node.id;
            }
        }
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            if (e && e.relationType === 'PARENT' && e.node && e.node.type === 'ANIME' && e.node.id) {
                return e.node.id;
            }
        }
        return null;
    }

    function isPngUrl(u) {
        return !!(u && typeof u === 'string' && u.toLowerCase().indexOf('.png') !== -1);
    }

    function cleanJaQuery(title) {
        return String(title || '')
            .replace(/\s*第\s*\d+\s*期.*$/u, '')
            .replace(/\s*(?:Season|Part|Cour)\s*\d+.*$/i, '')
            .replace(/[（(][^）)]*[）)]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function normalizeTitleKey(s) {
        return cleanJaQuery(String(s || '').replace(/&amp;|&quot;|&#0?39;/g, ''))
            .toLowerCase()
            .replace(/[\s・:：!！?？「」『』〜～\-–—.,。、]/g, '');
    }

    function decodeBasicEntities(s) {
        return String(s || '')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#0?39;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>');
    }

    function wrapContrastLogo(url, mainColors) {
        if (!isValidArtUrl(url)) return url;
        // a2me.jp taxonomy term 42 marks pure black logos; invert black ink to white
        // on dark backgrounds while keeping full alpha transparency.
        if (Array.isArray(mainColors) && mainColors.indexOf(42) !== -1 && url.indexOf('wsrv.nl') === -1) {
            return 'https://wsrv.nl/?url=' + encodeURIComponent(url) +
                '&filt=negate&output=webp&q=95&default=' + encodeURIComponent(url);
        }
        return url;
    }

    async function getCustomLogos() {
        if (_customLogosCache) return _customLogosCache;
        if (_customLogosPromise) return _customLogosPromise;
        _customLogosPromise = (async function () {
            try {
                const raw = await fetchJsonGet(CUSTOM_LOGOS_URL);
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    _customLogosCache = raw;
                    return raw;
                }
            } catch (e) {}
            _customLogosCache = {};
            return _customLogosCache;
        })();
        return _customLogosPromise;
    }

    function pickCustomLogo(map, media, isJp) {
        if (!map || !media) return null;
        const candidates = [String(media.id)];
        if (media.title) {
            if (media.title.english) candidates.push(String(media.title.english).trim().toLowerCase());
            if (media.title.romaji) candidates.push(String(media.title.romaji).trim().toLowerCase());
        }
        for (let i = 0; i < candidates.length; i++) {
            const entry = map[candidates[i]];
            if (!entry) continue;
            if (typeof entry === 'string' && isValidArtUrl(entry)) return entry;
            if (typeof entry === 'object') {
                const picked = isJp ? (entry.jp || entry.en) : (entry.en || null);
                if (isValidArtUrl(picked)) return picked;
            }
        }
        return null;
    }

    async function fetchTextGet(url) {
        try {
            const res = await http_get(url, { 'Accept': '*/*' });
            if (!res) return '';
            return typeof res === 'string' ? res : (res.body || '');
        } catch (e) {
            return '';
        }
    }

    async function findTvdbViaTvMaze(media) {
        if (!media || !media.title) return null;
        const queries = [media.title.english, media.title.romaji].filter(Boolean);
        const expectedYear = Number(media.seasonYear) || 0;
        for (let i = 0; i < queries.length; i++) {
            const q = String(queries[i]).replace(/\s*(?:Season|Part|Cour)\s*\d+.*$/i, '').trim();
            if (!q) continue;
            const show = await fetchJsonGet(TVMAZE_SEARCH_URL + encodeURIComponent(q));
            if (!show || !show.externals || !show.externals.thetvdb) continue;
            const isAnim = show.type === 'Animation' ||
                (Array.isArray(show.genres) && show.genres.some(function (g) {
                    return /anime|animation/i.test(String(g));
                }));
            if (!isAnim) continue;
            if (expectedYear > 0 && show.premiered) {
                const showYear = parseInt(String(show.premiered).slice(0, 4), 10) || 0;
                if (showYear > 0 && Math.abs(showYear - expectedYear) > 1) continue;
            }
            return Number(show.externals.thetvdb);
        }
        return null;
    }

    function looksLikeDarkMonochromeSvg(svgText) {
        if (!svgText || svgText.indexOf('<svg') === -1) return false;
        const hexMatches = svgText.match(/#[0-9a-fA-F]{3,6}/g) || [];
        for (let i = 0; i < hexMatches.length; i++) {
            const h = hexMatches[i].toLowerCase();
            if (h !== '#000' && h !== '#000000' && h !== '#111' && h !== '#111111') {
                return false;
            }
        }
        if (/rgb\(\s*[1-9]\d*/i.test(svgText)) return false;
        return true;
    }

    async function findWikimediaLogo(media) {
        if (!media || !media.title) return null;
        const rawTitle = media.title.english || media.title.romaji || '';
        const clean = cleanJaQuery(rawTitle);
        if (!clean || clean.length < 3) return null;
        const key = normalizeTitleKey(clean);
        const searchUrl = WIKIMEDIA_API_URL +
            '?action=query&list=search&srnamespace=6&srlimit=6&format=json&srsearch=' +
            encodeURIComponent(clean + ' logo');
        const sr = await fetchJsonGet(searchUrl);
        const hits = sr && sr.query && Array.isArray(sr.query.search) ? sr.query.search : [];
        if (hits.length === 0) return null;

        let bestTitle = null;
        let bestScore = -1;
        for (let i = 0; i < hits.length; i++) {
            const h = hits[i];
            if (!h || !h.title) continue;
            const tLower = String(h.title).toLowerCase();
            if (!/\.(png|svg)$/i.test(tLower)) continue;
            if (tLower.indexOf('logo') === -1) continue;
            const normHit = normalizeTitleKey(String(h.title).replace(/^File:/i, '').replace(/\.(png|svg)$/i, ''));
            if (normHit.indexOf(key) === -1) continue;
            let score = 50;
            if (tLower.indexOf('(english)') !== -1 || tLower.indexOf('english') !== -1) score += 25;
            if (tLower.indexOf('manga') !== -1 || tLower.indexOf('novel') !== -1) score -= 20;
            if (tLower.endsWith('.png')) score += 5;
            if (score > bestScore) {
                bestScore = score;
                bestTitle = h.title;
            }
        }
        if (!bestTitle || bestScore < 40) return null;

        const infoUrl = WIKIMEDIA_API_URL +
            '?action=query&prop=imageinfo&iiprop=url|mime&iiurlwidth=1000&format=json&titles=' +
            encodeURIComponent(bestTitle);
        const info = await fetchJsonGet(infoUrl);
        const pages = info && info.query && info.query.pages ? info.query.pages : null;
        if (!pages) return null;
        const pageKeys = Object.keys(pages);
        for (let p = 0; p < pageKeys.length; p++) {
            const pg = pages[pageKeys[p]];
            const ii = pg && Array.isArray(pg.imageinfo) ? pg.imageinfo[0] : null;
            if (!ii) continue;
            const imgUrl = ii.thumburl || ii.url;
            if (!isValidArtUrl(imgUrl)) continue;
            if (ii.mime === 'image/svg+xml' && ii.url) {
                const svgBody = await fetchTextGet(ii.url);
                if (looksLikeDarkMonochromeSvg(svgBody)) {
                    return wrapContrastLogo(imgUrl, [42]);
                }
            }
            return imgUrl;
        }
        return null;
    }

    async function getA2meCatalog() {
        if (_a2meCatalog) return _a2meCatalog;
        if (_a2meCatalogPromise) return _a2meCatalogPromise;
        _a2meCatalogPromise = (async function () {
            try {
                const pageUrls = [1, 2, 3, 4, 5].map(function (p) {
                    return A2ME_BASE + '/logo?per_page=100&page=' + p + '&_fields=id,title,acf,main_color';
                });
                const pages = await batchGetJson(pageUrls);
                const list = [];
                for (let i = 0; i < pages.length; i++) {
                    const arr = pages[i];
                    if (!Array.isArray(arr)) continue;
                    for (let j = 0; j < arr.length; j++) {
                        const p = arr[j];
                        if (!p || !p.acf || (!p.acf.logo_img && !p.acf.ogp)) continue;
                        p._normTitle = normalizeTitleKey(decodeBasicEntities((p.title && p.title.rendered) || ''));
                        if (p._normTitle) list.push(p);
                    }
                }
                if (list.length > 0) _a2meCatalog = list;
                return list;
            } catch (e) {
                return [];
            } finally {
                _a2meCatalogPromise = null;
            }
        })();
        return _a2meCatalogPromise;
    }

    function pickBestA2mePost(posts, media) {
        if (!Array.isArray(posts) || posts.length === 0) return null;
        const candidates = [
            media && media.title && media.title.native,
            media && media.title && media.title.romaji,
            media && media.title && media.title.english,
        ].filter(Boolean).map(normalizeTitleKey).filter(Boolean);
        if (candidates.length === 0) return null;

        let best = null;
        let bestScore = -1;
        for (let i = 0; i < posts.length; i++) {
            const p = posts[i];
            if (!p || !p.acf || (!p.acf.logo_img && !p.acf.ogp)) continue;
            const pKey = p._normTitle || normalizeTitleKey(decodeBasicEntities((p.title && p.title.rendered) || ''));
            if (!pKey) continue;
            let score = 0;
            for (let c = 0; c < candidates.length; c++) {
                const ck = candidates[c];
                if (!ck) continue;
                if (pKey === ck) {
                    score = 100;
                    break;
                }
                if (Math.min(pKey.length, ck.length) >= 4 && (pKey.indexOf(ck) !== -1 || ck.indexOf(pKey) !== -1)) {
                    score = Math.max(score, 70 + Math.min(20, Math.round((Math.min(pKey.length, ck.length) / Math.max(pKey.length, ck.length)) * 20)));
                }
            }
            if (score > bestScore) {
                bestScore = score;
                best = p;
            }
        }
        return bestScore >= 70 ? best : null;
    }

    async function resolveA2meMediaByIds(ids) {
        const missing = [];
        const seen = {};
        for (let i = 0; i < ids.length; i++) {
            const id = Number(ids[i]);
            if (id > 0 && !seen[id] && !_a2meMediaUrlCache[id]) {
                seen[id] = true;
                missing.push(id);
            }
        }
        if (missing.length > 0) {
            const CHUNK = 50;
            const urls = [];
            for (let i = 0; i < missing.length; i += CHUNK) {
                urls.push(A2ME_BASE + '/media?include=' + missing.slice(i, i + CHUNK).join(',') + '&per_page=100&_fields=id,source_url');
            }
            const batches = await batchGetJson(urls);
            for (let b = 0; b < batches.length; b++) {
                const arr = batches[b];
                if (!Array.isArray(arr)) continue;
                for (let j = 0; j < arr.length; j++) {
                    const item = arr[j];
                    if (item && item.id && isValidArtUrl(item.source_url)) {
                        _a2meMediaUrlCache[item.id] = item.source_url;
                    }
                }
            }
        }
        return _a2meMediaUrlCache;
    }

    async function resolveArtworkWithPrequelWalk(media, initialAz, initialSiteArt, initialA2me, maxHops) {
        const az = parseAniZip(initialAz);
        const siteLogo = initialSiteArt && (initialSiteArt.logo || initialSiteArt.clearart);
        let enLogo = isPngUrl(siteLogo) ? siteLogo : (isPngUrl(az.logoUrl) ? az.logoUrl : (siteLogo || az.logoUrl || null));
        let jpLogo = (initialA2me && initialA2me.logoUrl) || null;
        let bannerUrl = (initialSiteArt && initialSiteArt.background) || az.fanartUrl || media.bannerImage || az.bannerUrl || (initialA2me && initialA2me.ogpUrl) || null;
        const epMap = az.episodes;

        let currentMedia = media;
        const visited = {};
        visited[media.id] = true;

        let hops = 0;
        const needEn = function () { return !isPngUrl(enLogo); };
        const needAnyLogo = function () { return IS_JP_MODE ? (!jpLogo && !isPngUrl(enLogo)) : !isPngUrl(enLogo); };
        while ((needEn() || needAnyLogo() || !bannerUrl) && hops < (maxHops || 3)) {
            hops++;
            const parentId = extractPrequelId(currentMedia);
            if (!parentId || visited[parentId]) break;
            visited[parentId] = true;

            const gqlQ = `query { Media(id: ${parentId}, type: ANIME) { id format seasonYear title { english romaji native } bannerImage relations { edges { relationType node { id type } } } } }`;
            const [parentData, pAzRaw] = await Promise.all([
                gqlPost(gqlQ),
                fetchJsonGet(ANIZIP_URL + parentId),
            ]);
            const parentMedia = parentData && parentData.Media;
            const pAz = parseAniZip(pAzRaw);
            const pHasIds = !!(pAzRaw && pAzRaw.mappings && (pAzRaw.mappings.thetvdb_id || pAzRaw.mappings.themoviedb_id));
            const pArt = (pHasIds || !isPngUrl(pAz.logoUrl) || !pAz.fanartUrl)
                ? await fetchJsonGet(buildArtApiUrl(parentMedia || { id: parentId }, pAzRaw))
                : null;

            const pSiteLogo = pArt && (pArt.logo || pArt.clearart);
            if (!enLogo || (isPngUrl(pSiteLogo) && String(enLogo).indexOf('assets.fanart.tv') === -1)) {
                if (isPngUrl(pSiteLogo)) enLogo = pSiteLogo;
                else if (isPngUrl(pAz.logoUrl)) enLogo = pAz.logoUrl;
                else if (!enLogo) enLogo = pSiteLogo || pAz.logoUrl || null;
            }
            if (!bannerUrl) {
                bannerUrl = (pArt && pArt.background) || pAz.fanartUrl || (parentMedia && parentMedia.bannerImage) || pAz.bannerUrl || null;
            }
            if (!parentMedia) break;
            currentMedia = parentMedia;
        }

        const customMap = await getCustomLogos();
        const customOverride = pickCustomLogo(customMap, media, IS_JP_MODE);
        if (customOverride) {
            return {
                logoUrl: customOverride,
                bannerUrl: bannerUrl,
                posterUrl: pickPoster(media, az),
                episodes: epMap,
            };
        }

        if (!isPngUrl(enLogo)) {
            const hasTvdb = !!(initialAz && initialAz.mappings && (initialAz.mappings.thetvdb_id || initialAz.mappings.themoviedb_id));
            if (!hasTvdb) {
                const tvmTvdb = await findTvdbViaTvMaze(media);
                if (tvmTvdb) {
                    const tvmArt = await fetchJsonGet(MANIFEST_BASE + '/api/art?tvdb=' + tvmTvdb);
                    const tLogo = tvmArt && (tvmArt.logo || tvmArt.clearart);
                    if (isPngUrl(tLogo)) enLogo = tLogo;
                    if (!bannerUrl && tvmArt && tvmArt.background) bannerUrl = tvmArt.background;
                }
            }
        }

        if (!IS_JP_MODE && !isPngUrl(enLogo)) {
            const wikiLogo = await findWikimediaLogo(media);
            if (wikiLogo) enLogo = wikiLogo;
        }

        // In English mode, use English logos first; fall back to Japanese ONLY when no English logo exists.
        const logoUrl = IS_JP_MODE ? (jpLogo || enLogo) : (enLogo || jpLogo);
        return {
            logoUrl: logoUrl,
            bannerUrl: bannerUrl,
            posterUrl: pickPoster(media, az),
            episodes: epMap,
        };
    }

    function mapMediaStatus(anilistStatus) {
        if (anilistStatus === 'RELEASING') return 'ongoing';
        if (anilistStatus === 'FINISHED') return 'completed';
        return 'unknown';
    }

    function toMultimediaItem(media, art, customTitle) {
        const score = typeof media.averageScore === 'number'
            ? Math.round((media.averageScore / 10) * 10) / 10
            : undefined;
        const title = customTitle || pickTitle(media);
        const poster = (art && art.posterUrl) || pickPoster(media, null);
        const rawBanner = (art && art.bannerUrl) || media.bannerImage || poster;
        const banner = wrapFittedBanner(rawBanner) || rawBanner;
        const logo = (art && art.logoUrl) || undefined;

        return new MultimediaItem({
            title: title,
            url: MANIFEST_BASE + '/anime/' + media.id,
            posterUrl: poster,
            bannerUrl: banner,
            logoUrl: logo,
            description: cleanHtml(media.description),
            type: media.format === 'MOVIE' ? 'movie' : 'anime',
            status: mapMediaStatus(media.status),
            year: media.seasonYear || undefined,
            score: score,
            tags: Array.isArray(media.genres) ? media.genres : undefined,
            headers: DEFAULT_HEADERS,
            syncData: {
                anilistId: String(media.id),
                ...(media.idMal ? { malId: String(media.idMal) } : {}),
            },
        });
    }

    function escapeGqlStr(s) {
        return String(s || '')
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, ' ');
    }

    async function enrichHomeLists(trendingList, topRankingsList, a2meCatalogPromise) {
        const artCache = {};
        // Only Trending Now feeds the Home Hero Carousel (where logos & wide banners appear);
        // grid cards in lower rows render portrait posters directly from AniList in <1s.
        const uniqueMedia = [];
        const seen = {};
        const targets = (trendingList || []).slice(0, 10);
        for (let i = 0; i < targets.length; i++) {
            const m = targets[i];
            if (m && m.id && !seen[m.id]) {
                seen[m.id] = true;
                uniqueMedia.push(m);
            }
        }

        // Batch 1: ani.zip mappings for Trending Hero Carousel items (~1s)
        const azUrls = uniqueMedia.map(function (m) { return ANIZIP_URL + m.id; });
        const [customMap, azResults] = await Promise.all([
            getCustomLogos(),
            batchGetJson(azUrls),
        ]);

        const secondaryUrls = [];
        const secondaryPlan = [];
        const missingIdsTargets = [];
        let anyNeedA2meFallback = IS_JP_MODE;

        for (let i = 0; i < uniqueMedia.length; i++) {
            const m = uniqueMedia[i];
            const azRaw = azResults[i];
            const az = parseAniZip(azRaw);
            const customEn = pickCustomLogo(customMap, m, false);
            const customJp = pickCustomLogo(customMap, m, true);
            let logoUrl = customEn || az.logoUrl;
            let bannerUrl = az.fanartUrl || m.bannerImage || az.bannerUrl || null;
            artCache[m.id] = {
                customEnUrl: customEn,
                customJpUrl: customJp,
                enLogoUrl: logoUrl,
                jpLogoUrl: customJp || null,
                jpOgpUrl: null,
                logoUrl: logoUrl,
                bannerUrl: bannerUrl,
                hasHdBanner: !!az.fanartUrl,
                posterUrl: pickPoster(m, az),
            };

            const hasExternalIds = !!(azRaw && azRaw.mappings && (azRaw.mappings.thetvdb_id || azRaw.mappings.themoviedb_id));
            const needsPngLogo = !isPngUrl(logoUrl);
            const needsArtBanner = !az.fanartUrl;
            // Always check anisakura.xyz/api/art when external TVDB/TMDB IDs exist so
            // Fanart.tv English clearlogos take priority over ani.zip TVDB logos.
            if (!customEn && (hasExternalIds || needsPngLogo || needsArtBanner)) {
                const artApiUrl = buildArtApiUrl(m, azRaw);
                secondaryPlan.push({ id: m.id, kind: 'siteArt', idx: secondaryUrls.length });
                secondaryUrls.push(artApiUrl);
            }
            if (!hasExternalIds && needsPngLogo) {
                missingIdsTargets.push(m);
            }
            if (!logoUrl || !bannerUrl) {
                const prequelId = extractPrequelId(m);
                if (prequelId) {
                    secondaryPlan.push({ id: m.id, kind: 'prequelAz', idx: secondaryUrls.length });
                    secondaryUrls.push(ANIZIP_URL + prequelId);
                }
            }
        }

        // Batch 2: AniSakura art API & prequel ani.zip fallback (~1s)
        const prequelArtUrls = [];
        const prequelArtIds = [];
        if (secondaryUrls.length > 0) {
            const secResults = await batchGetJson(secondaryUrls);
            for (let k = 0; k < secondaryPlan.length; k++) {
                const entry = secondaryPlan[k];
                const raw = secResults[entry.idx];
                const slot = artCache[entry.id];
                if (!raw || !slot) continue;

                if (entry.kind === 'siteArt') {
                    const artLogo = raw.logo || raw.clearart || null;
                    if (artLogo && (!slot.enLogoUrl || isPngUrl(artLogo) || !isPngUrl(slot.enLogoUrl))) {
                        slot.enLogoUrl = artLogo;
                    }
                    if (raw.background) {
                        slot.bannerUrl = raw.background;
                        slot.hasHdBanner = true;
                    }
                } else if (entry.kind === 'prequelAz') {
                    const pAz = parseAniZip(raw);
                    if (pAz.logoUrl && (!slot.enLogoUrl || (isPngUrl(pAz.logoUrl) && !isPngUrl(slot.enLogoUrl)))) {
                        slot.enLogoUrl = pAz.logoUrl;
                    }
                    if (!slot.bannerUrl) slot.bannerUrl = pAz.fanartUrl || pAz.bannerUrl || null;
                    if (pAz.fanartUrl) slot.hasHdBanner = true;
                    const hasFanartLogo = !!(slot.enLogoUrl && String(slot.enLogoUrl).indexOf('assets.fanart.tv') !== -1);
                    if ((!hasFanartLogo || !slot.hasHdBanner) &&
                        raw.mappings &&
                        (raw.mappings.thetvdb_id || raw.mappings.themoviedb_id)) {
                        prequelArtIds.push(entry.id);
                        prequelArtUrls.push(buildArtApiUrl(null, raw));
                    }
                }
            }
        }

        // Batch 2b: Fanart/TVDB clearlogo lookup for sequels inherited via prequel mappings
        if (prequelArtUrls.length > 0) {
            const pArtResults = await batchGetJson(prequelArtUrls);
            for (let p = 0; p < prequelArtIds.length; p++) {
                const raw = pArtResults[p];
                const slot = artCache[prequelArtIds[p]];
                if (!raw || !slot) continue;
                const artLogo = raw.logo || raw.clearart || null;
                if (artLogo && (!slot.enLogoUrl || isPngUrl(artLogo) || !isPngUrl(slot.enLogoUrl))) {
                    slot.enLogoUrl = artLogo;
                }
                if (raw.background && !slot.hasHdBanner) {
                    slot.bannerUrl = raw.background;
                    slot.hasHdBanner = true;
                }
            }
        }

        // Batch 2c: Recover missing TVDB IDs via TVMaze + Fanart.tv / Wikimedia Commons
        if (missingIdsTargets.length > 0) {
            await Promise.all(missingIdsTargets.map(async function (m) {
                const slot = artCache[m.id];
                if (!slot || isPngUrl(slot.enLogoUrl)) return;
                const tvmTvdb = await findTvdbViaTvMaze(m);
                if (tvmTvdb) {
                    const art = await fetchJsonGet(MANIFEST_BASE + '/api/art?tvdb=' + tvmTvdb);
                    const artLogo = art && (art.logo || art.clearart);
                    if (artLogo && isPngUrl(artLogo)) slot.enLogoUrl = artLogo;
                    if (art && art.background && !slot.hasHdBanner) {
                        slot.bannerUrl = art.background;
                        slot.hasHdBanner = true;
                    }
                }
                if (!isPngUrl(slot.enLogoUrl)) {
                    const wikiLogo = await findWikimediaLogo(m);
                    if (wikiLogo) slot.enLogoUrl = wikiLogo;
                }
            }));
        }

        // Last EN pass: check Wikimedia Commons for any remaining item missing an EN PNG logo
        await Promise.all(uniqueMedia.map(async function (m) {
            const slot = artCache[m.id];
            if (!slot || isPngUrl(slot.enLogoUrl)) return;
            const wikiLogo = await findWikimediaLogo(m);
            if (wikiLogo) slot.enLogoUrl = wikiLogo;
        }));

        // Determine if EN mode needs a2me.jp (for missing EN logos or missing widescreen OGP banners)
        if (!anyNeedA2meFallback) {
            for (let i = 0; i < uniqueMedia.length; i++) {
                const slot = artCache[uniqueMedia[i].id];
                if (!isPngUrl(slot.enLogoUrl) || !slot.hasHdBanner) {
                    anyNeedA2meFallback = true;
                    break;
                }
            }
        }

        // Match against cached a2me.jp catalog (<1ms in-memory scan after initial load)
        if (anyNeedA2meFallback) {
            const catalog = a2meCatalogPromise ? await a2meCatalogPromise : await getA2meCatalog();
            const a2meSelected = [];
            const a2meMediaIds = [];
            for (let i = 0; i < uniqueMedia.length; i++) {
                const m = uniqueMedia[i];
                const slot = artCache[m.id];
                const needEnJpFallback = !isPngUrl(slot.enLogoUrl);
                if (!IS_JP_MODE && !needEnJpFallback && slot.hasHdBanner) continue;
                const post = pickBestA2mePost(catalog, m);
                if (post && post.acf) {
                    const logoId = (IS_JP_MODE || needEnJpFallback) ? (Number(post.acf.logo_img) || 0) : 0;
                    const ogpId = Number(post.acf.ogp) || 0;
                    if (logoId > 0) a2meMediaIds.push(logoId);
                    if (ogpId > 0) a2meMediaIds.push(ogpId);
                    if (logoId > 0 || ogpId > 0) {
                        a2meSelected.push({ id: m.id, logoId: logoId, ogpId: ogpId, mainColor: post.main_color });
                    }
                }
            }
            if (a2meMediaIds.length > 0) {
                const a2meUrlMap = await resolveA2meMediaByIds(a2meMediaIds);
                for (let a = 0; a < a2meSelected.length; a++) {
                    const sel = a2meSelected[a];
                    const slot = artCache[sel.id];
                    if (!slot) continue;
                    if (sel.logoId && a2meUrlMap[sel.logoId]) {
                        slot.jpLogoUrl = wrapContrastLogo(a2meUrlMap[sel.logoId], sel.mainColor);
                    }
                    if (sel.ogpId && a2meUrlMap[sel.ogpId]) slot.jpOgpUrl = a2meUrlMap[sel.ogpId];
                }
            }
        }

        // Finalize logoUrl & bannerUrl: custom first -> EN (or JP in JP mode) -> JP fallback ONLY if EN missing
        const allIds = Object.keys(artCache);
        for (let i = 0; i < allIds.length; i++) {
            const slot = artCache[allIds[i]];
            slot.logoUrl = IS_JP_MODE
                ? (slot.customJpUrl || slot.jpLogoUrl || slot.enLogoUrl || null)
                : (slot.customEnUrl || slot.enLogoUrl || slot.jpLogoUrl || null);
            if (!slot.hasHdBanner && slot.jpOgpUrl) {
                slot.bannerUrl = slot.jpOgpUrl;
            }
        }

        return artCache;
    }

    async function getHome(cb) {
        try {
            if (_homeCacheData && (Date.now() - _homeCacheTime) < HOME_CACHE_TTL_MS) {
                if (typeof cb === 'function') cb({ success: true, data: _homeCacheData });
                return { success: true, data: _homeCacheData };
            }

            const query = `
                query {
                    trending: Page(page: 1, perPage: 10) {
                        media(sort: [TRENDING_DESC, POPULARITY_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                    topRankings: Page(page: 1, perPage: 20) {
                        media(sort: [SCORE_DESC, POPULARITY_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                    airing: Page(page: 1, perPage: 16) {
                        media(status: RELEASING, sort: [TRENDING_DESC, POPULARITY_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                    popular: Page(page: 1, perPage: 16) {
                        media(sort: [POPULARITY_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                    movies: Page(page: 1, perPage: 16) {
                        media(format: MOVIE, sort: [POPULARITY_DESC, SCORE_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                    upcoming: Page(page: 1, perPage: 16) {
                        media(status: NOT_YET_RELEASED, sort: [POPULARITY_DESC], type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
                    }
                }
            `;

            // Only fetch a2me.jp up-front in JP mode or if already cached in memory
            const a2mePromise = (IS_JP_MODE || _a2meCatalog) ? getA2meCatalog() : Promise.resolve(null);
            const data = await gqlPost(query);
            if (!data) throw new Error('Failed to load AniList home feeds');

            const trendingList = (data.trending && data.trending.media) || [];
            const topRankingsList = (data.topRankings && data.topRankings.media) || [];
            const airingList = (data.airing && data.airing.media) || [];
            const popularList = (data.popular && data.popular.media) || [];
            const moviesList = (data.movies && data.movies.media) || [];
            const upcomingList = (data.upcoming && data.upcoming.media) || [];

            const artCache = await enrichHomeLists(trendingList, topRankingsList, a2mePromise);

            const home = {};
            if (trendingList.length > 0) {
                home['Trending Now'] = trendingList.map(function (m) {
                    return toMultimediaItem(m, artCache[m.id]);
                });
            }
            if (topRankingsList.length > 0) {
                home['Top Anime Rankings'] = topRankingsList.map(function (m, idx) {
                    return toMultimediaItem(m, artCache[m.id], '#' + (idx + 1) + ' ' + pickTitle(m));
                });
            }
            if (airingList.length > 0) {
                home['Airing Now'] = airingList.map(function (m) {
                    return toMultimediaItem(m, artCache[m.id]);
                });
            }
            if (popularList.length > 0) {
                home['Popular Anime'] = popularList.map(function (m) {
                    return toMultimediaItem(m, artCache[m.id]);
                });
            }
            if (moviesList.length > 0) {
                home['Anime Movies'] = moviesList.map(function (m) {
                    return toMultimediaItem(m, artCache[m.id]);
                });
            }
            if (upcomingList.length > 0) {
                home['Upcoming Anime'] = upcomingList.map(function (m) {
                    return toMultimediaItem(m, artCache[m.id]);
                });
            }

            _homeCacheData = home;
            _homeCacheTime = Date.now();
            if (typeof cb === 'function') cb({ success: true, data: home });
            return { success: true, data: home };
        } catch (e) {
            const err = { success: false, errorCode: 'HOME_ERROR', message: String(e) };
            if (typeof cb === 'function') cb(err);
            return err;
        }
    }

    async function search(query, pageOrCb, maybeCb) {
        const cb = typeof pageOrCb === 'function' ? pageOrCb : maybeCb;
        const page = typeof pageOrCb === 'number' ? pageOrCb : 1;
        try {
            const q = String(query || '').trim();
            if (!q) {
                if (typeof cb === 'function') cb({ success: true, data: [] });
                return { success: true, data: [] };
            }
            const gql = `
                query {
                    Page(page: ${page}, perPage: 24) {
                        media(search: "${escapeGqlStr(q)}", type: ANIME, isAdult: false) {
                            ${MEDIA_FIELDS}
                        }
                    }
                }
            `;
            const data = await gqlPost(gql);
            const list = (data && data.Page && data.Page.media) || [];
            const items = list.map(function (m) { return toMultimediaItem(m, null); });
            if (typeof cb === 'function') cb({ success: true, data: items });
            return { success: true, data: items };
        } catch (e) {
            const err = { success: false, errorCode: 'SEARCH_ERROR', message: String(e) };
            if (typeof cb === 'function') cb(err);
            return err;
        }
    }

    function extractAnilistId(url) {
        const s = String(url || '');
        let m = s.match(/\/(?:anime|watch)\/(\d+)/i);
        if (m) return parseInt(m[1], 10);
        m = s.match(/[?&](?:anilistId|id|al|ani)=(\d+)/i);
        if (m) return parseInt(m[1], 10);
        if (/^\d+$/.test(s.trim())) return parseInt(s.trim(), 10);
        return null;
    }

    function cleanEpisodeTitle(rawTitle, epNum) {
        if (!rawTitle) return 'Episode ' + epNum;
        let t = String(rawTitle).trim();
        t = t.replace(new RegExp('^Episode\\s+' + epNum + '\\s*[-–:.]?\\s*', 'i'), '').trim();
        return t || ('Episode ' + epNum);
    }

    async function load(url, cb) {
        try {
            const mediaId = extractAnilistId(url);
            if (!mediaId) throw new Error('Invalid AniSakura anime URL: ' + url);

            const gql = `
                query {
                    Media(id: ${mediaId}, type: ANIME) {
                        ${MEDIA_FIELDS}
                        streamingEpisodes {
                            title
                            thumbnail
                            url
                        }
                        trailer {
                            id
                            site
                        }
                        recommendations(perPage: 12, sort: RATING_DESC) {
                            nodes {
                                mediaRecommendation {
                                    ${MEDIA_FIELDS}
                                }
                            }
                        }
                    }
                }
            `;

            const [data, initialAz, catalog] = await Promise.all([
                gqlPost(gql),
                fetchJsonGet(ANIZIP_URL + mediaId),
                (IS_JP_MODE || _a2meCatalog) ? getA2meCatalog() : Promise.resolve(null),
            ]);

            const media = data && data.Media;
            if (!media) throw new Error('Anime not found on AniList: ' + mediaId);

            const initialSiteArt = await fetchJsonGet(buildArtApiUrl(media, initialAz));

            const hasBannerAlready = !!(
                (initialSiteArt && initialSiteArt.background) ||
                parseAniZip(initialAz).fanartUrl
            );
            const hasEnLogoAlready = !!(
                isPngUrl(initialSiteArt && (initialSiteArt.logo || initialSiteArt.clearart)) ||
                isPngUrl(parseAniZip(initialAz).logoUrl)
            );
            const activeCatalog = (IS_JP_MODE || !hasBannerAlready || !hasEnLogoAlready)
                ? (catalog || await getA2meCatalog())
                : null;

            const matchedA2me = activeCatalog ? pickBestA2mePost(activeCatalog, media) : null;
            let initialA2me = null;
            if (matchedA2me && matchedA2me.acf) {
                const lId = Number(matchedA2me.acf.logo_img) || 0;
                const oId = Number(matchedA2me.acf.ogp) || 0;
                if (lId > 0 || oId > 0) {
                    const aMap = await resolveA2meMediaByIds([lId, oId]);
                    initialA2me = {
                        logoUrl: (lId && aMap[lId])
                            ? wrapContrastLogo(aMap[lId], matchedA2me.main_color)
                            : null,
                        ogpUrl: oId ? aMap[oId] || null : null,
                    };
                }
            }

            const resolvedArt = await resolveArtworkWithPrequelWalk(
                media,
                initialAz,
                initialSiteArt,
                initialA2me,
                3
            );

            // Parse streamingEpisodes thumbnails indexed by episode number
            const streamEpMap = {};
            const streamingEps = Array.isArray(media.streamingEpisodes) ? media.streamingEpisodes : [];
            for (let i = 0; i < streamingEps.length; i++) {
                const se = streamingEps[i];
                if (!se) continue;
                const match = String(se.title || '').match(/(?:Episode|Ep\.?)\s*(\d+)/i);
                const num = match ? parseInt(match[1], 10) : (i + 1);
                if (num > 0) streamEpMap[num] = se;
            }

            // Compute released/total episode count
            const azEpNums = Object.keys(resolvedArt.episodes).map(function (k) { return parseInt(k, 10) || 0; });
            const maxAzEp = azEpNums.length > 0 ? Math.max.apply(null, azEpNums) : 0;
            const maxStreamEp = streamingEps.length;
            let totalEps = 0;
            if (media.nextAiringEpisode && media.nextAiringEpisode.episode > 1) {
                totalEps = media.nextAiringEpisode.episode - 1;
            } else if (media.episodes && media.episodes > 0) {
                totalEps = media.episodes;
            } else if (maxAzEp > 0 || maxStreamEp > 0) {
                totalEps = Math.max(maxAzEp, maxStreamEp);
            } else if (media.status !== 'NOT_YET_RELEASED') {
                totalEps = 1;
            }
            if (totalEps > 5000) totalEps = 5000;

            const fallbackEpThumb = resolvedArt.bannerUrl || resolvedArt.posterUrl;
            const episodes = [];
            for (let epNum = 1; epNum <= totalEps; epNum++) {
                const azEp = resolvedArt.episodes[epNum];
                const seEp = streamEpMap[epNum];
                const thumb = (azEp && azEp.image) || (seEp && isValidArtUrl(seEp.thumbnail) ? seEp.thumbnail : null) || fallbackEpThumb;
                const title = cleanEpisodeTitle((azEp && azEp.title) || (seEp && seEp.title), epNum);
                const descParts = [];
                if (azEp && azEp.airDate) descParts.push(azEp.airDate);
                if (azEp && azEp.runtime) descParts.push(azEp.runtime + 'm');
                if (azEp && azEp.overview) descParts.push(azEp.overview);

                episodes.push(new Episode({
                    name: title,
                    url: MANIFEST_BASE + '/watch/' + mediaId + '/' + epNum,
                    season: 1,
                    episode: epNum,
                    description: descParts.join(' · '),
                    posterUrl: thumb,
                    headers: DEFAULT_HEADERS,
                }));
            }

            const trailers = [];
            if (media.trailer && media.trailer.site === 'youtube' && media.trailer.id) {
                trailers.push(new Trailer({
                    name: 'Official Trailer',
                    url: 'https://www.youtube.com/watch?v=' + media.trailer.id,
                }));
            }

            let nextAiring = undefined;
            if (media.nextAiringEpisode && media.nextAiringEpisode.episode) {
                const airMs = (media.nextAiringEpisode.airingAt || 0) * 1000;
                const airIso = airMs > 0 ? new Date(airMs).toISOString().slice(0, 10) : '';
                nextAiring = new NextAiring({
                    episode: media.nextAiringEpisode.episode,
                    season: 1,
                    airDate: airIso,
                });
            }

            const recommendations = [];
            const recNodes = (media.recommendations && media.recommendations.nodes) || [];
            for (let i = 0; i < recNodes.length; i++) {
                const rec = recNodes[i] && recNodes[i].mediaRecommendation;
                if (rec && rec.id) recommendations.push(toMultimediaItem(rec, null));
            }

            const detailItem = toMultimediaItem(media, resolvedArt);
            detailItem.episodes = episodes;
            detailItem.trailers = trailers;
            if (nextAiring) detailItem.nextAiring = nextAiring;
            if (recommendations.length > 0) detailItem.recommendations = recommendations;

            const payload = { success: true, data: detailItem };
            if (typeof cb === 'function') cb(payload);
            return payload;
        } catch (e) {
            const err = { success: false, errorCode: 'LOAD_ERROR', message: String(e) };
            if (typeof cb === 'function') cb(err);
            return err;
        }
    }

    function parseWatchParams(url) {
        const s = String(url || '');
        let m = s.match(/\/watch\/(\d+)\/(\d+)/i);
        if (m) return { id: parseInt(m[1], 10), ep: parseInt(m[2], 10) };
        const idMatch = s.match(/\/anime\/(\d+)|(?:anilistId|id|al|ani)=(\d+)/i);
        const epMatch = s.match(/[?&]ep=(\d+)/i);
        return {
            id: idMatch ? parseInt(idMatch[1] || idMatch[2], 10) : extractAnilistId(s),
            ep: epMatch ? parseInt(epMatch[1], 10) : 1,
        };
    }

    function buildStreamEntry(srcObj, langTag) {
        if (!srcObj || !srcObj.source) return null;
        const streamUrl = String(srcObj.source).trim();
        if (!streamUrl.startsWith('http')) return null;

        const label = srcObj.label || srcObj.id || 'AniSakura';
        const headers = {};
        if (srcObj.headers && typeof srcObj.headers === 'object') {
            const keys = Object.keys(srcObj.headers);
            for (let k = 0; k < keys.length; k++) {
                const v = srcObj.headers[keys[k]];
                if (v) headers[keys[k]] = String(v);
            }
        }
        const referer = srcObj.referer || headers.Referer || headers.referer || (MANIFEST_BASE + '/');
        headers.Referer = referer;
        if (!headers.Origin) {
            try {
                const originMatch = referer.match(/^(https?:\/\/[^/]+)/i);
                if (originMatch) headers.Origin = originMatch[1];
            } catch (e) {}
        }

        const tracks = Array.isArray(srcObj.tracks) ? srcObj.tracks : [];
        const subtitles = [];
        for (let t = 0; t < tracks.length; t++) {
            const tr = tracks[t];
            if (!tr) continue;
            const subUrl = tr.file || tr.url;
            if (!subUrl) continue;
            subtitles.push({
                url: String(subUrl),
                label: tr.label || tr.lang || 'Unknown',
                lang: tr.lang || tr.label || 'en',
            });
        }

        return new StreamResult({
            url: streamUrl,
            source: label + ' (' + langTag.toUpperCase() + ')',
            quality: srcObj.quality || undefined,
            headers: headers,
            subtitles: subtitles.length > 0 ? subtitles : undefined,
        });
    }

    async function loadStreams(url, cb) {
        try {
            const { id, ep } = parseWatchParams(url);
            if (!id) throw new Error('Missing anime ID in episode URL: ' + url);

            const endpoints = [];
            const langs = ['sub', 'dub'];
            for (let i = 0; i < langs.length; i++) {
                const lang = langs[i];
                endpoints.push({ lang: lang, url: MANIFEST_BASE + '/api/stream?ani=' + id + '&ep=' + ep + '&lang=' + lang });
                endpoints.push({ lang: lang, url: MANIFEST_BASE + '/api/miruro?al=' + id + '&ep=' + ep + '&lang=' + lang + '&all=1' });
                endpoints.push({ lang: lang, url: MANIFEST_BASE + '/api/vidnest?al=' + id + '&ep=' + ep + '&lang=' + lang });
                endpoints.push({ lang: lang, url: MANIFEST_BASE + '/api/kiwi?al=' + id + '&ep=' + ep + '&lang=' + lang });
            }

            const responses = await batchGetJson(endpoints.map(function (e) { return e.url; }));
            const streams = [];
            const seenUrls = {};

            for (let i = 0; i < responses.length; i++) {
                const json = responses[i];
                if (!json || typeof json !== 'object') continue;
                const langTag = endpoints[i].lang;
                const list = Array.isArray(json.providers) && json.providers.length > 0 ? json.providers : [json];
                for (let j = 0; j < list.length; j++) {
                    const entry = buildStreamEntry(list[j], langTag);
                    if (entry && !seenUrls[entry.url]) {
                        seenUrls[entry.url] = true;
                        streams.push(entry);
                    }
                }
            }

            const payload = { success: true, data: streams };
            if (typeof cb === 'function') cb(payload);
            return payload;
        } catch (e) {
            const err = { success: false, errorCode: 'STREAM_ERROR', message: String(e) };
            if (typeof cb === 'function') cb(err);
            return err;
        }
    }

    globalThis.getHome = getHome;
    globalThis.search = search;
    globalThis.load = load;
    globalThis.loadStreams = loadStreams;
})();
