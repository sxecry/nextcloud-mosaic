(function () {
    'use strict';

    const root = document.getElementById('mosaic-root');
    if (!root) return;

    const IS_HU = String(root.dataset.lang || document.documentElement.lang || navigator.language || 'en')
        .toLowerCase()
        .startsWith('hu');
    const LOCALE = IS_HU ? 'hu-HU' : 'en-US';
    const T = IS_HU ? {
        files: 'fájl',
        loading: 'Betöltés…',
        noMatches: 'Nincs találat.',
        loadError: 'Hiba a betöltéskor: ',
        allShown: (n) => `Összesen ${n} médiafájl megjelenítve.`,
        videoBadge: '▶ Videó',
        sharedBadge: 'Publikusan megosztva',
        hiddenBadge: 'Rejtett elem',
        unhide: 'Homályosítás feloldása',
        hide: 'Kép homályosítása / elrejtése',
        hideShort: '👁 Elrejtés',
        unhideShort: '🙈 Rejtés feloldása',
        hiddenOn: (s) => `👁 Rejtettek: be${s}`,
        hiddenOff: (s) => `🙈 Rejtettek: ki${s}`,
        itemHidden: 'Kép homályosítva / rejtve.',
        itemVisible: 'Kép újra látható.',
        copyPublic: 'Publikus link másolása',
        createPublic: 'Publikus megosztás',
        shareCopied: 'Publikus link vágólapra másolva!',
        sharedPrefix: 'Megosztva: ',
        shareError: 'Megosztási hiba: ',
        shareRemoved: 'Publikus megosztás törölve.',
        deleteError: 'Hiba törlés közben: ',
        errorPrefix: 'Hiba: ',
        btnCopyLink: '🔗 Link másolása',
        btnPublicShare: '🔗 Publikus megosztás',
        playPause: 'Lejátszás / Szünet (Space)',
        mute: 'Némítás (M)',
        quality: 'Felbontás',
        fullscreen: 'Teljes képernyő (F)',
        original: 'Eredeti',
        vaapiSwitched: 'Hardveres VA-API streamre váltva',
        ocrBtn: '📝 Szöveg',
        ocrCopied: 'Szöveg vágólapra másolva!',
    } : {
        files: 'files',
        loading: 'Loading…',
        noMatches: 'No matches.',
        loadError: 'Failed to load: ',
        allShown: (n) => `Showing all ${n} media files.`,
        videoBadge: '▶ Video',
        sharedBadge: 'Publicly shared',
        hiddenBadge: 'Hidden item',
        unhide: 'Unblur / unhide',
        hide: 'Blur / hide item',
        hideShort: '👁 Hide',
        unhideShort: '🙈 Unhide',
        hiddenOn: (s) => `👁 Hidden: on${s}`,
        hiddenOff: (s) => `🙈 Hidden: off${s}`,
        itemHidden: 'Item blurred / hidden.',
        itemVisible: 'Item visible again.',
        copyPublic: 'Copy public link',
        createPublic: 'Public share',
        shareCopied: 'Public link copied to clipboard!',
        sharedPrefix: 'Shared: ',
        shareError: 'Share error: ',
        shareRemoved: 'Public share removed.',
        deleteError: 'Failed to remove share: ',
        errorPrefix: 'Error: ',
        btnCopyLink: '🔗 Copy link',
        btnPublicShare: '🔗 Public share',
        playPause: 'Play / Pause (Space)',
        mute: 'Mute (M)',
        quality: 'Quality',
        fullscreen: 'Fullscreen (F)',
        original: 'Original',
        vaapiSwitched: 'Switched to hardware VA-API stream',
        ocrBtn: '📝 Text',
        ocrCopied: 'Text copied to clipboard!',
    };

    const apiBase = root.dataset.apiBase || '';
    const davBase = root.dataset.davBase || '';

    const grid = document.getElementById('mosaic-grid');
    const countEl = document.getElementById('mosaic-count');
    const statusEl = document.getElementById('mosaic-status');
    const sentinel = document.getElementById('mosaic-sentinel');
    const sortEl = document.getElementById('mosaic-sort');
    const searchEl = document.getElementById('mosaic-search');
    const toggleHiddenBtn = document.getElementById('mosaic-toggle-hidden');
    const filterBtns = Array.from(root.querySelectorAll('.mosaic-filter'));
    const sizeBtns = Array.from(root.querySelectorAll('.mosaic-size'));

    const lb = document.getElementById('mosaic-lightbox');
    const lbName = document.getElementById('mosaic-lb-name');
    const lbMeta = document.getElementById('mosaic-lb-meta');
    const lbHideBtn = document.getElementById('mosaic-lb-hide');
    const lbShareBtn = document.getElementById('mosaic-lb-share');
    const lbDownload = document.getElementById('mosaic-lb-download');
    const lbClose = document.getElementById('mosaic-lb-close');
    const lbShareBar = document.getElementById('mosaic-lb-sharebar');
    const lbShareUrl = document.getElementById('mosaic-lb-shareurl');
    const lbCopy = document.getElementById('mosaic-lb-copy');
    const lbOpen = document.getElementById('mosaic-lb-open');
    const lbRevoke = document.getElementById('mosaic-lb-revoke');
    const lbAi = document.getElementById('mosaic-lb-ai');
    const lbContent = document.getElementById('mosaic-lb-content');
    const lbPrev = document.getElementById('mosaic-lb-prev');
    const lbNext = document.getElementById('mosaic-lb-next');
    const toastEl = document.getElementById('mosaic-toast');

    // Escape Nextcloud #content stacking context so lightbox covers top header cleanly
    if (lb) document.body.appendChild(lb);
    if (toastEl) document.body.appendChild(toastEl);

    const BATCH_SIZE = 72;
    const EAGER_TILES = 48;
    const PRELOAD_PX = 1400;
    const LIST_TIMEOUT_MS = 20000;
    const PHOTO_CHUNK_SIZE = 8;
    const VIDEO_CHUNK_SIZE = 2;
    const MAX_CONCURRENT_CHUNKS = 6;
    const TILE_SIZE_KEY = 'mosaic_tile_size';
    const VOL_KEY = 'mosaic_video_volume';
    const MUTE_KEY = 'mosaic_video_muted';

    const state = {
        items: [],
        tileMap: new Map(),
        offset: 0,
        total: 0,
        hasMore: true,
        loading: false,
        type: 'all',
        sort: 'newest',
        q: '',
        showHidden: false,
        hiddenCount: 0,
        lbIndex: -1,
        standaloneItem: null,
        standalonePrevId: null,
        standaloneNextId: null,
        playerCtrl: null,
        requestGen: 0,
        abortCtrl: null,
        retryAt: 0,
        retryCount: 0,
        thumbQueue: [],
        activeThumbWorkers: 0,
    };

    let toastTimer = null;
    let searchTimer = null;
    let touchStart = null;
    let hideChain = Promise.resolve();

    function getRequestToken() {
        return (window.OC && window.OC.requestToken) ||
            (document.head && document.head.dataset && document.head.dataset.requesttoken) ||
            '';
    }

    // Browser shortcuts (Ctrl+S, Ctrl+F...) and typing must never trigger player or share actions
    function isShortcutBlocked(e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return true;
        const t = e.target;
        return Boolean(t && t.closest && t.closest('input:not([type="range"]), textarea, select, [contenteditable="true"]'));
    }

    function encodeRelPath(relPath) {
        return relPath.split('/').map(encodeURIComponent).join('/');
    }

    function getMediaUrl(item) {
        if (item.needsConvert) {
            return `${apiBase}/api/view/${item.id}`;
        }
        return `${davBase}/${encodeRelPath(item.relPath)}`;
    }

    function getDownloadUrl(item) {
        return `${davBase}/${encodeRelPath(item.relPath)}`;
    }

    function formatDate(ts) {
        if (!ts) return '';
        try {
            return new Date(ts * 1000).toLocaleString(LOCALE, {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
            });
        } catch (_) {
            return '';
        }
    }

    function formatSize(bytes) {
        if (!bytes) return '';
        if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    function showToast(msg, isError) {
        toastEl.textContent = msg;
        toastEl.classList.toggle('error', Boolean(isError));
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toastEl.hidden = true;
        }, 2800);
    }

    async function copyToClipboard(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (_) {
            // Fallback below
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch (_) {
            ok = false;
        }
        document.body.removeChild(ta);
        return ok;
    }

    function updateTileShareUI(item) {
        const tile = state.tileMap.get(item.id);
        if (!tile) return;

        let badge = tile.querySelector('.mosaic-badge-shared');
        const btn = tile.querySelector('.mosaic-tile-share');
        if (item.shareUrl) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'mosaic-badge-shared';
                badge.textContent = '🔗';
                badge.title = T.sharedBadge;
                tile.appendChild(badge);
            }
            if (btn) {
                btn.classList.add('shared');
                btn.title = T.copyPublic;
            }
        } else {
            if (badge) badge.remove();
            if (btn) {
                btn.classList.remove('shared');
                btn.title = T.createPublic;
            }
        }
    }

    async function shareItem(item, forceCopyOnly) {
        if (forceCopyOnly && item.shareUrl) {
            const copied = await copyToClipboard(item.shareUrl);
            showToast(copied ? T.shareCopied : item.shareUrl);
            return item.shareUrl;
        }

        try {
            const resp = await fetch(`${apiBase}/api/share/${item.id}`, {
                method: 'POST',
                headers: {
                    'requesttoken': getRequestToken(),
                    'OCS-APIREQUEST': 'true',
                },
                credentials: 'same-origin',
            });
            const data = await resp.json();
            if (!resp.ok || !data.url) {
                throw new Error(data.error || `HTTP ${resp.status}`);
            }
            item.shareUrl = data.url;
            updateTileShareUI(item);

            const copied = await copyToClipboard(data.url);
            showToast(copied ? T.shareCopied : `${T.sharedPrefix}${data.url}`);

            if (state.lbIndex >= 0 && state.items[state.lbIndex] && state.items[state.lbIndex].id === item.id) {
                renderShareBar(item);
            }
            return data.url;
        } catch (err) {
            showToast(`${T.shareError}${err.message}`, true);
            return null;
        }
    }

    async function revokeShare(item) {
        try {
            const resp = await fetch(`${apiBase}/api/share/${item.id}`, {
                method: 'DELETE',
                headers: {
                    'requesttoken': getRequestToken(),
                    'OCS-APIREQUEST': 'true',
                },
                credentials: 'same-origin',
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            item.shareUrl = null;
            updateTileShareUI(item);
            if (state.lbIndex >= 0 && state.items[state.lbIndex] && state.items[state.lbIndex].id === item.id) {
                renderShareBar(item);
            }
            showToast(T.shareRemoved);
        } catch (err) {
            showToast(`${T.deleteError}${err.message}`, true);
        }
    }

    function updateHiddenToggleUI() {
        if (!toggleHiddenBtn) return;
        const suffix = state.hiddenCount > 0 ? ` (${state.hiddenCount})` : '';
        if (state.showHidden) {
            toggleHiddenBtn.classList.add('active');
            toggleHiddenBtn.textContent = T.hiddenOn(suffix);
        } else {
            toggleHiddenBtn.classList.remove('active');
            toggleHiddenBtn.textContent = T.hiddenOff(suffix);
        }
        grid.classList.toggle('show-hidden', state.showHidden);
    }

    function updateTileHiddenUI(item) {
        const tile = state.tileMap.get(item.id);
        if (!tile) return;
        tile.classList.toggle('is-hidden', Boolean(item.hidden));
        const hideBtn = tile.querySelector('.mosaic-tile-hide');
        if (hideBtn) {
            hideBtn.classList.toggle('is-flagged', Boolean(item.hidden));
            hideBtn.textContent = item.hidden ? '🙈' : '👁';
            hideBtn.title = item.hidden ? T.unhide : T.hide;
        }
    }

    function isItemVisible(item) {
        return Boolean(item) && (!item.hidden || state.showHidden);
    }

    function findVisibleIndex(fromIndex, delta) {
        let i = fromIndex + delta;
        while (i >= 0 && i < state.items.length) {
            if (isItemVisible(state.items[i])) return i;
            i += delta;
        }
        return -1;
    }

    // One request at a time: the server rewrites the whole hidden list on every toggle
    function toggleHideItem(item) {
        hideChain = hideChain.then(() => sendHideToggle(item));
        return hideChain;
    }

    async function sendHideToggle(item) {
        try {
            const resp = await fetch(`${apiBase}/api/hide/${item.id}`, {
                method: 'POST',
                headers: {
                    'requesttoken': getRequestToken(),
                    'OCS-APIREQUEST': 'true',
                },
                credentials: 'same-origin',
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
            item.hidden = Boolean(data.hidden);
            if (typeof data.hiddenCount === 'number') {
                state.hiddenCount = data.hiddenCount;
            }
            updateTileHiddenUI(item);
            updateHiddenToggleUI();

            if (state.lbIndex >= 0 && state.items[state.lbIndex] && state.items[state.lbIndex].id === item.id) {
                if (item.hidden && !state.showHidden) {
                    const nextIdx = findVisibleIndex(state.lbIndex, 1);
                    const prevIdx = findVisibleIndex(state.lbIndex, -1);
                    if (nextIdx >= 0) {
                        state.lbIndex = nextIdx;
                        renderLightbox();
                    } else if (prevIdx >= 0) {
                        state.lbIndex = prevIdx;
                        renderLightbox();
                    } else {
                        closeLightbox();
                    }
                } else if (lbHideBtn) {
                    lbHideBtn.textContent = item.hidden ? T.unhideShort : T.hideShort;
                }
            } else if (state.lbIndex >= 0) {
                lbPrev.disabled = findVisibleIndex(state.lbIndex, -1) < 0;
                lbNext.disabled = findVisibleIndex(state.lbIndex, 1) < 0 && !state.hasMore;
            }
            showToast(item.hidden ? T.itemHidden : T.itemVisible);
        } catch (err) {
            showToast(`${T.errorPrefix}${err.message}`, true);
        }
    }

    function corePreviewUrl(item) {
        const path = '/core/preview';
        const base = window.OC && window.OC.generateUrl ? window.OC.generateUrl(path) : path;
        return `${base}?fileId=${item.id}&x=512&y=512&a=1&mosaic_fb=1`;
    }

    // #content is the element that scrolls. Observer margins only apply to their own root, so with
    // the default (viewport) root nothing would load before it is already visible.
    const contentEl = document.getElementById('content');
    const scrollRoot = contentEl && /auto|scroll/.test(getComputedStyle(contentEl).overflowY) ? contentEl : null;

    // Tiles near the viewport load; tiles that were scrolled past before their image arrived give
    // their request up again, so the visible ones do not queue behind them.
    const thumbObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            const img = entry.target.querySelector('img');
            if (!img || !img.dataset.src) {
                thumbObserver.unobserve(entry.target);
            } else if (!entry.isIntersecting) {
                img.removeAttribute('src');
            } else if (!img.hasAttribute('src')) {
                img.src = img.dataset.src;
            }
        });
    }, { root: scrollRoot, rootMargin: '1200px 0px' }) : null;

    function createTile(item, index) {
        const tile = document.createElement('div');
        tile.className = 'mosaic-tile loading'
            + (item.isVideo ? ' is-video' : '')
            + (item.hidden ? ' is-hidden' : '');
        tile.dataset.id = String(item.id);
        tile.dataset.index = String(index);

        const img = document.createElement('img');
        img.alt = item.name;
        img.decoding = 'async';
        if (item.thumbUrl) {
            img.addEventListener('load', () => {
                delete img.dataset.src;
                tile.classList.remove('loading');
                img.classList.add('loaded');
            });
            img.addEventListener('error', () => {
                // Not renderable by the daemon, daemon down or expired URL: ask Nextcloud once
                delete img.dataset.src;
                if (!img.dataset.fallback) {
                    img.dataset.fallback = '1';
                    img.src = corePreviewUrl(item);
                    return;
                }
                tile.classList.remove('loading');
                tile.classList.add('missing');
            });
            if (index < EAGER_TILES || !thumbObserver) {
                if (index < 24 && 'fetchPriority' in img) img.fetchPriority = 'high';
                img.src = item.thumbUrl;
            } else {
                img.dataset.src = item.thumbUrl;
                thumbObserver.observe(tile);
            }
        }
        tile.appendChild(img);

        if (item.isVideo) {
            const vBadge = document.createElement('span');
            vBadge.className = 'mosaic-badge-video';
            vBadge.textContent = T.videoBadge;
            tile.appendChild(vBadge);
        }

        if (item.shareUrl) {
            const sBadge = document.createElement('span');
            sBadge.className = 'mosaic-badge-shared';
            sBadge.textContent = '🔗';
            sBadge.title = T.sharedBadge;
            tile.appendChild(sBadge);
        }

        const veil = document.createElement('span');
        veil.className = 'mosaic-hidden-veil';
        veil.textContent = '🙈';
        tile.appendChild(veil);

        const hBadge = document.createElement('span');
        hBadge.className = 'mosaic-badge-hidden';
        hBadge.textContent = '🙈';
        hBadge.title = T.hiddenBadge;
        tile.appendChild(hBadge);

        const overlay = document.createElement('div');
        overlay.className = 'mosaic-tile-overlay';

        const nameEl = document.createElement('span');
        nameEl.className = 'mosaic-tile-name';
        nameEl.textContent = item.name;
        nameEl.title = item.relPath;

        const actions = document.createElement('div');
        actions.className = 'mosaic-tile-actions';

        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        hideBtn.className = 'mosaic-tile-hide' + (item.hidden ? ' is-flagged' : '');
        hideBtn.textContent = item.hidden ? '🙈' : '👁';
        hideBtn.title = item.hidden ? T.unhide : T.hide;
        hideBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleHideItem(item);
        });

        const shareBtn = document.createElement('button');
        shareBtn.type = 'button';
        shareBtn.className = 'mosaic-tile-share' + (item.shareUrl ? ' shared' : '');
        shareBtn.textContent = '🔗';
        shareBtn.title = item.shareUrl ? T.copyPublic : T.createPublic;
        shareBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            shareItem(item, false);
        });

        actions.appendChild(hideBtn);
        actions.appendChild(shareBtn);
        overlay.appendChild(nameEl);
        overlay.appendChild(actions);
        tile.appendChild(overlay);

        // A direct click opens hidden items too; stepping and preloading keep skipping them
        tile.addEventListener('click', () => openLightbox(index));

        return tile;
    }

    function chunkDistanceFromViewport(chunk) {
        const vh = window.innerHeight || 1000;
        let best = Infinity;
        for (const item of chunk) {
            const tile = state.tileMap.get(item.id);
            if (!tile) continue;
            const rect = tile.getBoundingClientRect();
            if (rect.bottom >= 0 && rect.top <= vh) return 0;
            const dist = rect.top > vh ? rect.top - vh : -rect.bottom;
            if (dist < best) best = dist;
        }
        return best;
    }

    async function fetchThumbChunk(chunk, gen, signal) {
        if (!chunk.length) return;
        const ids = chunk.map((it) => it.id).join(',');
        try {
            const resp = await fetch(`${apiBase}/api/thumbs?ids=${encodeURIComponent(ids)}`, {
                credentials: 'same-origin',
                signal,
            });
            if (gen !== state.requestGen) return;
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const map = data.thumbs || {};

            for (const item of chunk) {
                const tile = state.tileMap.get(item.id);
                if (!tile) continue;
                tile.classList.remove('loading');
                const dataUrl = map[String(item.id)];
                if (dataUrl) {
                    const img = tile.querySelector('img');
                    if (img) {
                        img.src = dataUrl;
                        img.classList.add('loaded');
                    }
                } else {
                    tile.classList.add('missing');
                }
            }
        } catch (err) {
            if ((err && err.name === 'AbortError') || gen !== state.requestGen) return;
            for (const item of chunk) {
                const tile = state.tileMap.get(item.id);
                if (tile) {
                    tile.classList.remove('loading');
                    tile.classList.add('missing');
                }
            }
        }
    }

    function pumpThumbQueue() {
        while (state.activeThumbWorkers < MAX_CONCURRENT_CHUNKS && state.thumbQueue.length > 0) {
            // Pick chunk closest to or inside viewport first
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let i = 0; i < state.thumbQueue.length; i += 1) {
                const entry = state.thumbQueue[i];
                if (entry.gen !== state.requestGen) continue;
                const d = chunkDistanceFromViewport(entry.chunk);
                if (d < bestDist) {
                    bestDist = d;
                    bestIdx = i;
                    if (d === 0 && !entry.isVideo) break;
                }
            }
            const next = state.thumbQueue.splice(bestIdx, 1)[0];
            if (!next || next.gen !== state.requestGen) continue;

            state.activeThumbWorkers += 1;
            fetchThumbChunk(next.chunk, next.gen, next.signal).finally(() => {
                state.activeThumbWorkers -= 1;
                pumpThumbQueue();
            });
        }
    }

    function enqueueThumbs(items, gen, signal) {
        // Fallback only for items that didn't receive a direct signed thumbUrl
        const needFallback = items.filter((it) => !it.thumbUrl);
        if (!needFallback.length) return;
        const photos = needFallback.filter((it) => !it.isVideo);
        const videos = needFallback.filter((it) => it.isVideo);
        for (let i = 0; i < photos.length; i += PHOTO_CHUNK_SIZE) {
            state.thumbQueue.push({ chunk: photos.slice(i, i + PHOTO_CHUNK_SIZE), gen, signal, isVideo: false });
        }
        for (let i = 0; i < videos.length; i += VIDEO_CHUNK_SIZE) {
            state.thumbQueue.push({ chunk: videos.slice(i, i + VIDEO_CHUNK_SIZE), gen, signal, isVideo: true });
        }
        pumpThumbQueue();
    }

    // Decides from the actual distance on every scroll. An observer only reports changes: if the end
    // of the list is still in range after a page has arrived, it would never fire again.
    function loadMoreIfNeeded() {
        if (state.loading || !state.hasMore || Date.now() < state.retryAt) return;
        const viewBottom = scrollRoot ? scrollRoot.getBoundingClientRect().bottom : window.innerHeight;
        if (sentinel.getBoundingClientRect().top <= viewBottom + PRELOAD_PX) {
            loadMore(false);
        }
    }

    let scrollCheckQueued = false;
    function queueLoadCheck() {
        if (scrollCheckQueued) return;
        scrollCheckQueued = true;
        requestAnimationFrame(() => {
            scrollCheckQueued = false;
            loadMoreIfNeeded();
        });
    }

    async function loadMore(reset) {
        if (reset) {
            if (state.abortCtrl) {
                try { state.abortCtrl.abort(); } catch (_) {}
            }
            state.abortCtrl = new AbortController();
            state.thumbQueue = [];
            state.requestGen += 1;
            state.items = [];
            state.tileMap.clear();
            state.offset = 0;
            state.total = 0;
            state.hasMore = true;
            state.loading = false;
            state.retryAt = 0;
            state.retryCount = 0;
            grid.innerHTML = '';
            if (thumbObserver) thumbObserver.disconnect();
        }
        if (state.loading || !state.hasMore) return;
        if (!state.abortCtrl) state.abortCtrl = new AbortController();

        const gen = state.requestGen;
        const signal = state.abortCtrl.signal;
        state.loading = true;
        statusEl.textContent = T.loading;

        const params = new URLSearchParams({
            offset: String(state.offset),
            limit: String(BATCH_SIZE),
            type: state.type,
            sort: state.sort,
            needTotal: state.offset === 0 ? '1' : '0',
        });
        if (state.q) params.set('q', state.q);

        try {
            const resp = await fetch(`${apiBase}/api/list?${params.toString()}`, {
                credentials: 'same-origin',
                signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]) : signal,
            });
            if (gen !== state.requestGen) return;
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            if (gen !== state.requestGen) return;
            state.retryCount = 0;

            if (typeof data.total === 'number') {
                state.total = data.total;
                countEl.textContent = `${state.total.toLocaleString(LOCALE)} ${T.files}`;
            }
            if (typeof data.hiddenCount === 'number') {
                state.hiddenCount = data.hiddenCount;
                updateHiddenToggleUI();
            }
            state.hasMore = Boolean(data.hasMore);

            const newItems = Array.isArray(data.items) ? data.items : [];
            const frag = document.createDocumentFragment();
            const startIndex = state.items.length;

            // Uploads during scrolling shift the offsets, the same item may come twice
            newItems.filter((item) => !state.tileMap.has(item.id)).forEach((item, i) => {
                state.items.push(item);
                const tile = createTile(item, startIndex + i);
                state.tileMap.set(item.id, tile);
                frag.appendChild(tile);
            });

            grid.appendChild(frag);
            state.offset += newItems.length;

            if (state.items.length === 0) {
                statusEl.textContent = T.noMatches;
            } else if (!state.hasMore) {
                statusEl.textContent = T.allShown(state.items.length.toLocaleString(LOCALE));
            } else {
                statusEl.textContent = '';
            }

            state.loading = false;
            enqueueThumbs(newItems, gen, signal);
            queueLoadCheck();
        } catch (err) {
            if (gen !== state.requestGen) return;
            state.loading = false;
            statusEl.textContent = `${T.loadError}${err.message}`;
            // Network hiccup or restart: go on by itself after 1, 2, 4... at most 30 seconds
            const delay = Math.min(30000, 1000 * 2 ** state.retryCount);
            state.retryCount += 1;
            state.retryAt = Date.now() + delay;
            setTimeout(() => {
                if (gen === state.requestGen) loadMoreIfNeeded();
            }, delay + 20);
        }
    }

    function renderShareBar(item) {
        if (item.shareUrl) {
            lbShareBar.hidden = false;
            lbShareUrl.value = item.shareUrl;
            lbOpen.href = item.shareUrl;
            lbShareBtn.textContent = T.btnCopyLink;
        } else {
            lbShareBar.hidden = true;
            lbShareUrl.value = '';
            lbOpen.removeAttribute('href');
            lbShareBtn.textContent = T.btnPublicShare;
        }
    }

    function preloadNeighbor(idx) {
        if (idx < 0 || idx >= state.items.length) return;
        const item = state.items[idx];
        if (!item || item.isVideo) return;
        const pre = new Image();
        if ('fetchPriority' in pre) pre.fetchPriority = 'low';
        pre.src = item.viewUrl || getMediaUrl(item);
    }

    function formatDuration(sec) {
        if (!isFinite(sec) || sec < 0) return '0:00';
        const total = Math.floor(sec);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        const ss = s < 10 ? `0${s}` : String(s);
        if (h > 0) {
            const mm = m < 10 ? `0${m}` : String(m);
            return `${h}:${mm}:${ss}`;
        }
        return `${m}:${ss}`;
    }

    function resolutionBadge(w, h) {
        const s = Math.min(w || 0, h || 0);
        if (s >= 2160) return '4K';
        if (s >= 1440) return '1440p';
        if (s >= 1080) return '1080p';
        if (s >= 720) return '720p';
        if (s >= 480) return '480p';
        return s > 0 ? `${s}p` : '';
    }

    function mountYouTubePlayer(item, currentIndex) {
        const wrap = document.createElement('div');
        wrap.className = 'mosaic-player';

        const video = document.createElement('video');
        video.playsInline = true;
        video.preload = 'auto';

        const spinner = document.createElement('div');
        spinner.className = 'mosaic-vspinner';

        const ctrl = document.createElement('div');
        ctrl.className = 'mosaic-vctrl';

        const seek = document.createElement('div');
        seek.className = 'mosaic-seek';
        const seekTrack = document.createElement('div');
        seekTrack.className = 'mosaic-seek-track';
        const seekFill = document.createElement('div');
        seekFill.className = 'mosaic-seek-fill';
        const seekThumb = document.createElement('div');
        seekThumb.className = 'mosaic-seek-thumb';
        const seekTip = document.createElement('div');
        seekTip.className = 'mosaic-seek-tip';
        seekTip.hidden = true;
        seekTrack.appendChild(seekFill);
        seekTrack.appendChild(seekThumb);
        seek.appendChild(seekTrack);
        seek.appendChild(seekTip);

        const row = document.createElement('div');
        row.className = 'mosaic-vrow';
        const left = document.createElement('div');
        left.className = 'mosaic-vleft';
        const right = document.createElement('div');
        right.className = 'mosaic-vright';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'mosaic-vbtn';
        playBtn.textContent = '⏸';
        playBtn.title = T.playPause;

        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'mosaic-vbtn';
        muteBtn.title = T.mute;

        const volSlider = document.createElement('input');
        volSlider.type = 'range';
        volSlider.className = 'mosaic-vol';
        volSlider.min = '0';
        volSlider.max = '1';
        volSlider.step = '0.05';

        try {
            const savedVol = parseFloat(localStorage.getItem(VOL_KEY));
            if (isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) video.volume = savedVol;
            const savedMute = localStorage.getItem(MUTE_KEY) === '1';
            video.muted = savedMute;
        } catch (_) {}
        volSlider.value = String(video.volume);
        const updateVolUI = () => {
            muteBtn.textContent = (video.muted || video.volume === 0) ? '🔇' : '🔊';
        };
        updateVolUI();

        const timeEl = document.createElement('span');
        timeEl.className = 'mosaic-vtime';
        timeEl.textContent = '0:00 / 0:00';

        const qSelect = document.createElement('select');
        qSelect.className = 'mosaic-qselect';
        qSelect.title = T.quality;

        const fsBtn = document.createElement('button');
        fsBtn.type = 'button';
        fsBtn.className = 'mosaic-vbtn';
        fsBtn.textContent = '⛶';
        fsBtn.title = T.fullscreen;

        left.appendChild(playBtn);
        left.appendChild(muteBtn);
        left.appendChild(volSlider);
        left.appendChild(timeEl);
        right.appendChild(qSelect);
        right.appendChild(fsBtn);
        row.appendChild(left);
        row.appendChild(right);
        ctrl.appendChild(seek);
        ctrl.appendChild(row);

        wrap.appendChild(video);
        wrap.appendChild(spinner);
        wrap.appendChild(ctrl);
        lbContent.appendChild(wrap);

        const pState = {
            duration: 0,
            seekOffset: 0,
            currentQ: '480',
            nativeMode: false,
            destroyed: false,
            fallbackTried: false,
            nativeTried: false,
            pendingSeek: null,
        };

        const isAlive = () => !pState.destroyed && state.lbIndex === currentIndex && !lb.hidden;

        // Rapid seeks (held J/L, repeated clicks) collapse into one new stream
        let seekTimer = null;
        let lastSeekAt = -Infinity;
        const cancelPendingSeek = () => {
            clearTimeout(seekTimer);
            pState.pendingSeek = null;
        };

        let idleTimer = null;
        let ctrlHovered = false;
        const scheduleIdleHide = () => {
            clearTimeout(idleTimer);
            if (!video.paused && !ctrlHovered && document.activeElement !== qSelect) {
                idleTimer = setTimeout(() => {
                    if (isAlive() && !video.paused && !ctrlHovered && document.activeElement !== qSelect) {
                        wrap.classList.add('idle');
                    }
                }, 2000);
            }
        };
        const wakeControls = () => {
            wrap.classList.remove('idle');
            scheduleIdleHide();
        };
        ['mousemove', 'pointermove', 'mousedown', 'touchstart'].forEach((ev) => {
            wrap.addEventListener(ev, wakeControls, { passive: true });
        });
        ctrl.addEventListener('mouseenter', () => {
            ctrlHovered = true;
            clearTimeout(idleTimer);
            wrap.classList.remove('idle');
        });
        ctrl.addEventListener('mouseleave', () => {
            ctrlHovered = false;
            scheduleIdleHide();
        });
        qSelect.addEventListener('focus', () => {
            clearTimeout(idleTimer);
            wrap.classList.remove('idle');
        });
        qSelect.addEventListener('blur', scheduleIdleHide);

        const currentTimeTotal = () => {
            if (pState.pendingSeek !== null) return pState.pendingSeek;
            const base = pState.nativeMode ? 0 : pState.seekOffset;
            return Math.max(0, Math.min(pState.duration || Infinity, base + (video.currentTime || 0)));
        };

        const updateTimeUI = () => {
            const cur = currentTimeTotal();
            const dur = pState.duration || video.duration || 0;
            if (isFinite(dur) && dur > 0) {
                const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
                seekFill.style.width = `${pct}%`;
                seekThumb.style.left = `${pct}%`;
                timeEl.textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;
            } else {
                timeEl.textContent = formatDuration(cur);
            }
        };

        const streamUrlFor = (q, ss) => {
            const sec = Math.max(0, ss || 0).toFixed(2);
            const qParam = q === 'orig' ? 'orig' : String(q);
            return `${item.videoStreamUrl}?ss=${sec}&q=${encodeURIComponent(qParam)}`;
        };

        const startStream = (q, ss) => {
            if (!isAlive()) return;
            pState.currentQ = String(q);
            pState.fallbackTried = false;
            cancelPendingSeek();
            spinner.hidden = false;

            if (q === 'orig') {
                pState.nativeMode = true;
                pState.nativeTried = true;
                pState.seekOffset = 0;
                const nativeUrl = getMediaUrl(item);
                const onMeta = () => {
                    if (!isAlive() || !pState.nativeMode) return;
                    if (video.videoWidth === 0) {
                        fallbackToVaapiOrig(ss);
                        return;
                    }
                    if (!pState.duration && isFinite(video.duration)) {
                        pState.duration = video.duration;
                    }
                    if (ss > 0.2) {
                        try { video.currentTime = ss; } catch (_) {}
                    }
                    updateTimeUI();
                };
                video.addEventListener('loadedmetadata', onMeta, { once: true });
                video.src = nativeUrl;
            } else {
                pState.nativeMode = false;
                pState.seekOffset = Math.max(0, ss || 0);
                video.src = streamUrlFor(q, pState.seekOffset);
            }
            video.load();
            video.play().catch(() => {});
            updateTimeUI();
        };

        const fallbackToVaapiOrig = (ss) => {
            if (!isAlive() || pState.fallbackTried || !item.videoStreamUrl) return;
            pState.fallbackTried = true;
            cancelPendingSeek();
            pState.nativeMode = false;
            pState.seekOffset = Math.max(0, ss || 0);
            spinner.hidden = false;
            video.src = streamUrlFor('orig', pState.seekOffset);
            video.load();
            video.play().catch(() => {});
            showToast(T.vaapiSwitched);
        };

        const commitSeek = () => {
            if (!isAlive()) return;
            pState.seekOffset = pState.pendingSeek;
            cancelPendingSeek();
            lastSeekAt = performance.now();
            video.src = streamUrlFor(pState.currentQ, pState.seekOffset);
            video.load();
            video.play().catch(() => {});
        };

        const seekTo = (targetSec) => {
            if (!isAlive()) return;
            const dur = pState.duration || video.duration || 0;
            const clamped = Math.max(0, dur > 0 ? Math.min(dur - 0.1, targetSec) : targetSec);
            if (pState.nativeMode) {
                try { video.currentTime = clamped; } catch (_) {}
                updateTimeUI();
            } else {
                cancelPendingSeek();
                pState.pendingSeek = clamped;
                spinner.hidden = false;
                updateTimeUI();
                if (performance.now() - lastSeekAt > 500) commitSeek();
                else seekTimer = setTimeout(commitSeek, 200);
            }
        };

        const togglePlay = () => {
            if (video.paused) video.play().catch(() => {});
            else video.pause();
        };

        const toggleMute = () => {
            video.muted = !video.muted;
            try { localStorage.setItem(MUTE_KEY, video.muted ? '1' : '0'); } catch (_) {}
            updateVolUI();
        };

        const toggleFs = () => {
            if (document.fullscreenElement === wrap) {
                document.exitFullscreen().catch(() => {});
            } else if (wrap.requestFullscreen) {
                wrap.requestFullscreen().catch(() => {});
            }
        };

        video.addEventListener('play', () => {
            playBtn.textContent = '⏸';
            scheduleIdleHide();
        });
        video.addEventListener('pause', () => {
            playBtn.textContent = '▶';
            clearTimeout(idleTimer);
            wrap.classList.remove('idle');
        });
        video.addEventListener('playing', () => {
            spinner.hidden = true;
            scheduleIdleHide();
        });
        video.addEventListener('canplay', () => { spinner.hidden = true; });
        video.addEventListener('waiting', () => { spinner.hidden = false; });
        video.addEventListener('timeupdate', updateTimeUI);
        video.addEventListener('error', () => {
            const at = currentTimeTotal();
            if (pState.nativeMode) {
                fallbackToVaapiOrig(at);
            } else if (!pState.nativeTried) {
                // Transcoder unavailable or signed URL expired: play the original file
                qSelect.value = 'orig';
                startStream('orig', at);
            } else {
                spinner.hidden = true;
            }
        });
        video.addEventListener('click', togglePlay);
        video.addEventListener('dblclick', toggleFs);
        playBtn.addEventListener('click', togglePlay);
        muteBtn.addEventListener('click', toggleMute);
        volSlider.addEventListener('input', () => {
            video.volume = parseFloat(volSlider.value);
            if (video.volume > 0 && video.muted) video.muted = false;
            try {
                localStorage.setItem(VOL_KEY, String(video.volume));
                localStorage.setItem(MUTE_KEY, video.muted ? '1' : '0');
            } catch (_) {}
            updateVolUI();
        });
        fsBtn.addEventListener('click', toggleFs);

        const secFromPointer = (clientX) => {
            const rect = seek.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
            const dur = pState.duration || video.duration || 0;
            return { ratio, sec: ratio * dur };
        };

        seek.addEventListener('mousemove', (e) => {
            const { ratio, sec } = secFromPointer(e.clientX);
            if ((pState.duration || video.duration || 0) > 0) {
                seekTip.hidden = false;
                seekTip.style.left = `${ratio * 100}%`;
                seekTip.textContent = formatDuration(sec);
            }
        });
        seek.addEventListener('mouseleave', () => { seekTip.hidden = true; });
        seek.addEventListener('click', (e) => {
            e.stopPropagation();
            const { sec } = secFromPointer(e.clientX);
            if ((pState.duration || video.duration || 0) > 0) {
                seekTo(sec);
            }
        });

        qSelect.addEventListener('change', () => {
            qSelect.blur();
            pState.nativeTried = false;
            startStream(qSelect.value, currentTimeTotal());
        });

        const populateQualities = (info) => {
            qSelect.innerHTML = '';
            const qs = Array.isArray(info && info.qualities) ? info.qualities : [];
            qs.forEach((q) => {
                const opt = document.createElement('option');
                opt.value = String(q);
                opt.textContent = `${q}p`;
                qSelect.appendChild(opt);
            });
            const origOpt = document.createElement('option');
            origOpt.value = 'orig';
            const badge = info ? resolutionBadge(info.width, info.height) : '';
            origOpt.textContent = badge ? `${T.original} (${badge})` : T.original;
            qSelect.appendChild(origOpt);
        };

        // Probe video metadata & start in default quality (480p if available, else orig)
        if (item.videoInfoUrl && item.videoStreamUrl) {
            fetch(item.videoInfoUrl, { credentials: 'same-origin' })
                .then((r) => (r.ok ? r.json() : null))
                .then((info) => {
                    if (!isAlive()) return;
                    if (info) {
                        pState.duration = info.duration || 0;
                        populateQualities(info);
                        const defQ = info.defaultQuality || '480';
                        qSelect.value = defQ;
                        startStream(defQ, 0);
                    } else {
                        populateQualities(null);
                        qSelect.value = 'orig';
                        startStream('orig', 0);
                    }
                })
                .catch(() => {
                    if (!isAlive()) return;
                    populateQualities(null);
                    qSelect.value = 'orig';
                    startStream('orig', 0);
                });
        } else {
            populateQualities(null);
            qSelect.value = 'orig';
            startStream('orig', 0);
        }

        return {
            togglePlay,
            toggleMute,
            toggleFs,
            seekDelta: (delta) => seekTo(currentTimeTotal() + delta),
            destroy: () => {
                pState.destroyed = true;
                clearTimeout(idleTimer);
                cancelPendingSeek();
                try { video.pause(); } catch (_) {}
                video.removeAttribute('src');
                try { video.load(); } catch (_) {}
            },
        };
    }

    function teardownPlayer() {
        if (state.playerCtrl) {
            state.playerCtrl.destroy();
            state.playerCtrl = null;
        }
        lbContent.innerHTML = '';
    }

    function renderLightbox() {
        const item = getActiveItem();
        if (!item) return;

        lbName.textContent = item.name;
        const parts = [];
        if (item.folder) parts.push(item.folder);
        const dt = formatDate(item.mtime);
        if (dt) parts.push(dt);
        const sz = formatSize(item.size);
        if (sz) parts.push(sz);
        if (state.lbIndex >= 0) {
            parts.push(`${state.lbIndex + 1} / ${state.total.toLocaleString(LOCALE)}`);
        }
        lbMeta.textContent = parts.join(' • ');

        const dlUrl = getDownloadUrl(item);
        lbDownload.href = dlUrl;
        lbDownload.setAttribute('download', item.name);

        renderShareBar(item);
        if (lbAi) {
            lbAi.innerHTML = '';
            const ai = item.ai;
            const hasTags = ai && Array.isArray(ai.tags) && ai.tags.length > 0;
            const hasDesc = ai && typeof ai.description === 'string' && ai.description.trim() !== '';
            const hasOcr = ai && typeof ai.ocr === 'string' && ai.ocr.trim() !== '';
            if (hasTags || hasDesc || hasOcr) {
                if (hasTags) {
                    const tagsWrap = document.createElement('div');
                    tagsWrap.className = 'mosaic-ai-tags';
                    ai.tags.forEach((tag) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'mosaic-ai-tag';
                        btn.textContent = `#${tag}`;
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            closeLightbox();
                            searchEl.value = tag;
                            state.q = tag;
                            loadMore(true);
                        });
                        tagsWrap.appendChild(btn);
                    });
                    lbAi.appendChild(tagsWrap);
                }
                if (hasDesc) {
                    const descEl = document.createElement('span');
                    descEl.className = 'mosaic-ai-desc';
                    descEl.textContent = ai.description.trim();
                    lbAi.appendChild(descEl);
                }
                if (hasOcr) {
                    const ocrText = ai.ocr.trim();
                    const ocrBtn = document.createElement('button');
                    ocrBtn.type = 'button';
                    ocrBtn.className = 'mosaic-btn mosaic-btn-small mosaic-ai-ocr-btn';
                    ocrBtn.textContent = T.ocrBtn;
                    const ocrBox = document.createElement('pre');
                    ocrBox.className = 'mosaic-ai-ocr-box';
                    ocrBox.textContent = ocrText;
                    ocrBox.hidden = true;
                    ocrBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        ocrBox.hidden = !ocrBox.hidden;
                    });
                    ocrBox.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const ok = await copyToClipboard(ocrText);
                        if (ok) showToast(T.ocrCopied);
                    });
                    lbAi.appendChild(ocrBtn);
                    lbAi.appendChild(ocrBox);
                }
                lbAi.hidden = false;
            } else {
                lbAi.hidden = true;
            }
        }
        if (lbHideBtn) {
            lbHideBtn.textContent = item.hidden ? T.unhideShort : T.hideShort;
        }
        teardownPlayer();

        const mediaUrl = getMediaUrl(item);
        const currentIndex = state.lbIndex;
        if (item.isVideo) {
            state.playerCtrl = mountYouTubePlayer(item, currentIndex);
        } else {
            const viewUrl = item.viewUrl || mediaUrl;
            const tile = state.tileMap.get(item.id);
            const tileImg = tile ? tile.querySelector('img.loaded') : null;

            const stack = document.createElement('div');
            stack.className = 'mosaic-img-stack';

            const hi = document.createElement('img');
            hi.className = 'mosaic-img-hi';
            hi.alt = item.name;

            let low = null;
            const lowSrc = (tileImg && tileImg.src) || item.thumbUrl || '';
            if (lowSrc) {
                low = document.createElement('img');
                low.className = 'mosaic-img-low';
                low.alt = '';
                low.src = lowSrc;
                stack.appendChild(low);
            }
            stack.appendChild(hi);
            lbContent.appendChild(stack);

            const reveal = () => {
                if (getActiveItem() !== item || lb.hidden) return;
                hi.classList.add('ready');
                if (state.lbIndex === currentIndex) preloadAround(currentIndex);
                if (low) {
                    setTimeout(() => {
                        if (low && low.parentNode) low.parentNode.removeChild(low);
                    }, 260);
                }
            };

            let fallbackUsed = false;
            hi.addEventListener('error', () => {
                if (getActiveItem() !== item || lb.hidden) return;
                if (!fallbackUsed && mediaUrl && hi.src !== mediaUrl && viewUrl !== mediaUrl) {
                    fallbackUsed = true;
                    hi.addEventListener('load', reveal, { once: true });
                    hi.src = mediaUrl;
                } else {
                    reveal();
                }
            });
            hi.src = viewUrl;
            if (hi.complete && hi.naturalWidth > 0) {
                hi.classList.add('ready');
                if (low && low.parentNode) low.parentNode.removeChild(low);
                if (state.lbIndex === currentIndex) preloadAround(currentIndex);
            } else if (typeof hi.decode === 'function') {
                hi.decode().then(reveal).catch(() => {
                    hi.addEventListener('load', reveal, { once: true });
                });
            } else {
                hi.addEventListener('load', reveal, { once: true });
            }
        }

        if (state.lbIndex >= 0) {
            lbPrev.disabled = findVisibleIndex(state.lbIndex, -1) < 0;
            lbNext.disabled = findVisibleIndex(state.lbIndex, 1) < 0 && !state.hasMore;
            // Neighbours must not compete with the picture on screen; images trigger this when shown
            if (item.isVideo) setTimeout(() => preloadAround(currentIndex), 800);
        } else {
            lbPrev.disabled = !state.standalonePrevId;
            lbNext.disabled = !state.standaloneNextId;
        }
    }

    function getActiveItem() {
        return state.lbIndex >= 0 ? state.items[state.lbIndex] : state.standaloneItem;
    }

    function parseUrlItemId(includeInitialData) {
        const sp = new URLSearchParams(window.location.search || '');
        const qVal = parseInt(sp.get('item') || '0', 10) || 0;
        if (qVal > 0) return qVal;
        if (includeInitialData) {
            const dVal = parseInt(root.dataset.initialItem || '0', 10) || 0;
            if (dVal > 0) return dVal;
        }
        const m = /^#item=(\d+)$/.exec(window.location.hash || '');
        return m ? (parseInt(m[1], 10) || 0) : 0;
    }

    function setUrlItem(id, push) {
        try {
            const u = new URL(window.location.href);
            if (u.searchParams.get('item') === String(id) && !u.hash) return;
            u.searchParams.set('item', String(id));
            u.hash = '';
            const nextUrl = u.pathname + u.search;
            if (push) {
                history.pushState({ mosaicItem: id }, '', nextUrl);
            } else {
                history.replaceState({ mosaicItem: id }, '', nextUrl);
            }
        } catch (_) {
            window.location.hash = `#item=${id}`;
        }
    }

    function clearUrlItem() {
        try {
            const u = new URL(window.location.href);
            const hadParam = u.searchParams.has('item');
            const hadHash = /^#item=\d+$/.test(u.hash || '');
            if (!hadParam && !hadHash) return;
            u.searchParams.delete('item');
            if (hadHash) u.hash = '';
            history.replaceState(null, '', u.pathname + u.search + u.hash);
        } catch (_) {
            if (/^#item=\d+$/.test(window.location.hash || '')) window.location.hash = '';
        }
    }

    function preloadAround(index) {
        if (state.lbIndex !== index || lb.hidden) return;
        const next = findVisibleIndex(index, 1);
        const next2 = next >= 0 ? findVisibleIndex(next, 1) : -1;
        [next, findVisibleIndex(index, -1), next2].forEach(preloadNeighbor);
    }

    function openLightbox(index) {
        if (index < 0 || index >= state.items.length) return;
        const wasClosed = lb.hidden;
        state.standaloneItem = null;
        state.standalonePrevId = null;
        state.standaloneNextId = null;
        state.lbIndex = index;
        lb.hidden = false;
        document.body.style.overflow = 'hidden';
        setUrlItem(state.items[index].id, wasClosed);
        renderLightbox();
    }

    async function openByFileId(fileid, push) {
        const id = parseInt(fileid, 10) || 0;
        if (id <= 0) return;
        const idx = state.items.findIndex((it) => it.id === id);
        if (idx >= 0) {
            openLightbox(idx);
            return;
        }
        try {
            const resp = await fetch(`${apiBase}/api/item/${id}`, { credentials: 'same-origin' });
            if (!resp.ok) {
                clearUrlItem();
                return;
            }
            const data = await resp.json();
            if (!data || !data.item) {
                clearUrlItem();
                return;
            }
            const wasClosed = lb.hidden;
            state.lbIndex = -1;
            state.standaloneItem = data.item;
            state.standalonePrevId = data.prevId || null;
            state.standaloneNextId = data.nextId || null;
            lb.hidden = false;
            document.body.style.overflow = 'hidden';
            setUrlItem(data.item.id, Boolean(push && wasClosed));
            renderLightbox();
        } catch (_) {
            // Keep page usable if deep-link fetch fails
        }
    }

    function closeLightbox(skipUrlClear) {
        teardownPlayer();
        lb.hidden = true;
        state.lbIndex = -1;
        state.standaloneItem = null;
        state.standalonePrevId = null;
        state.standaloneNextId = null;
        document.body.style.overflow = '';
        if (!skipUrlClear) clearUrlItem();
    }

    async function stepLightbox(delta) {
        if (state.lbIndex < 0) {
            if (!state.standaloneItem) return;
            const nextId = delta < 0 ? state.standalonePrevId : state.standaloneNextId;
            if (nextId) await openByFileId(nextId, false);
            return;
        }
        let target = findVisibleIndex(state.lbIndex, delta);
        while (target < 0 && delta > 0 && state.hasMore && !state.loading) {
            const prevLen = state.items.length;
            await loadMore(false);
            if (state.items.length === prevLen) break;
            target = findVisibleIndex(prevLen - 1, 1);
        }
        if (target < 0) return;
        state.lbIndex = target;
        setUrlItem(state.items[target].id, false);
        renderLightbox();
    }

    // Event bindings
    filterBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            filterBtns.forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.type = btn.dataset.type || 'all';
            loadMore(true);
        });
    });

    function applyTileSize(sz, persist) {
        const valid = (sz === 's' || sz === 'm' || sz === 'l') ? sz : 'm';
        sizeBtns.forEach((b) => b.classList.toggle('active', b.dataset.size === valid));
        grid.classList.remove('size-s', 'size-m', 'size-l');
        grid.classList.add(`size-${valid}`);
        if (persist) {
            try { localStorage.setItem(TILE_SIZE_KEY, valid); } catch (_) {}
        }
        queueLoadCheck();
    }

    sizeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            applyTileSize(btn.dataset.size || 'm', true);
        });
    });

    try {
        const savedSize = localStorage.getItem(TILE_SIZE_KEY);
        if (savedSize) applyTileSize(savedSize, false);
    } catch (_) {}

    sortEl.addEventListener('change', () => {
        state.sort = sortEl.value || 'newest';
        loadMore(true);
    });

    searchEl.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            state.q = searchEl.value.trim();
            loadMore(true);
        }, 250);
    });

    function resetHiddenOff() {
        state.showHidden = false;
        updateHiddenToggleUI();
        if (state.lbIndex >= 0 && state.items[state.lbIndex] && state.items[state.lbIndex].hidden) {
            closeLightbox();
        }
    }

    if (toggleHiddenBtn) {
        toggleHiddenBtn.addEventListener('click', () => {
            state.showHidden = !state.showHidden;
            updateHiddenToggleUI();
        });
    }

    window.addEventListener('pageshow', resetHiddenOff);

    const titleEl = root.querySelector('.mosaic-title');
    if (titleEl) {
        titleEl.addEventListener('click', () => {
            resetHiddenOff();
            const content = document.getElementById('content');
            if (content) content.scrollTop = 0;
            window.scrollTo(0, 0);
        });
    }

    document.querySelectorAll('#header a[href*="/apps/mosaic"], #appmenu a[href*="/apps/mosaic"]').forEach((link) => {
        link.addEventListener('click', resetHiddenOff);
    });

    if (lbHideBtn) {
        lbHideBtn.addEventListener('click', () => {
            const item = getActiveItem();
            if (item) toggleHideItem(item);
        });
    }

    lbClose.addEventListener('click', () => closeLightbox(false));
    lbPrev.addEventListener('click', () => stepLightbox(-1));
    lbNext.addEventListener('click', () => stepLightbox(1));

    lbShareBtn.addEventListener('click', () => {
        const item = getActiveItem();
        if (!item) return;
        shareItem(item, Boolean(item.shareUrl));
    });

    lbCopy.addEventListener('click', async () => {
        if (!lbShareUrl.value) return;
        const ok = await copyToClipboard(lbShareUrl.value);
        showToast(ok ? T.shareCopied : lbShareUrl.value);
    });

    lbRevoke.addEventListener('click', () => {
        const item = getActiveItem();
        if (!item) return;
        revokeShare(item);
    });

    lbContent.addEventListener('click', (e) => {
        if (e.target === lbContent) closeLightbox(false);
    });

    lb.addEventListener('touchstart', (e) => {
        // Sliders and buttons keep their own gestures; a second finger means pinch zoom
        const onControls = e.target.closest && e.target.closest('.mosaic-vctrl, .mosaic-lb-top, .mosaic-lb-sharebar');
        touchStart = e.touches.length === 1 && !onControls
            ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
            : null;
    }, { passive: true });
    lb.addEventListener('touchend', (e) => {
        const start = touchStart;
        touchStart = null;
        if (!start || !e.changedTouches.length) return;
        const dx = e.changedTouches[0].clientX - start.x;
        const dy = e.changedTouches[0].clientY - start.y;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) stepLightbox(dx < 0 ? 1 : -1);
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
        if (lb.hidden) return;
        if (e.key === 'Escape') {
            closeLightbox();
            return;
        }
        if (isShortcutBlocked(e)) return;
        if (e.key === 'ArrowRight') {
            stepLightbox(1);
        } else if (e.key === 'ArrowLeft') {
            stepLightbox(-1);
        } else if (e.key === 's' || e.key === 'S') {
            const item = getActiveItem();
            if (item) shareItem(item, Boolean(item.shareUrl));
        } else if (state.playerCtrl) {
            if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
                e.preventDefault();
                state.playerCtrl.togglePlay();
            } else if (e.key === 'j' || e.key === 'J') {
                state.playerCtrl.seekDelta(-5);
            } else if (e.key === 'l' || e.key === 'L') {
                state.playerCtrl.seekDelta(5);
            } else if (e.key === 'm' || e.key === 'M') {
                state.playerCtrl.toggleMute();
            } else if (e.key === 'f' || e.key === 'F') {
                state.playerCtrl.toggleFs();
            }
        }
    });

    // Infinite scroll (scroll events do not bubble, capture sees them from any scroll container)
    document.addEventListener('scroll', queueLoadCheck, { passive: true, capture: true });
    window.addEventListener('resize', queueLoadCheck, { passive: true });

    function syncFromUrl() {
        const id = parseUrlItemId(false);
        if (id > 0) {
            const cur = getActiveItem();
            if (!cur || cur.id !== id) {
                openByFileId(id, false);
            }
        } else if (!lb.hidden) {
            closeLightbox(true);
        }
    }
    window.addEventListener('hashchange', syncFromUrl);
    window.addEventListener('popstate', syncFromUrl);

    // Immediate load on page open (and restore deep-linked ?item=<id> immediately in parallel)
    const initialItemId = parseUrlItemId(true);
    loadMore(true);
    if (initialItemId > 0) {
        openByFileId(initialItemId, false);
    }
})();
