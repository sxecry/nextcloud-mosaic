<?php
$lang = ($_['lang'] ?? 'en') === 'hu' ? 'hu' : 'en';
$isHu = $lang === 'hu';
?>
<div id="mosaic-root"
     data-uid="<?php p($_['uid']); ?>"
     data-api-base="<?php p($_['apiBase']); ?>"
     data-dav-base="<?php p($_['davBase']); ?>"
     data-lang="<?php p($lang); ?>"
     data-initial-item="<?php p((string) ((int) ($_['initialItem'] ?? 0))); ?>">

    <header class="mosaic-toolbar">
        <div class="mosaic-toolbar-left">
            <span class="mosaic-title"><?php p($isHu ? 'Mozaik' : 'Mosaic'); ?></span>
            <span id="mosaic-count" class="mosaic-count">…</span>
            <div class="mosaic-seg" role="group" aria-label="<?php p($isHu ? 'Típus' : 'Type'); ?>">
                <button type="button" class="mosaic-filter active" data-type="all"><?php p($isHu ? 'Összes' : 'All'); ?></button>
                <button type="button" class="mosaic-filter" data-type="image"><?php p($isHu ? 'Képek' : 'Photos'); ?></button>
                <button type="button" class="mosaic-filter" data-type="video"><?php p($isHu ? 'Videók' : 'Videos'); ?></button>
            </div>
        </div>
        <div class="mosaic-toolbar-right">
            <select id="mosaic-sort" class="mosaic-select" aria-label="<?php p($isHu ? 'Rendezés' : 'Sort'); ?>">
                <option value="newest"><?php p($isHu ? 'Legújabb elöl' : 'Newest first'); ?></option>
                <option value="uploaded"><?php p($isHu ? 'Feltöltés szerint' : 'By upload date'); ?></option>
            </select>
            <input id="mosaic-search" class="mosaic-search" type="search" placeholder="<?php p($isHu ? 'Keresés név, címke, leírás, szöveg...' : 'Search name, tag, description, text...'); ?>" autocomplete="off">
            <button type="button" id="mosaic-toggle-hidden" class="mosaic-btn mosaic-btn-hidden" title="<?php p($isHu ? 'Rejtett/homályosított képek megjelenítése vagy elrejtése' : 'Show or hide blurred/hidden items'); ?>"><?php p($isHu ? '🙈 Rejtettek: ki' : '🙈 Hidden: off'); ?></button>
            <div class="mosaic-seg" role="group" aria-label="<?php p($isHu ? 'Méret' : 'Size'); ?>">
                <button type="button" class="mosaic-size" data-size="s" title="<?php p($isHu ? 'Kicsi' : 'Small'); ?>">S</button>
                <button type="button" class="mosaic-size active" data-size="m" title="<?php p($isHu ? 'Közepes' : 'Medium'); ?>">M</button>
                <button type="button" class="mosaic-size" data-size="l" title="<?php p($isHu ? 'Nagy' : 'Large'); ?>">L</button>
            </div>
        </div>
    </header>

    <main id="mosaic-grid" class="mosaic-grid size-m" aria-live="polite"></main>

    <div id="mosaic-status" class="mosaic-status"></div>
    <div id="mosaic-sentinel" class="mosaic-sentinel"></div>

    <div id="mosaic-lightbox" class="mosaic-lightbox" hidden aria-modal="true" role="dialog">
        <div class="mosaic-lb-top">
            <div class="mosaic-lb-info">
                <div id="mosaic-lb-name" class="mosaic-lb-name"></div>
                <div id="mosaic-lb-meta" class="mosaic-lb-meta"></div>
            </div>
            <div class="mosaic-lb-actions">
                <button type="button" id="mosaic-lb-hide" class="mosaic-btn mosaic-btn-icon" title="<?php p($isHu ? 'Homályosítás / elrejtés' : 'Blur / hide'); ?>" aria-label="<?php p($isHu ? 'Homályosítás / elrejtés' : 'Blur / hide'); ?>">👁</button>
                <button type="button" id="mosaic-lb-share" class="mosaic-btn mosaic-btn-icon mosaic-btn-share" title="<?php p($isHu ? 'Publikus megosztás (S)' : 'Public share (S)'); ?>" aria-label="<?php p($isHu ? 'Publikus megosztás (S)' : 'Public share (S)'); ?>">🔗</button>
                <a id="mosaic-lb-download" class="mosaic-btn mosaic-btn-icon" download title="<?php p($isHu ? 'Letöltés' : 'Download'); ?>" aria-label="<?php p($isHu ? 'Letöltés' : 'Download'); ?>">⬇</a>
                <button type="button" id="mosaic-lb-close" class="mosaic-btn mosaic-btn-icon mosaic-btn-close" title="<?php p($isHu ? 'Bezárás (Esc)' : 'Close (Esc)'); ?>" aria-label="<?php p($isHu ? 'Bezárás (Esc)' : 'Close (Esc)'); ?>">✕</button>
            </div>
        </div>

        <div id="mosaic-lb-sharebar" class="mosaic-lb-sharebar" hidden>
            <span class="mosaic-sharebar-label"><?php p($isHu ? 'Publikus link:' : 'Public link:'); ?></span>
            <input id="mosaic-lb-shareurl" type="text" readonly>
            <button type="button" id="mosaic-lb-copy" class="mosaic-btn mosaic-btn-small"><?php p($isHu ? 'Másolás' : 'Copy'); ?></button>
            <a id="mosaic-lb-open" class="mosaic-btn mosaic-btn-small" target="_blank" rel="noopener"><?php p($isHu ? 'Megnyitás' : 'Open'); ?></a>
            <button type="button" id="mosaic-lb-revoke" class="mosaic-btn mosaic-btn-small mosaic-btn-danger"><?php p($isHu ? 'Megosztás törlése' : 'Remove share'); ?></button>
        </div>

        <div id="mosaic-lb-ai" class="mosaic-lb-ai" hidden></div>

        <div class="mosaic-lb-stage">
            <button type="button" id="mosaic-lb-prev" class="mosaic-lb-nav mosaic-lb-prev" aria-label="<?php p($isHu ? 'Előző' : 'Previous'); ?>">‹</button>
            <div id="mosaic-lb-content" class="mosaic-lb-content"></div>
            <button type="button" id="mosaic-lb-next" class="mosaic-lb-nav mosaic-lb-next" aria-label="<?php p($isHu ? 'Következő' : 'Next'); ?>">›</button>
        </div>
    </div>

    <div id="mosaic-toast" class="mosaic-toast" hidden></div>
</div>
