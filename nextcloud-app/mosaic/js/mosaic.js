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
        hideShort: '👁',
        unhideShort: '🙈',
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
        btnCopyLink: '🔗',
        btnPublicShare: '🔗',
        playPause: 'Lejátszás / Szünet (Space)',
        mute: 'Némítás (M)',
        quality: 'Felbontás',
        fullscreen: 'Teljes képernyő (F)',
        original: 'Eredeti',
        vaapiSwitched: 'Hardveres VA-API streamre váltva',
        ocrBtn: '📝',
        ocrTitle: 'Felismert szöveg (OCR)',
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
        hideShort: '👁',
        unhideShort: '🙈',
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
        btnCopyLink: '🔗',
        btnPublicShare: '🔗',
        playPause: 'Play / Pause (Space)',
        mute: 'Mute (M)',
        quality: 'Quality',
        fullscreen: 'Fullscreen (F)',
        original: 'Original',
        vaapiSwitched: 'Switched to hardware VA-API stream',
        ocrBtn: '📝',
        ocrTitle: 'Detected text (OCR)',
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

    const PAGE_SIZE = 72;
    const LIST_TIMEOUT_MS = 20000;
    const PHOTO_CHUNK_SIZE = 8;
    const VIDEO_CHUNK_SIZE = 2;
    const MAX_CONCURRENT_CHUNKS = 6;
    const TILE_SIZE_KEY = 'mosaic_tile_size';
    const SCROLL_STATE_KEY = 'mosaic_scroll_state_v1';
    const VOL_KEY = 'mosaic_video_volume';
    const MUTE_KEY = 'mosaic_video_muted';
    const MIN_TILE = { s: 145, m: 215, l: 305 };
    const GRID_GAP = 5;
    const GRID_PAD_X = 10;
    const GRID_PAD_TOP = 8;
    const OVERSCAN_ROWS_ABOVE = 3;
    const OVERSCAN_ROWS_BELOW = 4;

    const toolbarEl = root.querySelector('.mosaic-toolbar');

    const state = {
        tileSizeKey: 'm',
        itemByIndex: new Map(),
        indexById: new Map(),
        loadedPages: new Set(),
        inflightPages: new Map(),
        renderedTiles: new Map(),
        tileMap: new Map(),
        pageRetryAt: new Map(),
        pageRetryCount: new Map(),
        total: 0,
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
        thumbQueue: [],
        activeThumbWorkers: 0,
        restoringScroll: false,
        layout: { cols: 1, tileSize: 215, rowPitch: 220, totalRows: 0, totalHeight: 0 },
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

            const curItem = getActiveItem();
            if (curItem && curItem.id === item.id) {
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
            const curItem = getActiveItem();
            if (curItem && curItem.id === item.id) {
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
        while (i >= 0 && i < state.total) {
            const it = state.itemByIndex.get(i);
            if (!it) return -1;
            if (isItemVisible(it)) return i;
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

            const curItem = getActiveItem();
            if (curItem && curItem.id === item.id) {
                if (item.hidden && !state.showHidden && state.lbIndex >= 0) {
                    const nextIdx = findVisibleIndex(state.lbIndex, 1);
                    const prevIdx = findVisibleIndex(state.lbIndex, -1);
                    if (nextIdx >= 0) {
                        state.lbIndex = nextIdx;
                        setUrlItem(state.itemByIndex.get(nextIdx).id, false);
                        renderLightbox();
                    } else if (prevIdx >= 0) {
                        state.lbIndex = prevIdx;
                        setUrlItem(state.itemByIndex.get(prevIdx).id, false);
                        renderLightbox();
                    } else {
                        closeLightbox();
                    }
                } else if (lbHideBtn) {
                    updateLbHideBtn(item);
                }
            } else if (state.lbIndex >= 0) {
                lbPrev.disabled = state.lbIndex <= 0;
                lbNext.disabled = state.lbIndex >= state.total - 1;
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
                tile.classList.remove('loading');
                img.classList.add('loaded');
            });
            img.addEventListener('error', () => {
                // Not renderable by the daemon, daemon down or expired URL: ask Nextcloud once
                if (!img.dataset.fallback) {
                    img.dataset.fallback = '1';
                    img.src = corePreviewUrl(item);
                    return;
                }
                tile.classList.remove('loading');
                tile.classList.add('missing');
            });
            img.src = item.thumbUrl;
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

    function getScrollTop() {
        if (scrollRoot) return scrollRoot.scrollTop || 0;
        return window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0;
    }

    function setScrollTop(y) {
        const target = Math.max(0, y || 0);
        if (scrollRoot) {
            scrollRoot.scrollTop = target;
        } else {
            window.scrollTo(0, target);
        }
    }

    function getViewportHeight() {
        return scrollRoot ? (scrollRoot.clientHeight || window.innerHeight || 900) : (window.innerHeight || 900);
    }

    function getGridTopOffset() {
        return toolbarEl ? toolbarEl.offsetHeight : 54;
    }

    function getAnchorFromScroll() {
        const { cols, rowPitch } = state.layout;
        if (cols < 1 || rowPitch < 1 || state.total <= 0) {
            return { anchorIdx: 0, rowOffsetPx: 0 };
        }
        const relY = Math.max(0, getScrollTop() - getGridTopOffset());
        const row = Math.max(0, Math.floor(relY / rowPitch));
        const anchorIdx = Math.min(state.total - 1, row * cols);
        const rowOffsetPx = Math.max(0, Math.round(relY - row * rowPitch));
        return { anchorIdx, rowOffsetPx };
    }

    function readSavedScrollState() {
        try {
            const raw = sessionStorage.getItem(SCROLL_STATE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return null;
            return {
                type: typeof parsed.type === 'string' ? parsed.type : 'all',
                sort: typeof parsed.sort === 'string' ? parsed.sort : 'newest',
                q: typeof parsed.q === 'string' ? parsed.q : '',
                anchorIdx: Math.max(0, parseInt(parsed.anchorIdx || '0', 10) || 0),
                rowOffsetPx: Math.max(0, parseInt(parsed.rowOffsetPx || '0', 10) || 0),
            };
        } catch (_) {
            return null;
        }
    }

    let saveScrollTimer = null;
    function saveScrollState(immediate) {
        if (state.restoringScroll) return;
        const doSave = () => {
            if (state.restoringScroll) return;
            const { anchorIdx, rowOffsetPx } = getAnchorFromScroll();
            try {
                sessionStorage.setItem(SCROLL_STATE_KEY, JSON.stringify({
                    type: state.type,
                    sort: state.sort,
                    q: state.q,
                    anchorIdx,
                    rowOffsetPx,
                }));
            } catch (_) {}
        };
        if (immediate) {
            clearTimeout(saveScrollTimer);
            doSave();
        } else {
            clearTimeout(saveScrollTimer);
            saveScrollTimer = setTimeout(doSave, 150);
        }
    }

    function computeLayout() {
        const rawW = grid.clientWidth || root.clientWidth || window.innerWidth || 1200;
        const isMobile = rawW <= 640;
        const gap = isMobile ? 3 : GRID_GAP;
        const padX = isMobile ? 4 : GRID_PAD_X;
        const padTop = isMobile ? 6 : GRID_PAD_TOP;
        const minMap = isMobile ? { s: 82, m: 112, l: 168 } : MIN_TILE;
        const minW = minMap[state.tileSizeKey] || (isMobile ? 112 : 215);
        const containerW = Math.max(200, rawW - padX * 2);
        const cols = Math.max(1, Math.floor((containerW + gap) / (minW + gap)));
        const tileSize = Math.floor((containerW - gap * (cols - 1)) / cols);
        const rowPitch = tileSize + gap;
        const totalRows = state.total > 0 ? Math.ceil(state.total / cols) : 0;
        const totalHeight = totalRows > 0 ? (padTop + totalRows * rowPitch + padTop) : 0;
        state.layout = { cols, tileSize, rowPitch, totalRows, totalHeight, gap, padX, padTop };
        grid.classList.add('virtual');
        grid.style.height = `${totalHeight}px`;
    }

    function positionTile(el, idx) {
        const { cols, tileSize, rowPitch, gap, padX, padTop } = state.layout;
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const x = padX + col * (tileSize + gap);
        const y = padTop + row * rowPitch;
        el.style.width = `${tileSize}px`;
        el.style.height = `${tileSize}px`;
        el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }

    function ensurePagesForRange(startIdx, endIdx) {
        if (state.total <= 0) return;
        const firstPage = Math.max(0, Math.floor(startIdx / PAGE_SIZE));
        const lastPage = Math.floor(endIdx / PAGE_SIZE);
        for (let p = firstPage; p <= lastPage; p += 1) {
            if (!state.loadedPages.has(p) && !state.inflightPages.has(p)) {
                const retryAt = state.pageRetryAt.get(p) || 0;
                if (Date.now() >= retryAt) {
                    fetchPage(p, false);
                }
            }
        }
    }

    function renderVirtualWindow() {
        const { cols, rowPitch, totalRows } = state.layout;
        if (totalRows === 0 || state.total === 0) {
            state.renderedTiles.forEach((el) => el.remove());
            state.renderedTiles.clear();
            state.tileMap.clear();
            return;
        }

        const vh = getViewportHeight();
        const relTop = getScrollTop() - getGridTopOffset();
        const firstVisRow = Math.max(0, Math.floor(relTop / rowPitch));
        const lastVisRow = Math.min(totalRows - 1, Math.ceil((relTop + vh) / rowPitch));
        const startRow = Math.max(0, firstVisRow - OVERSCAN_ROWS_ABOVE);
        const endRow = Math.min(totalRows - 1, lastVisRow + OVERSCAN_ROWS_BELOW);
        const startIdx = startRow * cols;
        const endIdx = Math.min(state.total - 1, (endRow + 1) * cols - 1);

        // Unmount tiles outside the active window
        for (const [idx, el] of state.renderedTiles.entries()) {
            if (idx < startIdx || idx > endIdx) {
                const fid = parseInt(el.dataset.id || '0', 10);
                if (fid > 0 && state.tileMap.get(fid) === el) {
                    state.tileMap.delete(fid);
                }
                const img = el.querySelector('img');
                if (img) img.removeAttribute('src');
                el.remove();
                state.renderedTiles.delete(idx);
            }
        }

        const frag = document.createDocumentFragment();
        for (let idx = startIdx; idx <= endIdx; idx += 1) {
            const item = state.itemByIndex.get(idx);
            const existing = state.renderedTiles.get(idx);
            if (item) {
                if (existing && existing.dataset.id === String(item.id)) {
                    positionTile(existing, idx);
                } else {
                    if (existing) existing.remove();
                    const tile = createTile(item, idx);
                    positionTile(tile, idx);
                    state.renderedTiles.set(idx, tile);
                    state.tileMap.set(item.id, tile);
                    frag.appendChild(tile);
                }
            } else if (existing) {
                positionTile(existing, idx);
            } else {
                const ph = document.createElement('div');
                ph.className = 'mosaic-tile loading mosaic-placeholder';
                ph.dataset.index = String(idx);
                positionTile(ph, idx);
                state.renderedTiles.set(idx, ph);
                frag.appendChild(ph);
            }
        }
        if (frag.childNodes.length > 0) {
            grid.appendChild(frag);
        }

        ensurePagesForRange(startIdx, endIdx);
    }

    let scrollCheckQueued = false;
    function queueLoadCheck() {
        if (scrollCheckQueued) return;
        scrollCheckQueued = true;
        requestAnimationFrame(() => {
            scrollCheckQueued = false;
            renderVirtualWindow();
            saveScrollState(false);
        });
    }

    function fetchPage(page, needTotal) {
        if (state.loadedPages.has(page)) return Promise.resolve();
        if (state.inflightPages.has(page)) return state.inflightPages.get(page);
        if (!state.abortCtrl) state.abortCtrl = new AbortController();

        const gen = state.requestGen;
        const signal = state.abortCtrl.signal;
        const offset = page * PAGE_SIZE;

        const params = new URLSearchParams({
            offset: String(offset),
            limit: String(PAGE_SIZE),
            type: state.type,
            sort: state.sort,
            needTotal: needTotal ? '1' : '0',
        });
        if (state.q) params.set('q', state.q);

        const promise = (async () => {
            try {
                const resp = await fetch(`${apiBase}/api/list?${params.toString()}`, {
                    credentials: 'same-origin',
                    signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]) : signal,
                });
                if (gen !== state.requestGen) return;
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                if (gen !== state.requestGen) return;

                state.pageRetryCount.delete(page);
                state.pageRetryAt.delete(page);
                state.loadedPages.add(page);

                if (typeof data.total === 'number') {
                    state.total = data.total;
                    countEl.textContent = `${state.total.toLocaleString(LOCALE)} ${T.files}`;
                }
                if (typeof data.hiddenCount === 'number') {
                    state.hiddenCount = data.hiddenCount;
                    updateHiddenToggleUI();
                }

                const newItems = Array.isArray(data.items) ? data.items : [];
                newItems.forEach((item, i) => {
                    const idx = offset + i;
                    state.itemByIndex.set(idx, item);
                    state.indexById.set(item.id, idx);
                });

                if (state.total === 0) {
                    statusEl.textContent = T.noMatches;
                } else {
                    statusEl.textContent = '';
                }

                computeLayout();
                renderVirtualWindow();
                enqueueThumbs(newItems, gen, signal);
            } catch (err) {
                if (gen !== state.requestGen) return;
                if (err && err.name === 'AbortError') return;
                const count = state.pageRetryCount.get(page) || 0;
                const delay = Math.min(30000, 1000 * 2 ** count);
                state.pageRetryCount.set(page, count + 1);
                state.pageRetryAt.set(page, Date.now() + delay);
                if (state.total === 0) statusEl.textContent = `${T.loadError}${err.message}`;
                setTimeout(() => {
                    if (gen === state.requestGen) queueLoadCheck();
                }, delay + 20);
            } finally {
                if (gen === state.requestGen) {
                    state.inflightPages.delete(page);
                }
            }
        })();

        state.inflightPages.set(page, promise);
        return promise;
    }

    async function loadMore(reset, restoreAnchorIdx, restoreRowOffsetPx) {
        if (!reset) {
            queueLoadCheck();
            return;
        }
        if (state.abortCtrl) {
            try { state.abortCtrl.abort(); } catch (_) {}
        }
        state.abortCtrl = new AbortController();
        state.thumbQueue = [];
        state.requestGen += 1;
        state.itemByIndex.clear();
        state.indexById.clear();
        state.loadedPages.clear();
        state.inflightPages.clear();
        state.renderedTiles.clear();
        state.tileMap.clear();
        state.pageRetryAt.clear();
        state.pageRetryCount.clear();
        state.total = 0;
        grid.innerHTML = '';
        grid.style.height = '0px';
        statusEl.textContent = T.loading;

        const wantAnchor = Math.max(0, parseInt(restoreAnchorIdx || '0', 10) || 0);
        const wantOffset = Math.max(0, parseInt(restoreRowOffsetPx || '0', 10) || 0);
        const initialPage = Math.floor(wantAnchor / PAGE_SIZE);
        const gen = state.requestGen;

        state.restoringScroll = wantAnchor > 0 || wantOffset > 0;
        try {
            await fetchPage(initialPage, true);
            if (gen !== state.requestGen) return;

            if (wantAnchor >= state.total && state.total > 0) {
                const lastPage = Math.floor((state.total - 1) / PAGE_SIZE);
                if (!state.loadedPages.has(lastPage)) {
                    await fetchPage(lastPage, false);
                    if (gen !== state.requestGen) return;
                }
            }

            computeLayout();
            if (wantAnchor > 0 || wantOffset > 0) {
                const clampedAnchor = state.total > 0 ? Math.min(state.total - 1, wantAnchor) : 0;
                const row = Math.floor(clampedAnchor / Math.max(1, state.layout.cols));
                const y = getGridTopOffset() + row * state.layout.rowPitch + wantOffset;
                setScrollTop(y);
            } else {
                setScrollTop(0);
            }
            renderVirtualWindow();
        } finally {
            state.restoringScroll = false;
            saveScrollState(true);
        }
    }

    function updateLbHideBtn(item) {
        if (!lbHideBtn) return;
        const hidden = Boolean(item && item.hidden);
        lbHideBtn.textContent = hidden ? T.unhideShort : T.hideShort;
        const label = hidden ? T.unhide : T.hide;
        lbHideBtn.title = label;
        lbHideBtn.setAttribute('aria-label', label);
        lbHideBtn.classList.toggle('is-flagged', hidden);
    }

    function renderShareBar(item) {
        if (item.shareUrl) {
            lbShareBar.hidden = false;
            lbShareUrl.value = item.shareUrl;
            lbOpen.href = item.shareUrl;
            lbShareBtn.textContent = T.btnCopyLink;
            lbShareBtn.title = T.copyPublic;
            lbShareBtn.setAttribute('aria-label', T.copyPublic);
            lbShareBtn.classList.add('is-shared');
        } else {
            lbShareBar.hidden = true;
            lbShareUrl.value = '';
            lbOpen.removeAttribute('href');
            lbShareBtn.textContent = T.btnPublicShare;
            lbShareBtn.title = T.createPublic;
            lbShareBtn.setAttribute('aria-label', T.createPublic);
            lbShareBtn.classList.remove('is-shared');
        }
    }

    function preloadNeighbor(idx) {
        if (idx < 0 || idx >= state.total) return;
        const item = state.itemByIndex.get(idx);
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
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.preload = 'auto';

        const spinner = document.createElement('div');
        spinner.className = 'mosaic-vspinner';

        const bigPlay = document.createElement('button');
        bigPlay.type = 'button';
        bigPlay.className = 'mosaic-big-play';
        bigPlay.textContent = '▶';
        bigPlay.hidden = true;
        bigPlay.setAttribute('aria-label', T.playPause);

        const seekToast = document.createElement('div');
        seekToast.className = 'mosaic-seek-toast';
        seekToast.hidden = true;
        let seekToastTimer = null;
        const flashSeekToast = (side, text) => {
            seekToast.className = `mosaic-seek-toast ${side}`;
            seekToast.textContent = text;
            seekToast.hidden = false;
            clearTimeout(seekToastTimer);
            seekToastTimer = setTimeout(() => { seekToast.hidden = true; }, 650);
        };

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
        wrap.appendChild(bigPlay);
        wrap.appendChild(seekToast);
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
            video.play().catch(() => {
                if (isAlive()) bigPlay.hidden = false;
            });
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
                wrap.requestFullscreen().catch(() => {
                    if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
                });
            } else if (video.webkitEnterFullscreen) {
                video.webkitEnterFullscreen();
            }
        };

        video.addEventListener('play', () => {
            playBtn.textContent = '⏸';
            bigPlay.hidden = true;
            scheduleIdleHide();
        });
        video.addEventListener('pause', () => {
            playBtn.textContent = '▶';
            if (!video.seeking) bigPlay.hidden = false;
            clearTimeout(idleTimer);
            wrap.classList.remove('idle');
        });
        video.addEventListener('playing', () => {
            spinner.hidden = true;
            bigPlay.hidden = true;
            scheduleIdleHide();
        });
        bigPlay.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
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
        let lastTapTime = 0;
        let lastTapZone = '';
        let singleTapTimer = null;
        let touchHandled = false;
        video.addEventListener('touchend', (e) => {
            if (!e.changedTouches || !e.changedTouches.length) return;
            touchHandled = true;
            setTimeout(() => { touchHandled = false; }, 350);
            const t = e.changedTouches[0];
            const rect = video.getBoundingClientRect();
            const relX = (t.clientX - rect.left) / Math.max(1, rect.width);
            const zone = relX < 0.33 ? 'left' : (relX > 0.67 ? 'right' : 'center');
            const now = Date.now();
            if (now - lastTapTime < 280 && zone === lastTapZone) {
                clearTimeout(singleTapTimer);
                lastTapTime = 0;
                if (zone === 'left') {
                    seekTo(currentTimeTotal() - 10);
                    flashSeekToast('left', '⏪ -10s');
                } else if (zone === 'right') {
                    seekTo(currentTimeTotal() + 10);
                    flashSeekToast('right', '⏩ +10s');
                } else {
                    toggleFs();
                }
                return;
            }
            lastTapTime = now;
            lastTapZone = zone;
            const wasIdle = wrap.classList.contains('idle');
            clearTimeout(singleTapTimer);
            singleTapTimer = setTimeout(() => {
                if (wasIdle) {
                    wakeControls();
                } else {
                    togglePlay();
                }
            }, 240);
        }, { passive: true });
        video.addEventListener('click', () => { if (!touchHandled) togglePlay(); });
        video.addEventListener('dblclick', () => { if (!touchHandled) toggleFs(); });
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
        let touchDragging = false;
        let dragSec = 0;
        const updateSeekPreview = (clientX) => {
            const { ratio, sec } = secFromPointer(clientX);
            dragSec = sec;
            seekFill.style.width = `${ratio * 100}%`;
            seekThumb.style.left = `${ratio * 100}%`;
            if ((pState.duration || video.duration || 0) > 0) {
                seekTip.hidden = false;
                seekTip.style.left = `${ratio * 100}%`;
                seekTip.textContent = formatDuration(sec);
            }
        };
        seek.addEventListener('touchstart', (e) => {
            if (!e.touches || !e.touches.length) return;
            e.stopPropagation();
            touchDragging = true;
            clearTimeout(idleTimer);
            wrap.classList.remove('idle');
            updateSeekPreview(e.touches[0].clientX);
        }, { passive: true });
        seek.addEventListener('touchmove', (e) => {
            if (!touchDragging || !e.touches || !e.touches.length) return;
            e.stopPropagation();
            e.preventDefault();
            updateSeekPreview(e.touches[0].clientX);
        }, { passive: false });
        seek.addEventListener('touchend', (e) => {
            if (!touchDragging) return;
            e.stopPropagation();
            touchDragging = false;
            seekTip.hidden = true;
            if ((pState.duration || video.duration || 0) > 0) seekTo(dragSec);
            scheduleIdleHide();
        }, { passive: true });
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
            lbAi.classList.remove('ocr-open');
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
                        btn.textContent = tag;
                        btn.title = tag;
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
                    const descText = ai.description.trim();
                    const descEl = document.createElement('span');
                    descEl.className = 'mosaic-ai-desc';
                    descEl.textContent = descText;
                    descEl.title = descText;
                    lbAi.appendChild(descEl);
                }
                if (hasOcr) {
                    const ocrText = ai.ocr.trim();
                    const ocrBtn = document.createElement('button');
                    ocrBtn.type = 'button';
                    ocrBtn.className = 'mosaic-btn mosaic-btn-icon mosaic-ai-ocr-btn';
                    ocrBtn.textContent = T.ocrBtn;
                    ocrBtn.title = T.ocrTitle;
                    ocrBtn.setAttribute('aria-label', T.ocrTitle);
                    const ocrBox = document.createElement('pre');
                    ocrBox.className = 'mosaic-ai-ocr-box';
                    ocrBox.textContent = ocrText;
                    ocrBox.hidden = true;
                    ocrBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        ocrBox.hidden = !ocrBox.hidden;
                        lbAi.classList.toggle('ocr-open', !ocrBox.hidden);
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
        updateLbHideBtn(item);
        teardownPlayer();

        const mediaUrl = getMediaUrl(item);
        const currentIndex = state.lbIndex;
        if (item.isVideo) {
            state.playerCtrl = mountYouTubePlayer(item, currentIndex);
        } else {
            const viewUrl = getOptimalViewUrl(item, false);
            const tile = state.tileMap.get(item.id);
            const tileImg = tile ? tile.querySelector('img.loaded') : null;

            const stack = document.createElement('div');
            stack.className = 'mosaic-img-stack';

            const hi = document.createElement('img');
            hi.className = 'mosaic-img-hi';
            hi.alt = item.name;

            resetImgZoom();
            const applyZoomTransform = () => {
                if (imgZoomState.scale <= 1) {
                    hi.style.transform = '';
                    hi.classList.remove('zoomed');
                } else {
                    hi.style.transform = `translate3d(${imgZoomState.x}px, ${imgZoomState.y}px, 0) scale(${imgZoomState.scale})`;
                    hi.classList.add('zoomed');
                }
            };
            let lastImgTap = 0;
            let tapTimer = null;
            let panStart = null;
            hi.addEventListener('touchstart', (e) => {
                if (e.touches.length === 1 && imgZoomState.scale > 1) {
                    panStart = {
                        x: e.touches[0].clientX - imgZoomState.x,
                        y: e.touches[0].clientY - imgZoomState.y,
                    };
                } else {
                    panStart = null;
                }
            }, { passive: true });
            hi.addEventListener('touchmove', (e) => {
                if (panStart && e.touches.length === 1 && imgZoomState.scale > 1) {
                    e.stopPropagation();
                    e.preventDefault();
                    imgZoomState.x = e.touches[0].clientX - panStart.x;
                    imgZoomState.y = e.touches[0].clientY - panStart.y;
                    applyZoomTransform();
                }
            }, { passive: false });
            hi.addEventListener('touchend', (e) => {
                if (panStart) {
                    panStart = null;
                    return;
                }
                if (e.changedTouches.length !== 1) return;
                const now = Date.now();
                if (now - lastImgTap < 280) {
                    clearTimeout(tapTimer);
                    lastImgTap = 0;
                    if (imgZoomState.scale > 1) {
                        resetImgZoom();
                    } else {
                        imgZoomState.scale = 2;
                        imgZoomState.x = 0;
                        imgZoomState.y = 0;
                        lb.classList.add('chrome-hidden');
                        const fullUrl = getOptimalViewUrl(item, true);
                        if (fullUrl && hi.src !== fullUrl && item.viewUrl) hi.src = fullUrl;
                    }
                    applyZoomTransform();
                } else {
                    lastImgTap = now;
                    tapTimer = setTimeout(() => {
                        if (imgZoomState.scale <= 1) {
                            lb.classList.toggle('chrome-hidden');
                        }
                    }, 260);
                }
            }, { passive: true });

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
            lbPrev.disabled = state.lbIndex <= 0;
            lbNext.disabled = state.lbIndex >= state.total - 1;
            // Neighbours must not compete with the picture on screen; images trigger this when shown
            if (item.isVideo) setTimeout(() => preloadAround(currentIndex), 800);
        } else {
            lbPrev.disabled = !state.standalonePrevId;
            lbNext.disabled = !state.standaloneNextId;
        }
    }

    function getActiveItem() {
        return state.lbIndex >= 0 ? (state.itemByIndex.get(state.lbIndex) || null) : state.standaloneItem;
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

    function getOptimalViewUrl(item, forceFull) {
        const raw = item.viewUrl || getMediaUrl(item);
        if (!forceFull && item.viewUrl && Math.min(window.innerWidth, window.innerHeight) <= 768) {
            return raw.replace('?w=2560', '?w=1280');
        }
        return raw;
    }

    let imgZoomState = { scale: 1, x: 0, y: 0 };
    function resetImgZoom() {
        imgZoomState = { scale: 1, x: 0, y: 0 };
    }

    function openLightbox(index) {
        const item = state.itemByIndex.get(index);
        if (!item) return;
        const wasClosed = lb.hidden;
        state.standaloneItem = null;
        state.standalonePrevId = null;
        state.standaloneNextId = null;
        state.lbIndex = index;
        resetImgZoom();
        lb.classList.remove('chrome-hidden');
        lb.hidden = false;
        document.body.style.overflow = 'hidden';
        setUrlItem(item.id, wasClosed);
        renderLightbox();
    }

    async function openByFileId(fileid, push) {
        const id = parseInt(fileid, 10) || 0;
        if (id <= 0) return;
        const idx = state.indexById.get(id);
        if (typeof idx === 'number' && state.itemByIndex.has(idx)) {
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
        resetImgZoom();
        lb.classList.remove('chrome-hidden');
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
        let target = -1;
        let i = state.lbIndex + delta;
        while (i >= 0 && i < state.total) {
            let cand = state.itemByIndex.get(i);
            if (!cand) {
                const p = Math.floor(i / PAGE_SIZE);
                await fetchPage(p, false);
                cand = state.itemByIndex.get(i);
                if (!cand) break;
            }
            if (isItemVisible(cand)) {
                target = i;
                break;
            }
            i += delta;
        }
        if (target < 0) return;
        const targetItem = state.itemByIndex.get(target);
        if (!targetItem) return;
        state.lbIndex = target;
        setUrlItem(targetItem.id, false);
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
        const anchor = state.total > 0 ? getAnchorFromScroll() : { anchorIdx: 0, rowOffsetPx: 0 };
        state.tileSizeKey = valid;
        sizeBtns.forEach((b) => b.classList.toggle('active', b.dataset.size === valid));
        grid.classList.remove('size-s', 'size-m', 'size-l');
        grid.classList.add(`size-${valid}`);
        if (persist) {
            try { localStorage.setItem(TILE_SIZE_KEY, valid); } catch (_) {}
        }
        if (state.total > 0) {
            computeLayout();
            const row = Math.floor(anchor.anchorIdx / Math.max(1, state.layout.cols));
            setScrollTop(getGridTopOffset() + row * state.layout.rowPitch + anchor.rowOffsetPx);
            renderVirtualWindow();
            saveScrollState(true);
        }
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
        const cur = getActiveItem();
        if (cur && cur.hidden) {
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
        if (imgZoomState.scale > 1) {
            touchStart = null;
            return;
        }
        // Sliders and buttons keep their own gestures; a second finger means pinch zoom
        const onControls = e.target.closest && e.target.closest('.mosaic-vctrl, .mosaic-lb-top, .mosaic-lb-sharebar, .mosaic-lb-ai, .mosaic-seek');
        touchStart = e.touches.length === 1 && !onControls
            ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
            : null;
    }, { passive: true });
    lb.addEventListener('touchend', (e) => {
        const start = touchStart;
        touchStart = null;
        if (!start || !e.changedTouches.length || imgZoomState.scale > 1) return;
        const dx = e.changedTouches[0].clientX - start.x;
        const dy = e.changedTouches[0].clientY - start.y;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) {
            stepLightbox(dx < 0 ? 1 : -1);
        } else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5) {
            closeLightbox(false);
        }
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

    // Virtual scrolling listeners (scroll events do not bubble, capture sees them from any scroll container)
    document.addEventListener('scroll', queueLoadCheck, { passive: true, capture: true });
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (state.total <= 0) return;
            const anchor = getAnchorFromScroll();
            computeLayout();
            const row = Math.floor(anchor.anchorIdx / Math.max(1, state.layout.cols));
            setScrollTop(getGridTopOffset() + row * state.layout.rowPitch + anchor.rowOffsetPx);
            renderVirtualWindow();
        }, 80);
    }, { passive: true });
    window.addEventListener('beforeunload', () => saveScrollState(true));
    window.addEventListener('pagehide', () => saveScrollState(true));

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

    if ('scrollRestoration' in history) {
        try { history.scrollRestoration = 'manual'; } catch (_) {}
    }

    // Restore saved filter/sort/search and scroll anchor from sessionStorage (skips fetching earlier pages on F5!)
    const saved = readSavedScrollState();
    let initialAnchor = 0;
    let initialOffsetPx = 0;
    if (saved) {
        state.type = (saved.type === 'image' || saved.type === 'video') ? saved.type : 'all';
        state.sort = saved.sort === 'uploaded' ? 'uploaded' : 'newest';
        state.q = saved.q || '';
        filterBtns.forEach((b) => b.classList.toggle('active', (b.dataset.type || 'all') === state.type));
        sortEl.value = state.sort;
        searchEl.value = state.q;
        initialAnchor = saved.anchorIdx;
        initialOffsetPx = saved.rowOffsetPx;
    }

    const initialItemId = parseUrlItemId(true);
    loadMore(true, initialAnchor, initialOffsetPx);
    if (initialItemId > 0) {
        openByFileId(initialItemId, false);
    }
})();
