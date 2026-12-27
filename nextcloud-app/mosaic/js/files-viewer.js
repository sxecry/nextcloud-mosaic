(function () {
    'use strict';

    // Inside /apps/mosaic itself, mosaic.js handles everything directly.
    if (window.location.pathname.indexOf('/apps/mosaic') === 0) {
        return;
    }

    function detectIsHu() {
        const el = document.getElementById('initial-state-mosaic-lang');
        if (el && el.value) {
            try {
                const v = JSON.parse(atob(el.value));
                if (typeof v === 'string' && v) return v.toLowerCase().startsWith('hu');
            } catch (_) {}
        }
        return String(document.documentElement.lang || navigator.language || 'en')
            .toLowerCase()
            .startsWith('hu');
    }

    const IS_HU = detectIsHu();
    const LOCALE = IS_HU ? 'hu-HU' : 'en-US';
    const T = IS_HU ? {
        btnCopyLink: '🔗 Link másolása',
        btnPublicShare: '🔗 Publikus megosztás',
        publicLinkLabel: 'Publikus link:',
        copy: 'Másolás',
        open: 'Megnyitás',
        removeShare: 'Megosztás törlése',
        download: '⬇ Letöltés',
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
        btnCopyLink: '🔗 Copy link',
        btnPublicShare: '🔗 Public share',
        publicLinkLabel: 'Public link:',
        copy: 'Copy',
        open: 'Open',
        removeShare: 'Remove share',
        download: '⬇ Download',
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
        touchStartX: null,
    };

    function getRequestToken() {
        return (window.OC && window.OC.requestToken) ||
            (document.head && document.head.dataset && document.head.dataset.requesttoken) ||
            '';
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
        } else {
            d.shareBar.hidden = true;
            d.shareUrl.value = '';
            d.openLink.removeAttribute('href');
            d.shareBtn.textContent = T.btnPublicShare;
        }
    }

    async function shareItem(item, copyOnly) {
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
        teardownPlayer();
        if (state.dom) state.dom.lb.hidden = true;
        state.lbIndex = -1;
        document.body.style.overflow = '';
    }

    function mountYouTubePlayer(item, currentIndex) {
        const d = state.dom;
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
        wrap.appendChild(ctrl);
        d.content.appendChild(wrap);

        const pState = {
            duration: 0,
            seekOffset: 0,
            currentQ: '480',
            nativeMode: false,
            destroyed: false,
            fallbackTried: false,
        };

        const isAlive = () => !pState.destroyed && state.lbIndex === currentIndex && !d.lb.hidden;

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
            spinner.hidden = false;
            if (q === 'orig') {
                pState.nativeMode = true;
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
            video.play().catch(() => {});
            updateTimeUI();
        };

        const seekTo = (targetSec) => {
            if (!isAlive()) return;
            const dur = pState.duration || video.duration || 0;
            const clamped = Math.max(0, dur > 0 ? Math.min(dur - 0.1, targetSec) : targetSec);
            if (pState.nativeMode) {
                try { video.currentTime = clamped; } catch (_) {}
                updateTimeUI();
            } else {
                pState.seekOffset = clamped;
                spinner.hidden = false;
                video.src = streamUrlFor(pState.currentQ, clamped);
                video.load();
                video.play().catch(() => {});
                updateTimeUI();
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
            else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {});
        };

        video.addEventListener('play', () => { playBtn.textContent = '⏸'; scheduleIdleHide(); });
        video.addEventListener('pause', () => { playBtn.textContent = '▶'; clearTimeout(idleTimer); wrap.classList.remove('idle'); });
        video.addEventListener('playing', () => { spinner.hidden = true; scheduleIdleHide(); });
        video.addEventListener('canplay', () => { spinner.hidden = true; });
        video.addEventListener('waiting', () => { spinner.hidden = false; });
        video.addEventListener('timeupdate', updateTimeUI);
        video.addEventListener('error', () => {
            if (pState.nativeMode) fallbackToVaapiOrig(currentTimeTotal());
            else spinner.hidden = true;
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
        seek.addEventListener('click', (e) => {
            e.stopPropagation();
            const { sec } = secFromPointer(e.clientX);
            if ((pState.duration || video.duration || 0) > 0) seekTo(sec);
        });
        qSelect.addEventListener('change', () => {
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
        pre.src = item.viewUrl || getMediaUrl(item);
    }

    function renderLightbox() {
        const d = state.dom;
        const item = state.items[state.lbIndex];
        if (!item) return;

        d.name.textContent = item.name;
        const parts = [];
        if (item.folder) parts.push(item.folder);
        const dt = formatDate(item.mtime);
        if (dt) parts.push(dt);
        const sz = formatSize(item.size);
        if (sz) parts.push(sz);
        parts.push(`${state.lbIndex + 1} / ${state.items.length}`);
        d.meta.textContent = parts.join(' • ');

        d.download.href = getDownloadUrl(item);
        d.download.setAttribute('download', item.name);
        renderShareBar(item);
        teardownPlayer();

        const currentIndex = state.lbIndex;
        if (item.isVideo) {
            state.playerCtrl = mountYouTubePlayer(item, currentIndex);
        } else {
            const viewUrl = item.viewUrl || getMediaUrl(item);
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
            d.content.appendChild(stack);

            const reveal = () => {
                if (state.lbIndex !== currentIndex || d.lb.hidden) return;
                hi.classList.add('ready');
                if (low) {
                    setTimeout(() => {
                        if (low && low.parentNode) low.parentNode.removeChild(low);
                    }, 260);
                }
            };

            const fallbackUrl = getMediaUrl(item);
            let fallbackUsed = false;
            hi.addEventListener('error', () => {
                if (state.lbIndex !== currentIndex || d.lb.hidden) return;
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
                hi.classList.add('ready');
                if (low && low.parentNode) low.parentNode.removeChild(low);
            } else if (typeof hi.decode === 'function') {
                hi.decode().then(reveal).catch(() => {
                    hi.addEventListener('load', reveal, { once: true });
                });
            } else {
                hi.addEventListener('load', reveal, { once: true });
            }
        }

        d.prev.disabled = findVisibleIndex(state.lbIndex, -1) < 0;
        d.next.disabled = findVisibleIndex(state.lbIndex, 1) < 0;
        const nextVis = findVisibleIndex(state.lbIndex, 1);
        const prevVis = findVisibleIndex(state.lbIndex, -1);
        if (nextVis >= 0) preloadNeighbor(nextVis);
        if (prevVis >= 0) preloadNeighbor(prevVis);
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
            + `<button type="button" class="mosaic-btn mosaic-btn-share" data-act="share">${T.btnPublicShare}</button>`
            + `<a class="mosaic-btn" data-act="download" download>${T.download}</a>`
            + `<button type="button" class="mosaic-btn mosaic-btn-close" data-act="close" title="${T.closeTitle}">✕</button>`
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
            if (e.touches && e.touches.length === 1) state.touchStartX = e.touches[0].clientX;
        }, { passive: true });
        lb.addEventListener('touchend', (e) => {
            if (state.touchStartX === null || !e.changedTouches || !e.changedTouches.length) return;
            const dx = e.changedTouches[0].clientX - state.touchStartX;
            state.touchStartX = null;
            if (Math.abs(dx) > 55) stepLightbox(dx < 0 ? 1 : -1);
        }, { passive: true });

        document.addEventListener('keydown', (e) => {
            if (!state.dom || state.dom.lb.hidden) return;
            if (e.key === 'Escape') {
                closeLightbox();
            } else if (e.key === 'ArrowRight') {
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
            domRows.forEach((row) => {
                const fid = parseInt(row.getAttribute('data-cy-files-list-row-fileid') || row.getAttribute('data-id') || '0', 10) || 0;
                const rawName = row.getAttribute('data-cy-files-list-row-name') || row.getAttribute('data-file') || '';
                const base = String(rawName).split('/').pop().toLowerCase();
                if ((fileid > 0 && fid === fileid) || (targetBase && base === targetBase)) {
                    inFileTable = true;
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

            fetch(`/apps/mosaic/api/folder?${qs.toString()}`, { credentials: 'same-origin' })
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => {
                    if (!data || !Array.isArray(data.items) || !data.items.length) {
                        origOpen.apply(viewer, [opts]);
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
                    state.items = items;
                    state.lbIndex = newStart >= 0 ? newStart : 0;
                    state.dom.lb.hidden = false;
                    document.body.style.overflow = 'hidden';
                    renderLightbox();
                })
                .catch(() => {
                    origOpen.apply(viewer, [opts]);
                });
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
