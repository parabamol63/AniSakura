(function () {
    const MANIFEST_BASE = (typeof manifest !== 'undefined' && manifest && manifest.baseUrl)
        ? String(manifest.baseUrl).replace(/\/+$/, '')
        : 'https://anisakura.xyz';

    const ANILIST_URL = 'https://graphql.anilist.co';
    const ANIZIP_URL = 'https://api.ani.zip/mappings?anilist_id=';
    const A2ME_BASE = 'https://a2me.jp/wp-json/wp/v2';
    const IS_JP_MODE = (typeof manifest !== 'undefined' && manifest && manifest.providerId === 'jp');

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
        // Wrap external fanart/posters into a 2560x1080 (2.37:1) contain-fitted composite
        // preserving full 1080p native detail (no downscale) so BoxFit.cover hero banners
        // display the entire artwork sharply without cropping.
        if (url.indexOf('wsrv.nl') !== -1 || url.indexOf('s4.anilist.co') !== -1) {
            return url;
        }
        return 'https://wsrv.nl/?url=' + encodeURIComponent(url) +
            '&w=2560&h=1080&fit=contain&cbg=0b0b10&output=webp&q=95&default=' +
            encodeURIComponent(url);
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

    function pickBestA2mePost(posts, media) {
        if (!Array.isArray(posts) || posts.length === 0) return null;
        const candidates = [
            media && media.title && media.title.native,
            media && media.title && media.title.romaji,
            media && media.title && media.title.english,
        ].filter(Boolean).map(normalizeTitleKey).filter(Boolean);

        let best = null;
        let bestScore = -1;
        for (let i = 0; i < posts.length; i++) {
            const p = posts[i];
            if (!p || !p.acf || (!p.acf.logo_img && !p.acf.ogp)) continue;
            const postTitle = decodeBasicEntities((p.title && p.title.rendered) || '');
            const pKey = normalizeTitleKey(postTitle);
            let score = 0;
            for (let c = 0; c < candidates.length; c++) {
                const ck = candidates[c];
                if (!ck || !pKey) continue;
                if (pKey === ck) score = Math.max(score, 100);
                else if (pKey.indexOf(ck) !== -1 || ck.indexOf(pKey) !== -1) score = Math.max(score, 70);
            }
            // Reject weak matches on short strings if query had no title overlap
            if (score > bestScore) {
                bestScore = score;
                best = p;
            }
        }
        return bestScore >= 70 ? best : (posts.length === 1 && posts[0] && posts[0].acf ? posts[0] : null);
    }

    function buildA2meSearchUrl(media) {
        const rawTitle = (media && media.title && (media.title.native || media.title.romaji || media.title.english)) || '';
        const cleaned = cleanJaQuery(rawTitle);
        if (!cleaned) return null;
        return A2ME_BASE + '/logo?search=' + encodeURIComponent(cleaned) + '&per_page=3';
    }

    async function resolveA2meMediaByIds(ids) {
        const unique = [];
        const seen = {};
        for (let i = 0; i < ids.length; i++) {
            const id = Number(ids[i]);
            if (id > 0 && !seen[id]) {
                seen[id] = true;
                unique.push(id);
            }
        }
        const map = {};
        if (unique.length === 0) return map;
        const CHUNK = 50;
        const urls = [];
        for (let i = 0; i < unique.length; i += CHUNK) {
            urls.push(A2ME_BASE + '/media?include=' + unique.slice(i, i + CHUNK).join(',') + '&per_page=100');
        }
        const batches = await batchGetJson(urls);
        for (let b = 0; b < batches.length; b++) {
            const arr = batches[b];
            if (!Array.isArray(arr)) continue;
            for (let j = 0; j < arr.length; j++) {
                const item = arr[j];
                if (item && item.id && isValidArtUrl(item.source_url)) {
                    map[item.id] = item.source_url;
                }
            }
        }
        return map;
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
        const needAnyLogo = function () { return IS_JP_MODE ? (!jpLogo && !isPngUrl(enLogo)) : (!isPngUrl(enLogo) && !jpLogo); };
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
            const pArt = (!isPngUrl(pAz.logoUrl) || !pAz.fanartUrl)
                ? await fetchJsonGet(buildArtApiUrl(parentMedia || { id: parentId }, pAzRaw))
                : null;

            const pSiteLogo = pArt && (pArt.logo || pArt.clearart);
            if (!isPngUrl(enLogo)) {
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

    async function enrichHomeLists(trendingList, topRankingsList) {
        const artCache = {};
        const targets = []
            .concat((trendingList || []).slice(0, 10))
            .concat((topRankingsList || []).slice(0, 20));

        const uniqueMedia = [];
        const seen = {};
        for (let i = 0; i < targets.length; i++) {
            const m = targets[i];
            if (m && m.id && !seen[m.id]) {
                seen[m.id] = true;
                uniqueMedia.push(m);
            }
        }

        // Batch 1: ani.zip mappings for Trending & Top Rankings
        const azUrls = uniqueMedia.map(function (m) { return ANIZIP_URL + m.id; });
        const azResults = await batchGetJson(azUrls);

        const secondaryUrls = [];
        const secondaryPlan = [];

        for (let i = 0; i < uniqueMedia.length; i++) {
            const m = uniqueMedia[i];
            const azRaw = azResults[i];
            const az = parseAniZip(azRaw);
            let logoUrl = az.logoUrl;
            let bannerUrl = az.fanartUrl || m.bannerImage || az.bannerUrl || null;
            artCache[m.id] = {
                enLogoUrl: logoUrl,
                jpLogoUrl: null,
                jpOgpUrl: null,
                logoUrl: logoUrl,
                bannerUrl: bannerUrl,
                hasHdBanner: !!az.fanartUrl,
                posterUrl: pickPoster(m, az),
            };

            const needsPngLogo = !isPngUrl(logoUrl);
            const needsArtBanner = !az.fanartUrl;
            if (needsPngLogo || needsArtBanner) {
                const artApiUrl = buildArtApiUrl(m, azRaw);
                secondaryPlan.push({ id: m.id, kind: 'siteArt', idx: secondaryUrls.length });
                secondaryUrls.push(artApiUrl);
            }
            if (!logoUrl || !bannerUrl) {
                const prequelId = extractPrequelId(m);
                if (prequelId) {
                    secondaryPlan.push({ id: m.id, kind: 'prequelAz', idx: secondaryUrls.length });
                    secondaryUrls.push(ANIZIP_URL + prequelId);
                }
            }
            // Query a2me.jp for Japanese PNG logos: all targets in JP mode, or missing-logo/banner items in EN mode
            if (IS_JP_MODE || needsPngLogo || needsArtBanner) {
                const a2meUrl = buildA2meSearchUrl(m);
                if (a2meUrl) {
                    secondaryPlan.push({ id: m.id, media: m, kind: 'a2me', idx: secondaryUrls.length });
                    secondaryUrls.push(a2meUrl);
                }
            }
        }

        // Batch 2: AniSakura art API, prequel ani.zip, and a2me.jp Japanese logo searches
        const a2meSelected = [];
        const a2meMediaIds = [];
        if (secondaryUrls.length > 0) {
            const secResults = await batchGetJson(secondaryUrls);
            for (let k = 0; k < secondaryPlan.length; k++) {
                const entry = secondaryPlan[k];
                const raw = secResults[entry.idx];
                const slot = artCache[entry.id];
                if (!raw || !slot) continue;

                if (entry.kind === 'siteArt') {
                    const artLogo = raw.logo || raw.clearart || null;
                    if (artLogo && (!slot.enLogoUrl || (isPngUrl(artLogo) && !isPngUrl(slot.enLogoUrl)))) {
                        slot.enLogoUrl = artLogo;
                    }
                    if (raw.background) {
                        slot.bannerUrl = raw.background;
                        slot.hasHdBanner = true;
                    }
                } else if (entry.kind === 'prequelAz') {
                    const pAz = parseAniZip(raw);
                    if (!slot.enLogoUrl && pAz.logoUrl) slot.enLogoUrl = pAz.logoUrl;
                    if (!slot.bannerUrl) slot.bannerUrl = pAz.fanartUrl || pAz.bannerUrl || null;
                    if (pAz.fanartUrl) slot.hasHdBanner = true;
                } else if (entry.kind === 'a2me') {
                    const post = pickBestA2mePost(raw, entry.media);
                    if (post && post.acf) {
                        const logoId = Number(post.acf.logo_img) || 0;
                        const ogpId = Number(post.acf.ogp) || 0;
                        if (logoId > 0) a2meMediaIds.push(logoId);
                        if (ogpId > 0) a2meMediaIds.push(ogpId);
                        a2meSelected.push({ id: entry.id, logoId: logoId, ogpId: ogpId });
                    }
                }
            }
        }

        // Batch 3: Resolve all a2me.jp attachment URLs in one request
        if (a2meMediaIds.length > 0) {
            const a2meUrlMap = await resolveA2meMediaByIds(a2meMediaIds);
            for (let a = 0; a < a2meSelected.length; a++) {
                const sel = a2meSelected[a];
                const slot = artCache[sel.id];
                if (!slot) continue;
                if (sel.logoId && a2meUrlMap[sel.logoId]) slot.jpLogoUrl = a2meUrlMap[sel.logoId];
                if (sel.ogpId && a2meUrlMap[sel.ogpId]) slot.jpOgpUrl = a2meUrlMap[sel.ogpId];
            }
        }

        // Finalize logoUrl & bannerUrl according to selected provider mode (en vs jp)
        const allIds = Object.keys(artCache);
        for (let i = 0; i < allIds.length; i++) {
            const slot = artCache[allIds[i]];
            slot.logoUrl = IS_JP_MODE
                ? (slot.jpLogoUrl || slot.enLogoUrl || null)
                : (slot.enLogoUrl || slot.jpLogoUrl || null);
            if (!slot.hasHdBanner && slot.jpOgpUrl) {
                slot.bannerUrl = slot.jpOgpUrl;
            }
        }

        return artCache;
    }

    async function getHome(cb) {
        try {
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

            const data = await gqlPost(query);
            if (!data) throw new Error('Failed to load AniList home feeds');

            const trendingList = (data.trending && data.trending.media) || [];
            const topRankingsList = (data.topRankings && data.topRankings.media) || [];
            const airingList = (data.airing && data.airing.media) || [];
            const popularList = (data.popular && data.popular.media) || [];
            const moviesList = (data.movies && data.movies.media) || [];
            const upcomingList = (data.upcoming && data.upcoming.media) || [];

            const artCache = await enrichHomeLists(trendingList, topRankingsList);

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

            const [data, initialAz] = await Promise.all([
                gqlPost(gql),
                fetchJsonGet(ANIZIP_URL + mediaId),
            ]);

            const media = data && data.Media;
            if (!media) throw new Error('Anime not found on AniList: ' + mediaId);

            const a2meSearchUrl = buildA2meSearchUrl(media);
            const [initialSiteArt, a2mePosts] = await Promise.all([
                fetchJsonGet(buildArtApiUrl(media, initialAz)),
                a2meSearchUrl ? fetchJsonGet(a2meSearchUrl) : Promise.resolve(null),
            ]);

            const matchedA2me = pickBestA2mePost(a2mePosts, media);
            let initialA2me = null;
            if (matchedA2me && matchedA2me.acf) {
                const lId = Number(matchedA2me.acf.logo_img) || 0;
                const oId = Number(matchedA2me.acf.ogp) || 0;
                const aMap = await resolveA2meMediaByIds([lId, oId]);
                initialA2me = {
                    logoUrl: lId ? aMap[lId] || null : null,
                    ogpUrl: oId ? aMap[oId] || null : null,
                };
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
