(function () {
    'use strict';

    const root = document.getElementById('mosaic-public-root');
    if (!root) return;

    const IS_HU = String(root.dataset.lang || document.documentElement.lang || navigator.language || 'en')
        .toLowerCase()
        .startsWith('hu');
    const LOCALE = IS_HU ? 'hu-HU' : 'en-US';
    const T = IS_HU ? {
        play: 'Lejátszás',
        playPause: 'Lejátszás / Szünet (Space)',
        mute: 'Némítás (M)',
        quality: 'Felbontás',
        fullscreen: 'Teljes képernyő (F)',
        original: 'Eredeti',
        vaapiSwitched: 'Hardveres VA-API streamre váltva',
    } : {
        play: 'Play',
        playPause: 'Play / Pause (Space)',
        mute: 'Mute (M)',
        quality: 'Quality',
        fullscreen: 'Fullscreen (F)',
        original: 'Original',
        vaapiSwitched: 'Switched to hardware VA-API stream',
    };

    const item = {
        name: root.dataset.name || '',
        mime: root.dataset.mime || '',
        size: parseInt(root.dataset.size || '0', 10) || 0,
        mtime: parseInt(root.dataset.mtime || '0', 10) || 0,
        isVideo: root.dataset.isVideo === '1',
        thumbUrl: root.dataset.thumbUrl || '',
        viewUrl: root.dataset.viewUrl || '',
        rawUrl: root.dataset.rawUrl || '',
        downloadUrl: root.dataset.downloadUrl || '',
        videoStreamUrl: root.dataset.videoStreamUrl || '',
        videoInfoUrl: root.dataset.videoInfoUrl || '',
    };

    const metaEl = document.getElementById('mosaic-pub-meta');
    const stage = document.getElementById('mosaic-pub-stage');
    const toastEl = document.getElementById('mosaic-toast');

    const VOL_KEY = 'mosaic_video_volume';
    const MUTE_KEY = 'mosaic_video_muted';
    let toastTimer = null;

    // Browser shortcuts (Ctrl+S, Ctrl+F...) and typing must never trigger player or share actions
    function isShortcutBlocked(e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return true;
        const t = e.target;
        return Boolean(t && t.closest && t.closest('input:not([type="range"]), textarea, select, [contenteditable="true"]'));
    }

    function showToast(msg, isError) {
        if (!toastEl) return;
        toastEl.textContent = msg;
        toastEl.classList.toggle('error', Boolean(isError));
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toastEl.hidden = true;
        }, 2600);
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

    if (metaEl) {
        const parts = [];
        const dt = formatDate(item.mtime);
        if (dt) parts.push(dt);
        const sz = formatSize(item.size);
        if (sz) parts.push(sz);
        metaEl.textContent = parts.join(' • ');
    }

    if (!stage) return;

    if (!item.isVideo) {
        const isSmallScreen = Math.min(window.innerWidth, window.innerHeight) <= 768;
        const displayUrl = (isSmallScreen && item.viewUrl)
            ? item.viewUrl.replace('?w=2560', '?w=1280')
            : (item.viewUrl || item.rawUrl);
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
        hi.className = 'mosaic-pub-img mosaic-img-hi';
        hi.alt = item.name;
        stack.appendChild(hi);
        stage.appendChild(stack);

        const reveal = () => {
            hi.classList.add('ready');
            if (low) {
                setTimeout(() => {
                    if (low && low.parentNode) low.parentNode.removeChild(low);
                }, 260);
            }
        };

        let fallbackUsed = false;
        hi.addEventListener('error', () => {
            if (!fallbackUsed && item.rawUrl && displayUrl !== item.rawUrl) {
                fallbackUsed = true;
                hi.addEventListener('load', reveal, { once: true });
                hi.src = item.rawUrl;
            } else {
                reveal();
            }
        });
        hi.src = displayUrl;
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

        let zoomed = false;
        hi.addEventListener('click', () => {
            zoomed = !zoomed;
            hi.classList.toggle('zoomed', zoomed);
            if (zoomed && item.rawUrl && hi.src !== item.rawUrl) {
                hi.src = item.rawUrl;
            }
        });
        return;
    }

    // YouTube-style video player
    const wrap = document.createElement('div');
    wrap.className = 'mosaic-player';

    const video = document.createElement('video');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.preload = 'none';
    if (item.thumbUrl) {
        video.poster = item.thumbUrl;
    }

    const spinner = document.createElement('div');
    spinner.className = 'mosaic-vspinner';
    spinner.hidden = true;

    const bigPlay = document.createElement('button');
    bigPlay.type = 'button';
    bigPlay.className = 'mosaic-big-play';
    bigPlay.textContent = '▶';
    bigPlay.setAttribute('aria-label', T.play);
    bigPlay.title = T.play;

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
    playBtn.textContent = '▶';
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

    wrap.appendChild(video);
    wrap.appendChild(spinner);
    wrap.appendChild(bigPlay);
    wrap.appendChild(seekToast);
    wrap.appendChild(ctrl);
    stage.appendChild(wrap);

    const pState = {
        duration: 0,
        seekOffset: 0,
        currentQ: '480',
        defaultQ: '480',
        nativeMode: false,
        fallbackTried: false,
        nativeTried: false,
        pendingSeek: null,
        started: false,
    };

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
                if (!video.paused && !ctrlHovered && document.activeElement !== qSelect) {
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
        return `${item.videoStreamUrl}?ss=${sec}&q=${encodeURIComponent(q === 'orig' ? 'orig' : String(q))}`;
    };

    const fallbackToVaapiOrig = (ss) => {
        if (pState.fallbackTried || !item.videoStreamUrl) return;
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
        pState.started = true;
        pState.currentQ = String(q);
        pState.fallbackTried = false;
        cancelPendingSeek();
        bigPlay.hidden = true;
        spinner.hidden = false;

        if (q === 'orig') {
            pState.nativeMode = true;
            pState.nativeTried = true;
            pState.seekOffset = 0;
            video.addEventListener('loadedmetadata', () => {
                if (!pState.nativeMode) return;
                if (video.videoWidth === 0) {
                    fallbackToVaapiOrig(ss);
                    return;
                }
                if (!pState.duration && isFinite(video.duration)) pState.duration = video.duration;
                if (ss > 0.2) {
                    try { video.currentTime = ss; } catch (_) {}
                }
                updateTimeUI();
            }, { once: true });
            video.src = item.rawUrl;
        } else {
            pState.nativeMode = false;
            pState.seekOffset = Math.max(0, ss || 0);
            video.src = streamUrlFor(q, pState.seekOffset);
        }
        video.load();
        video.play().catch(() => {});
        updateTimeUI();
    };

    const commitSeek = () => {
        pState.seekOffset = pState.pendingSeek;
        cancelPendingSeek();
        lastSeekAt = performance.now();
        video.src = streamUrlFor(pState.currentQ, pState.seekOffset);
        video.load();
        video.play().catch(() => {});
    };

    const seekTo = (targetSec) => {
        const dur = pState.duration || video.duration || 0;
        const clamped = Math.max(0, dur > 0 ? Math.min(dur - 0.1, targetSec) : targetSec);
        if (!pState.started) {
            startStream(qSelect.value || pState.defaultQ, clamped);
            return;
        }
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
        if (!pState.started) {
            startStream(qSelect.value || pState.defaultQ, 0);
            return;
        }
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
    bigPlay.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePlay();
    });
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
        if ((pState.duration || video.duration || 0) > 0) seekTo(sec);
    });
    qSelect.addEventListener('change', () => {
        qSelect.blur();
        pState.nativeTried = false;
        startStream(qSelect.value, currentTimeTotal());
    });

    document.addEventListener('keydown', (e) => {
        if (isShortcutBlocked(e)) return;
        if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
            e.preventDefault();
            togglePlay();
        } else if (e.key === 'j' || e.key === 'J') {
            seekTo(currentTimeTotal() - 5);
        } else if (e.key === 'l' || e.key === 'L') {
            seekTo(currentTimeTotal() + 5);
        } else if (e.key === 'm' || e.key === 'M') {
            toggleMute();
        } else if (e.key === 'f' || e.key === 'F') {
            toggleFs();
        }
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
        fetch(item.videoInfoUrl)
            .then((r) => (r.ok ? r.json() : null))
            .then((info) => {
                if (info) {
                    pState.duration = info.duration || 0;
                    populateQualities(info);
                    const defQ = info.defaultQuality || '480';
                    pState.defaultQ = defQ;
                    qSelect.value = defQ;
                    updateTimeUI();
                } else {
                    populateQualities(null);
                    pState.defaultQ = 'orig';
                    qSelect.value = 'orig';
                }
            })
            .catch(() => {
                populateQualities(null);
                pState.defaultQ = 'orig';
                qSelect.value = 'orig';
            });
    } else {
        populateQualities(null);
        pState.defaultQ = 'orig';
        qSelect.value = 'orig';
    }
})();
