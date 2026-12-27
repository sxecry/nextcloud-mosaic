(function () {
    'use strict';

    function injectPinnedNav() {
        if (window.location.pathname.indexOf('/apps/mosaic') === 0) {
            return;
        }
        if (document.getElementById('mosaic-pinned-nav')) {
            return;
        }
        const headerStart = document.querySelector('#header .header-start');
        if (!headerStart) {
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

        const isHu = detectIsHu();

        const link = document.createElement('a');
        link.id = 'mosaic-pinned-nav';
        link.href = '/apps/mosaic/';
        link.title = isHu ? 'Mozaik megnyitása' : 'Open Mosaic';
        link.style.display = 'inline-flex';
        link.style.alignItems = 'center';
        link.style.gap = '6px';
        link.style.height = '34px';
        link.style.padding = '0 10px';
        link.style.marginLeft = '6px';
        link.style.borderRadius = '8px';
        link.style.color = '#ffffff';
        link.style.textDecoration = 'none';
        link.style.fontSize = '14px';
        link.style.fontWeight = '600';
        link.style.whiteSpace = 'nowrap';
        link.style.flexShrink = '0';
        link.style.background = 'rgba(255, 255, 255, 0.12)';
        link.style.transition = 'background 0.12s ease';

        link.addEventListener('mouseenter', () => {
            link.style.background = 'rgba(255, 255, 255, 0.24)';
        });
        link.addEventListener('mouseleave', () => {
            link.style.background = 'rgba(255, 255, 255, 0.12)';
        });

        const icon = document.createElement('img');
        icon.src = '/apps/mosaic/img/app.svg';
        icon.alt = '';
        icon.width = 16;
        icon.height = 16;
        icon.style.width = '16px';
        icon.style.height = '16px';
        icon.style.display = 'block';

        const label = document.createElement('span');
        label.textContent = isHu ? 'Mozaik' : 'Mosaic';

        const applyCompact = () => {
            const narrow = window.innerWidth <= 640;
            label.style.display = narrow ? 'none' : '';
            link.style.padding = narrow ? '0 8px' : '0 10px';
        };
        applyCompact();
        window.addEventListener('resize', applyCompact, { passive: true });

        link.appendChild(icon);
        link.appendChild(label);
        headerStart.appendChild(link);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', injectPinnedNav);
    } else {
        injectPinnedNav();
    }
})();
