(function () {
    'use strict';

    // Inside /apps/mosaic itself, mosaic.js handles everything directly.
    if (window.location.pathname.indexOf('/apps/mosaic') === 0) {
        return;
    }

    function initialState(key) {
        const el = document.getElementById(`initial-state-mosaic-${key}`);
        try {
            return el && el.value ? JSON.parse(atob(el.value)) : null;
        } catch (_) {
            return null;
        }
    }

    function detectIsHu() {
        return String(initialState('lang') || document.documentElement.lang || navigator.language || 'en')
            .toLowerCase()
            .startsWith('hu');
    }

    const IS_HU = detectIsHu();
    const LOCALE = IS_HU ? 'hu-HU' : 'en-US';
    const T = IS_HU ? {
        btnCopyLink: '🔗',
        btnPublicShare: '🔗',
        shareTitleCopy: 'Publikus link másolása',
        shareTitleCreate: 'Publikus megosztás (S)',
        publicLinkLabel: 'Publikus link:',
        copy: 'Másolás',
        open: 'Megnyitás',
        removeShare: 'Megosztás törlése',
        download: '⬇',
        downloadTitle: 'Letöltés',
        closeTitle: 'Bezárás (Esc)',
        prev: 'Előző',
        next: 'Következő',
        shareCopied: 'Publikus link vágólapra másolva!',
        shareError: 'Megosztási hiba: ',
        shareRemoved: 'Publikus megosztás törölve.',
        errorPrefix: 'Hiba: ',
        quality: 'Felbontás',
        original: 'Eredeti',
        vaapiSwitched: 'Hardveres VA-API streamre váltva',
    } : {
        btnCopyLink: '🔗',
        btnPublicShare: '🔗',
        shareTitleCopy: 'Copy public link',
        shareTitleCreate: 'Public share (S)',
        publicLinkLabel: 'Public link:',
        copy: 'Copy',
        open: 'Open',
        removeShare: 'Remove share',
        download: '⬇',
        downloadTitle: 'Download',
        closeTitle: 'Close (Esc)',
        prev: 'Previous',
        next: 'Next',
        shareCopied: 'Public link copied to clipboard!',
        shareError: 'Share error: ',
        shareRemoved: 'Public share removed.',
        errorPrefix: 'Error: ',
        quality: 'Quality',
        original: 'Original',
        vaapiSwitched: 'Switched to hardware VA-API stream',
    };

    const MEDIA_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif|tiff?|mp4|mkv|webm|mov|avi|m4v|3gp|mpeg|mpg)$/i;
    const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|avi|m4v|3gp|mpeg|mpg|wmv)$/i;
    const VOL_KEY = 'mosaic_video_volume';
    const MUTE_KEY = 'mosaic_video_muted';

    const state = {
        items: [],
        lbIndex: -1,
        apiBase: '/apps/mosaic',
        davBase: '',
        playerCtrl: null,
        dom: null,
        toastTimer: null,
        touchStart: null,
        openToken: 0,
    };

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
            return `${state.apiBase}/api/view/${item.id}`;
        }
        return `${state.davBase}/${encodeRelPath(item.relPath)}`;
    }

    function getDownloadUrl(item) {
        return `${state.davBase}/${encodeRelPath(item.relPath)}`;
    }

    function isMediaOpen(opts) {
        if (!opts || typeof opts !== 'object') return false;
        const fi = opts.fileInfo || {};
        const mime = String(fi.mime || fi.mimetype || '').toLowerCase();
        if (mime.startsWith('image/') && mime !== 'image/svg+xml') return true;
        if (mime.startsWith('video/')) return true;
        const name = String(opts.path || fi.filename || fi.basename || fi.path || '');
        return MEDIA_EXT_RE.test(name);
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

    function showToast(msg, isError) {
        ensureDOM();
        const t = state.dom.toast;
        t.textContent = msg;
        t.classList.toggle('error', Boolean(isError));
        t.hidden = false;
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
    }

    async function copyToClipboard(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (_) {}
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
        document.body.removeChild(ta);
        return ok;
    }

    function renderShareBar(item) {
        const d = state.dom;
        if (item.shareUrl) {
            d.shareBar.hidden = false;
            d.shareUrl.value = item.shareUrl;
            d.openLink.href = item.shareUrl;
            d.shareBtn.textContent = T.btnCopyLink;
            d.shareBtn.title = T.shareTitleCopy;
            d.shareBtn.setAttribute('aria-label', T.shareTitleCopy);
        } else {
            d.shareBar.hidden = true;
            d.shareUrl.value = '';
            d.openLink.removeAttribute('href');
            d.shareBtn.textContent = T.btnPublicShare;
            d.shareBtn.title = T.shareTitleCreate;
            d.shareBtn.setAttribute('aria-label', T.shareTitleCreate);
        }
    }

    async function shareItem(item, copyOnly) {
        if (item.id <= 0) return;
        if (copyOnly && item.shareUrl) {
            const ok = await copyToClipboard(item.shareUrl);
            showToast(ok ? T.shareCopied : item.shareUrl);
            return;
        }
        try {
            const resp = await fetch(`${state.apiBase}/api/share/${item.id}`, {
                method: 'POST',
                headers: {
                    'requesttoken': getRequestToken(),
                    'OCS-APIREQUEST': 'true',
                },
                credentials: 'same-origin',
            });
            const data = await resp.json();
            if (!resp.ok || !data.url) throw new Error(data.error || `HTTP ${resp.status}`);
            item.shareUrl = data.url;
            if (state.items[state.lbIndex] && state.items[state.lbIndex].id === item.id) {
                renderShareBar(item);
            }
            const ok = await copyToClipboard(data.url);
            showToast(ok ? T.shareCopied : data.url);
        } catch (err) {
            showToast(`${T.shareError}${err.message}`, true);
        }
    }

    async function revokeShare(item) {
        try {
            const resp = await fetch(`${state.apiBase}/api/share/${item.id}`, {
                method: 'DELETE',
                headers: {
                    'requesttoken': getRequestToken(),
                    'OCS-APIREQUEST': 'true',
                },
                credentials: 'same-origin',
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            item.shareUrl = null;
            if (state.items[state.lbIndex] && state.items[state.lbIndex].id === item.id) {
                renderShareBar(item);
            }
            showToast(T.shareRemoved);
        } catch (err) {
            showToast(`${T.errorPrefix}${err.message}`, true);
        }
    }

    function teardownPlayer() {
        if (state.playerCtrl) {
            state.playerCtrl.destroy();
            state.playerCtrl = null;
        }
        if (state.dom) state.dom.content.innerHTML = '';
    }

    function closeLightbox() {
        state.openToken += 1;
        teardownPlayer();
        if (state.dom) state.dom.lb.hidden = true;
        state.lbIndex = -1;
        document.body.style.overflow = '';
    }

    // By id: the index changes when the folder listing replaces the single clicked item
    function isCurrent(item) {
        const cur = state.items[state.lbIndex];
        return Boolean(cur) && cur.id === item.id && !state.dom.lb.hidden;
    }

    function mountYouTubePlayer(item) {
        const d = state.dom;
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

        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'mosaic-vbtn';

        const volSlider = document.createElement('input');
        volSlider.type = 'range';
        volSlider.className = 'mosaic-vol';
        volSlider.min = '0';
        volSlider.max = '1';
        volSlider.step = '0.05';
        try {
            const savedVol = parseFloat(localStorage.getItem(VOL_KEY));
            if (isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) video.volume = savedVol;
            video.muted = localStorage.getItem(MUTE_KEY) === '1';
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
        d.content.appendChild(wrap);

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

        const isAlive = () => !pState.destroyed && isCurrent(item);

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

        const streamUrlFor = (q, ss) =>
            `${item.videoStreamUrl}?ss=${Math.max(0, ss || 0).toFixed(2)}&q=${encodeURIComponent(q === 'orig' ? 'orig' : String(q))}`;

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
                video.addEventListener('loadedmetadata', () => {
                    if (!isAlive() || !pState.nativeMode) return;
                    if (video.videoWidth === 0) {
                        fallbackToVaapiOrig(ss);
                        return;
                    }
                    if (!pState.duration && isFinite(video.duration)) pState.duration = video.duration;
                    if (ss > 0.2) { try { video.currentTime = ss; } catch (_) {} }
                    updateTimeUI();
                }, { once: true });
                video.src = getMediaUrl(item);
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
            if (document.fullscreenElement === wrap) document.exitFullscreen().catch(() => {});
            else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => { if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); });
            else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
        };

        video.addEventListener('play', () => { playBtn.textContent = '⏸'; bigPlay.hidden = true; scheduleIdleHide(); });
        video.addEventListener('pause', () => { playBtn.textContent = '▶'; if (!video.seeking) bigPlay.hidden = false; clearTimeout(idleTimer); wrap.classList.remove('idle'); });
        video.addEventListener('playing', () => { spinner.hidden = true; bigPlay.hidden = true; scheduleIdleHide(); });
        bigPlay.addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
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
                if (wasIdle) wakeControls();
                else togglePlay();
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
            return { ratio, sec: ratio * (pState.duration || video.duration || 0) };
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
            if ((pState.duration || video.duration || 0) > 0) seekTo(sec);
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

    function preloadNeighbor(idx) {
        if (idx < 0 || idx >= state.items.length) return;
        const item = state.items[idx];
        if (!item || item.isVideo) return;
        const pre = new Image();
        if ('fetchPriority' in pre) pre.fetchPriority = 'low';
        pre.src = item.viewUrl || getMediaUrl(item);
    }

    function preloadAround(item) {
        if (!isCurrent(item)) return;
        [findVisibleIndex(state.lbIndex, 1), findVisibleIndex(state.lbIndex, -1)].forEach(preloadNeighbor);
    }

    function renderInfo(item) {
        const d = state.dom;
        d.name.textContent = item.name;
        const parts = [];
        if (item.folder) parts.push(item.folder);
        const dt = formatDate(item.mtime);
        if (dt) parts.push(dt);
        const sz = formatSize(item.size);
        if (sz) parts.push(sz);
        if (!item.provisional) parts.push(`${state.lbIndex + 1} / ${state.items.length}`);
        d.meta.textContent = parts.join(' • ');

        d.download.href = getDownloadUrl(item);
        d.download.setAttribute('download', item.name);
        renderShareBar(item);
        d.shareBtn.disabled = item.id <= 0;
        d.prev.disabled = findVisibleIndex(state.lbIndex, -1) < 0;
        d.next.disabled = findVisibleIndex(state.lbIndex, 1) < 0;
    }

    function renderImage(item) {
        const rawViewUrl = item.viewUrl || getMediaUrl(item);
        const viewUrl = (!item.isVideo && item.viewUrl && Math.min(window.innerWidth, window.innerHeight) <= 768)
            ? rawViewUrl.replace('?w=2560', '?w=1280')
            : rawViewUrl;
        const stack = document.createElement('div');
        stack.className = 'mosaic-img-stack';

        let low = null;
        if (item.thumbUrl) {
            low = document.createElement('img');
            low.className = 'mosaic-img-low';
            low.alt = '';
            low.src = item.thumbUrl;
            stack.appendChild(low);
        }

        const hi = document.createElement('img');
        hi.className = 'mosaic-img-hi';
        hi.alt = item.name;
        stack.appendChild(hi);
        state.dom.content.appendChild(stack);

        const reveal = () => {
            if (!isCurrent(item)) return;
            hi.classList.add('ready');
            preloadAround(item);
            if (low) {
                setTimeout(() => low.remove(), 260);
            }
        };

        const fallbackUrl = getMediaUrl(item);
        let fallbackUsed = false;
        hi.addEventListener('error', () => {
            if (!isCurrent(item)) return;
            if (!fallbackUsed && fallbackUrl && viewUrl !== fallbackUrl) {
                fallbackUsed = true;
                hi.addEventListener('load', reveal, { once: true });
                hi.src = fallbackUrl;
            } else {
                reveal();
            }
        });
        hi.src = viewUrl;
        if (hi.complete && hi.naturalWidth > 0) {
            reveal();
        } else if (typeof hi.decode === 'function') {
            hi.decode().then(reveal).catch(() => {
                hi.addEventListener('load', reveal, { once: true });
            });
        } else {
            hi.addEventListener('load', reveal, { once: true });
        }
    }

    function renderLightbox() {
        const item = state.items[state.lbIndex];
        if (!item) return;

        renderInfo(item);
        teardownPlayer();

        if (item.provisional && (item.isVideo || item.id <= 0)) {
            // Stream URLs / the file id only arrive with the folder listing
            const spinner = document.createElement('div');
            spinner.className = 'mosaic-vspinner';
            state.dom.content.appendChild(spinner);
        } else if (item.isVideo) {
            state.playerCtrl = mountYouTubePlayer(item);
            setTimeout(() => preloadAround(item), 800);
        } else {
            renderImage(item);
        }
    }

    // Everything known about the clicked file before the server has answered
    function provisionalItem(path, fileid) {
        const relPath = path.replace(/^\/+/, '');
        const name = relPath.split('/').pop();
        const ext = name.split('.').pop().toLowerCase();
        const preview = (size) => `${state.apiBase}/api/preview?fileId=${fileid}&x=${size}&y=${size}`;
        return {
            provisional: true,
            id: fileid > 0 ? fileid : -1,
            name,
            relPath,
            folder: relPath.split('/').slice(0, -1).join('/'),
            isVideo: VIDEO_EXT_RE.test(name),
            needsConvert: /^(heic|heif|tiff?)$/.test(ext),
            thumbUrl: fileid > 0 ? preview(256) : null,
            viewUrl: fileid > 0 && ext !== 'gif' ? preview(2560) : null,
            shareUrl: null,
        };
    }

    function showItems(items, index) {
        const before = state.dom.lb.hidden ? null : state.items[state.lbIndex];
        state.items = items;
        state.lbIndex = index;
        state.dom.lb.hidden = false;
        document.body.style.overflow = 'hidden';
        const item = items[index];
        if (before && before.provisional && before.id === item.id && !item.isVideo) {
            // The picture is already on screen (or loading), only the context is new
            if (before.shareUrl) item.shareUrl = before.shareUrl;
            renderInfo(item);
            if (state.dom.content.querySelector('.mosaic-img-hi.ready')) preloadAround(item);
            return;
        }
        renderLightbox();
    }

    function findVisibleIndex(fromIndex, delta) {
        let i = fromIndex + delta;
        while (i >= 0 && i < state.items.length) {
            if (!state.items[i] || !state.items[i].hidden) return i;
            i += delta;
        }
        return -1;
    }

    function stepLightbox(delta) {
        const next = findVisibleIndex(state.lbIndex, delta);
        if (next < 0) return;
        state.lbIndex = next;
        renderLightbox();
    }

    function ensureDOM() {
        if (state.dom) return;

        const lb = document.createElement('div');
        lb.id = 'mosaic-files-lightbox';
        lb.className = 'mosaic-lightbox';
        lb.hidden = true;

        lb.innerHTML =
            '<div class="mosaic-lb-top">'
            + '<div class="mosaic-lb-info">'
            + '<div class="mosaic-lb-name"></div>'
            + '<div class="mosaic-lb-meta"></div>'
            + '</div>'
            + '<div class="mosaic-lb-actions">'
            + `<button type="button" class="mosaic-btn mosaic-btn-icon mosaic-btn-share" data-act="share" title="${T.shareTitleCreate}" aria-label="${T.shareTitleCreate}">${T.btnPublicShare}</button>`
            + `<a class="mosaic-btn mosaic-btn-icon" data-act="download" download title="${T.downloadTitle}" aria-label="${T.downloadTitle}">${T.download}</a>`
            + `<button type="button" class="mosaic-btn mosaic-btn-icon mosaic-btn-close" data-act="close" title="${T.closeTitle}" aria-label="${T.closeTitle}">✕</button>`
            + '</div>'
            + '</div>'
            + '<div class="mosaic-lb-sharebar" hidden>'
            + `<span class="mosaic-sharebar-label">${T.publicLinkLabel}</span>`
            + '<input type="text" readonly>'
            + `<button type="button" class="mosaic-btn mosaic-btn-small" data-act="copy">${T.copy}</button>`
            + `<a class="mosaic-btn mosaic-btn-small" data-act="open" target="_blank" rel="noopener">${T.open}</a>`
            + `<button type="button" class="mosaic-btn mosaic-btn-small mosaic-btn-danger" data-act="revoke">${T.removeShare}</button>`
            + '</div>'
            + '<div class="mosaic-lb-stage">'
            + `<button type="button" class="mosaic-lb-nav mosaic-lb-prev" aria-label="${T.prev}">‹</button>`
            + '<div class="mosaic-lb-content"></div>'
            + `<button type="button" class="mosaic-lb-nav mosaic-lb-next" aria-label="${T.next}">›</button>`
            + '</div>';

        const toast = document.createElement('div');
        toast.className = 'mosaic-toast';
        toast.hidden = true;

        document.body.appendChild(lb);
        document.body.appendChild(toast);

        state.dom = {
            lb,
            toast,
            name: lb.querySelector('.mosaic-lb-name'),
            meta: lb.querySelector('.mosaic-lb-meta'),
            shareBtn: lb.querySelector('[data-act="share"]'),
            download: lb.querySelector('[data-act="download"]'),
            close: lb.querySelector('[data-act="close"]'),
            shareBar: lb.querySelector('.mosaic-lb-sharebar'),
            shareUrl: lb.querySelector('.mosaic-lb-sharebar input'),
            copyBtn: lb.querySelector('[data-act="copy"]'),
            openLink: lb.querySelector('[data-act="open"]'),
            revokeBtn: lb.querySelector('[data-act="revoke"]'),
            content: lb.querySelector('.mosaic-lb-content'),
            prev: lb.querySelector('.mosaic-lb-prev'),
            next: lb.querySelector('.mosaic-lb-next'),
        };

        state.dom.close.addEventListener('click', closeLightbox);
        state.dom.prev.addEventListener('click', () => stepLightbox(-1));
        state.dom.next.addEventListener('click', () => stepLightbox(1));
        state.dom.shareBtn.addEventListener('click', () => {
            const item = state.items[state.lbIndex];
            if (item) shareItem(item, Boolean(item.shareUrl));
        });
        state.dom.copyBtn.addEventListener('click', async () => {
            if (!state.dom.shareUrl.value) return;
            const ok = await copyToClipboard(state.dom.shareUrl.value);
            showToast(ok ? T.shareCopied : state.dom.shareUrl.value);
        });
        state.dom.revokeBtn.addEventListener('click', () => {
            const item = state.items[state.lbIndex];
            if (item) revokeShare(item);
        });
        state.dom.content.addEventListener('click', (e) => {
            if (e.target === state.dom.content) closeLightbox();
        });
        lb.addEventListener('touchstart', (e) => {
            // Sliders and buttons keep their own gestures; a second finger means pinch zoom
            const onControls = e.target.closest && e.target.closest('.mosaic-vctrl, .mosaic-lb-top, .mosaic-lb-sharebar');
            state.touchStart = e.touches.length === 1 && !onControls
                ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
                : null;
        }, { passive: true });
        lb.addEventListener('touchend', (e) => {
            const start = state.touchStart;
            state.touchStart = null;
            if (!start || !e.changedTouches.length) return;
            const dx = e.changedTouches[0].clientX - start.x;
            const dy = e.changedTouches[0].clientY - start.y;
            if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5) stepLightbox(dx < 0 ? 1 : -1);
        }, { passive: true });

        document.addEventListener('keydown', (e) => {
            if (!state.dom || state.dom.lb.hidden) return;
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
                const item = state.items[state.lbIndex];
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
    }

    // Files flagged as hidden in Mosaic: blur their previews in the Files list, grid and in the
    // recommendations strip. Rules keyed by file id keep working while the virtual list recycles rows.
    const hiddenSheet = 'adoptedStyleSheets' in document ? new CSSStyleSheet() : null;

    function applyHiddenIds(ids) {
        if (!hiddenSheet || !Array.isArray(ids)) return;
        const valid = ids.map(Number).filter((id) => Number.isInteger(id) && id > 0);
        if (!valid.length) {
            hiddenSheet.replaceSync('');
            return;
        }
        const rows = `:is(${valid.map((id) => `tr[data-cy-files-list-row-fileid="${id}"]`).join(',')})`;
        const recs = `:is(${valid.map((id) => `[aria-describedby="recommendation-description-${id}"]`).join(',')})`;
        const box = '.files-list__row-icon-preview-container';
        hiddenSheet.replaceSync(`
            ${rows} ${box} > * { filter: blur(6px) brightness(0.55) !important; transform: scale(1.3); }
            .files-list--grid ${rows} ${box} > * { filter: blur(24px) brightness(0.4) !important; }
            .files-list--grid ${rows} ${box}::after {
                content: "🙈"; position: absolute; inset: 0; display: flex;
                align-items: center; justify-content: center; font-size: 30px; pointer-events: none;
            }
            ${recs} .thumbnail { filter: blur(6px) brightness(0.55) !important; clip-path: inset(0 round 4px); }
        `);
    }

    if (hiddenSheet) {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, hiddenSheet];
        applyHiddenIds(initialState('hidden'));
        // The flag may have been changed on a Mosaic tab in the meantime
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible') return;
            fetch(`${state.apiBase}/api/hidden`, { credentials: 'same-origin' })
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => { if (data) applyHiddenIds(data.ids); })
                .catch(() => {});
        });
    }

    let lastClickInRec = false;
    document.addEventListener('pointerdown', (e) => {
        const el = e.target && e.target.closest ? e.target : null;
        lastClickInRec = Boolean(el && el.closest('.recommendations, .files-recommendations, .recommendation, [class*="recommendation"]'));
    }, true);

    function detectFilesTableSort() {
        const th = document.querySelector('th[aria-sort="ascending"], th[aria-sort="descending"]');
        if (!th) return null;
        const dir = th.getAttribute('aria-sort') === 'ascending' ? 'asc' : 'desc';
        const key = `${th.id || ''} ${th.className || ''} ${th.getAttribute('data-cy-files-list-column') || ''} ${th.textContent || ''}`;
        if (/size|méret/i.test(key)) return { sort: 'size', dir };
        if (/mtime|modif|módosít/i.test(key)) return { sort: 'mtime', dir };
        if (/name|név/i.test(key)) return { sort: 'name', dir };
        return null;
    }

    function hookViewer() {
        const viewer = window.OCA && window.OCA.Viewer;
        if (!viewer || typeof viewer.open !== 'function') return false;
        if (viewer.open.__mosaicWrapped) return true;

        const origOpen = viewer.open.bind(viewer);
        const wrappedOpen = function (opts) {
            if (!isMediaOpen(opts)) {
                return origOpen.apply(this, arguments);
            }

            const fi = (opts && opts.fileInfo) || {};
            const attrs = fi.attributes || {};
            const fileid = parseInt(fi.fileid || fi.id || attrs.fileid || '0', 10) || 0;
            const path = String((opts && opts.path) || fi.filename || fi.path || '');
            const targetBase = path.split('/').pop().toLowerCase();

            const qs = new URLSearchParams();
            if (fileid > 0) qs.set('fileid', String(fileid));
            if (path) qs.set('path', path);

            const list = Array.isArray(opts && opts.list) ? opts.list : [];
            const domRows = document.querySelectorAll('tr[data-cy-files-list-row-fileid], tr[data-id]');
            let inFileTable = false;
            let rowFileid = 0;
            domRows.forEach((row) => {
                const fid = parseInt(row.getAttribute('data-cy-files-list-row-fileid') || row.getAttribute('data-id') || '0', 10) || 0;
                const rawName = row.getAttribute('data-cy-files-list-row-name') || row.getAttribute('data-file') || '';
                const base = String(rawName).split('/').pop().toLowerCase();
                if ((fileid > 0 && fid === fileid) || (targetBase && base === targetBase)) {
                    inFileTable = true;
                    rowFileid = fid;
                }
            });

            const fromRecommendations = lastClickInRec || (!inFileTable && list.length <= 1);
            const orderById = new Map();
            const orderByName = new Map();

            if (fromRecommendations) {
                // Recommendations strip: newest first so Right arrow goes toward older items
                qs.set('sort', 'mtime');
                qs.set('dir', 'desc');
                if (list.length > 1) {
                    list.forEach((f, idx) => {
                        if (!f || typeof f !== 'object') return;
                        const fa = f.attributes || {};
                        const fid = parseInt(f.fileid || f.id || fa.fileid || '0', 10) || 0;
                        if (fid > 0 && !orderById.has(fid)) orderById.set(fid, idx);
                        const rawName = String(f.basename || f.name || f.filename || f.path || '');
                        const base = rawName.split('/').pop().toLowerCase();
                        if (base && !orderByName.has(base)) orderByName.set(base, idx);
                    });
                }
            } else {
                const tableSort = detectFilesTableSort();
                qs.set('sort', tableSort ? tableSort.sort : 'mtime');
                qs.set('dir', tableSort ? tableSort.dir : 'desc');
                if (list.length > 1) {
                    list.forEach((f, idx) => {
                        if (!f || typeof f !== 'object') return;
                        const fa = f.attributes || {};
                        const fid = parseInt(f.fileid || f.id || fa.fileid || '0', 10) || 0;
                        if (fid > 0 && !orderById.has(fid)) orderById.set(fid, idx);
                        const rawName = String(f.basename || f.name || f.filename || f.path || '');
                        const base = rawName.split('/').pop().toLowerCase();
                        if (base && !orderByName.has(base)) orderByName.set(base, idx);
                    });
                } else {
                    domRows.forEach((row, idx) => {
                        const fid = parseInt(row.getAttribute('data-cy-files-list-row-fileid') || row.getAttribute('data-id') || '0', 10) || 0;
                        if (fid > 0 && !orderById.has(fid)) orderById.set(fid, idx);
                        const rawName = row.getAttribute('data-cy-files-list-row-name') || row.getAttribute('data-file') || '';
                        const base = String(rawName).split('/').pop().toLowerCase();
                        if (base && !orderByName.has(base)) orderByName.set(base, idx);
                    });
                }
            }

            // Open right away with the clicked file, the folder listing follows
            state.openToken += 1;
            const token = state.openToken;
            const uid = (window.OC && window.OC.currentUser) || '';
            if (path && uid) {
                ensureDOM();
                state.davBase = `${window.location.origin}/remote.php/dav/files/${encodeURIComponent(uid)}`;
                // Recommendations may share a name with a row of the current folder
                const knownId = fileid || (fromRecommendations ? 0 : rowFileid);
                showItems([provisionalItem(path, knownId)], 0);
            }
            const useOriginalViewer = () => {
                if (token !== state.openToken) return;
                if (state.dom) closeLightbox();
                origOpen.apply(viewer, [opts]);
            };

            fetch(`/apps/mosaic/api/folder?${qs.toString()}`, { credentials: 'same-origin' })
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                    if (token !== state.openToken) return;
                    if (!data || !Array.isArray(data.items) || !data.items.length) {
                        useOriginalViewer();
                        return;
                    }
                    const items = data.items;
                    const targetItem = items[typeof data.startIndex === 'number' ? data.startIndex : 0];
                    const targetId = (targetItem && targetItem.id) || fileid;

                    if (orderById.size > 0 || orderByName.size > 0) {
                        let matchedCount = 0;
                        const ranked = items.map((it, idx) => {
                            if (orderById.has(it.id)) {
                                matchedCount += 1;
                                return { it, rank: orderById.get(it.id) };
                            }
                            const base = String(it.name || '').toLowerCase();
                            if (base && orderByName.has(base)) {
                                matchedCount += 1;
                                return { it, rank: orderByName.get(base) };
                            }
                            return { it, rank: 1000000 + idx };
                        });
                        if (matchedCount >= 2) {
                            ranked
                                .sort((a, b) => a.rank - b.rank)
                                .forEach((entry, idx) => { items[idx] = entry.it; });
                        }
                    }

                    const newStart = items.findIndex((it) => it.id === targetId);
                    ensureDOM();
                    state.apiBase = data.apiBase || '/apps/mosaic';
                    state.davBase = data.davBase || '';
                    showItems(items, newStart >= 0 ? newStart : 0);
                })
                .catch(useOriginalViewer);
        };
        wrappedOpen.__mosaicWrapped = true;
        viewer.open = wrappedOpen;
        return true;
    }

    if (!hookViewer()) {
        let tries = 0;
        const timer = setInterval(() => {
            tries += 1;
            if (hookViewer() || tries > 80) {
                clearInterval(timer);
            }
        }, 150);
    }
})();
