<?php

declare(strict_types=1);

namespace OCA\Mosaic\Controller;

use OCA\Mosaic\AppInfo\Application;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\DataDisplayResponse;
use OCP\AppFramework\Http\EmptyContentSecurityPolicy;
use OCP\AppFramework\Http\ICallbackResponse;
use OCP\AppFramework\Http\IOutput;
use OCP\AppFramework\Http\RedirectResponse;
use OCP\AppFramework\Http\Response;
use OCP\Files\File;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\Share\IManager as IShareManager;
use OCP\Share\IShare;

final class PublicShareController extends Controller
{
    private const THUMBD_SECRET_FILE = '/etc/mosaic-thumbd.secret';
    private const CONVERT_MIMES = ['image/heic', 'image/heif', 'image/tiff'];
    private const VIEW_MAX_SIZE = 2048;
    private const VIEW_QUALITY = 88;

    public function __construct(
        IRequest $request,
        private readonly IShareManager $shareManager,
        private readonly IURLGenerator $urlGenerator,
        private readonly IConfig $config,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    private function getHmacSecret(): string
    {
        $secretFile = (string) $this->config->getSystemValue('mosaic.secret_file', self::THUMBD_SECRET_FILE);
        $raw = @file_get_contents($secretFile);
        return is_string($raw) ? trim($raw) : '';
    }

    private function detectLang(): string
    {
        $header = (string) $this->request->getHeader('Accept-Language');
        if ($header === '') {
            return 'en';
        }
        $primary = strtolower(trim(explode(',', $header)[0]));
        $primary = trim(explode(';', $primary)[0]);
        return str_starts_with($primary, 'hu') ? 'hu' : 'en';
    }

    /**
     * @return array<string, mixed>|null
     */
    private function resolvePublicFileShare(string $token): ?array
    {
        $token = trim($token);
        if ($token === '' || !preg_match('/^[A-Za-z0-9_-]{8,64}$/', $token)) {
            return null;
        }

        try {
            $share = $this->shareManager->getShareByToken($token);
        } catch (\Throwable) {
            return null;
        }

        if ($share->getShareType() !== IShare::TYPE_LINK) {
            return null;
        }

        $exp = $share->getExpirationDate();
        if ($exp !== null && $exp->getTimestamp() < time()) {
            return null;
        }

        $fallbackUrl = rtrim($this->urlGenerator->getAbsoluteURL('/'), '/') . '/s/' . rawurlencode($token);
        if (!empty($share->getPassword())) {
            return ['redirect' => $fallbackUrl];
        }

        try {
            $node = $share->getNode();
        } catch (\Throwable) {
            return null;
        }

        if (!$node instanceof File) {
            return ['redirect' => $fallbackUrl];
        }

        $owner = (string) $share->getShareOwner();
        $fcPath = (string) $node->getInternalPath();
        if ($owner === '' || !str_starts_with($fcPath, 'files/')) {
            return null;
        }

        $dataDir = rtrim((string) $this->config->getSystemValue('datadirectory', ''), '/');
        if ($dataDir === '') {
            return null;
        }

        $userFilesRoot = realpath($dataDir . '/' . $owner . '/files');
        $realPath = realpath($dataDir . '/' . $owner . '/' . $fcPath);
        if (
            $userFilesRoot === false ||
            $realPath === false ||
            !str_starts_with($realPath, $userFilesRoot . '/') ||
            !is_file($realPath)
        ) {
            return null;
        }

        return [
            'fileid' => (int) $node->getId(),
            'name' => (string) $node->getName(),
            'size' => (int) $node->getSize(),
            'mtime' => (int) $node->getMTime(),
            'mime' => (string) $node->getMimeType(),
            'owner' => $owner,
            'fcPath' => $fcPath,
            'realPath' => $realPath,
        ];
    }

    /**
     * @param array<string, mixed> $info
     */
    private function buildSignedPath(string $prefix, array $info): ?string
    {
        $secret = $this->getHmacSecret();
        if ($secret === '') {
            return null;
        }
        $payload = json_encode([
            'i' => (int) $info['fileid'],
            'm' => (int) $info['mtime'],
            'p' => $info['owner'] . '/' . $info['fcPath'],
            't' => (string) $info['mime'],
            'e' => time() + 86400,
        ], JSON_UNESCAPED_SLASHES);
        if (!is_string($payload)) {
            return null;
        }
        $b64 = rtrim(strtr(base64_encode($payload), '+/', '-_'), '=');
        $sig = hash_hmac('sha256', $b64, $secret);
        return $prefix . $b64 . '/' . $sig;
    }

    private function htmlResponse(string $html, int $status = Http::STATUS_OK, string $nonce = ''): DataDisplayResponse
    {
        $resp = new DataDisplayResponse($html, $status, [
            'Content-Type' => 'text/html; charset=utf-8',
            'Feature-Policy' => "autoplay 'self'; fullscreen 'self'",
        ]);
        $csp = new EmptyContentSecurityPolicy();
        if ($nonce !== '') {
            $csp->useJsNonce($nonce);
        }
        $csp->addAllowedScriptDomain("'self'");
        $csp->addAllowedStyleDomain("'self'");
        $csp->addAllowedImageDomain("'self'");
        $csp->addAllowedImageDomain('data:');
        $csp->addAllowedImageDomain('blob:');
        $csp->addAllowedMediaDomain("'self'");
        $csp->addAllowedMediaDomain('blob:');
        $csp->addAllowedConnectDomain("'self'");
        $csp->addAllowedFrameAncestorDomain("'self'");
        $resp->setContentSecurityPolicy($csp);
        $resp->cacheFor(0);
        return $resp;
    }

    private static function h(string $s): string
    {
        return htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }

    #[PublicPage]
    #[NoCSRFRequired]
    public function show(string $token): Response
    {
        $lang = $this->detectLang();
        $isHu = $lang === 'hu';

        $info = $this->resolvePublicFileShare($token);
        if ($info === null) {
            $notFoundTitle = $isHu ? 'Megosztás nem található' : 'Share not found';
            $notFoundText = $isHu
                ? 'Ez a megosztás nem található vagy lejárt.'
                : 'This share could not be found or has expired.';
            $html = '<!DOCTYPE html><html lang="' . $lang . '"><head><meta charset="utf-8">'
                . '<meta name="viewport" content="width=device-width, initial-scale=1">'
                . '<title>' . self::h($notFoundTitle) . '</title>'
                . '<link rel="stylesheet" href="/apps/mosaic/css/mosaic.css">'
                . '</head><body class="mosaic-pub-body"><div class="mosaic-pub-empty">'
                . self::h($notFoundText) . '</div></body></html>';
            return $this->htmlResponse($html, Http::STATUS_NOT_FOUND);
        }

        if (isset($info['redirect'])) {
            return new RedirectResponse((string) $info['redirect']);
        }

        $name = (string) $info['name'];
        $mime = (string) $info['mime'];
        $isVideo = str_starts_with($mime, 'video/');
        $absBase = rtrim((string) $this->config->getSystemValue('overwrite.cli.url', ''), '/');
        if ($absBase === '') {
            $absBase = rtrim($this->urlGenerator->getAbsoluteURL('/'), '/');
        }
        $nonce = base64_encode(random_bytes(16));

        $thumbUrl = $this->buildSignedPath('/mosaic-thumb/', $info) ?? '';
        $ogImage = $thumbUrl !== '' ? $absBase . $thumbUrl : '';
        $signedImg = (!$isVideo && $mime !== 'image/gif') ? ($this->buildSignedPath('/mosaic-img/', $info) ?? '') : '';
        $viewUrl = $signedImg !== '' ? $signedImg . '?w=2560' : '';
        $videoStreamUrl = $isVideo ? ($this->buildSignedPath('/mosaic-video/', $info) ?? '') : '';
        $videoInfoUrl = $isVideo ? ($this->buildSignedPath('/mosaic-video-info/', $info) ?? '') : '';
        $rawUrl = '/apps/mosaic/s/' . rawurlencode($token) . '/raw';
        $downloadUrl = $rawUrl . '?download=1';

        $ogMeta = '';
        if ($ogImage !== '') {
            $ogMeta = '<meta property="og:image" content="' . self::h($ogImage) . '">';
        }

        $appTitle = $isHu ? 'Mozaik' : 'Mosaic';
        $downloadLabel = $isHu ? '⬇ Letöltés' : '⬇ Download';

        $html = '<!DOCTYPE html>'
            . '<html lang="' . $lang . '"><head>'
            . '<meta charset="utf-8">'
            . '<meta name="viewport" content="width=device-width, initial-scale=1">'
            . '<title>' . self::h($name) . ' — ' . $appTitle . '</title>'
            . '<meta property="og:title" content="' . self::h($name) . '">'
            . '<meta property="og:type" content="' . ($isVideo ? 'video.other' : 'website') . '">'
            . $ogMeta
            . '<link rel="stylesheet" href="/apps/mosaic/css/mosaic.css">'
            . '<script defer nonce="' . self::h($nonce) . '" src="/apps/mosaic/js/public-share.js"></script>'
            . '</head>'
            . '<body class="mosaic-pub-body">'
            . '<div id="mosaic-public-root" class="mosaic-pub-wrap"'
            . ' data-lang="' . $lang . '"'
            . ' data-name="' . self::h($name) . '"'
            . ' data-mime="' . self::h($mime) . '"'
            . ' data-size="' . (int) $info['size'] . '"'
            . ' data-mtime="' . (int) $info['mtime'] . '"'
            . ' data-is-video="' . ($isVideo ? '1' : '0') . '"'
            . ' data-thumb-url="' . self::h($thumbUrl) . '"'
            . ' data-view-url="' . self::h($viewUrl) . '"'
            . ' data-raw-url="' . self::h($rawUrl) . '"'
            . ' data-download-url="' . self::h($downloadUrl) . '"'
            . ' data-video-stream-url="' . self::h($videoStreamUrl) . '"'
            . ' data-video-info-url="' . self::h($videoInfoUrl) . '">'
            . '<header class="mosaic-lb-top mosaic-pub-top">'
            . '<div class="mosaic-lb-info">'
            . '<div id="mosaic-pub-name" class="mosaic-lb-name">' . self::h($name) . '</div>'
            . '<div id="mosaic-pub-meta" class="mosaic-lb-meta"></div>'
            . '</div>'
            . '<div class="mosaic-lb-actions">'
            . '<a id="mosaic-pub-download" class="mosaic-btn mosaic-btn-share" href="' . self::h($downloadUrl) . '" download="' . self::h($name) . '">' . $downloadLabel . '</a>'
            . '</div>'
            . '</header>'
            . '<main id="mosaic-pub-stage" class="mosaic-pub-stage"></main>'
            . '<div id="mosaic-toast" class="mosaic-toast" hidden></div>'
            . '</div>'
            . '</body></html>';

        return $this->htmlResponse($html, Http::STATUS_OK, $nonce);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    public function raw(string $token, int $download = 0): Response
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            @session_write_close();
        }

        $info = $this->resolvePublicFileShare($token);
        if ($info === null || isset($info['redirect'])) {
            return new DataDisplayResponse('Not found', Http::STATUS_NOT_FOUND, [
                'Content-Type' => 'text/plain; charset=utf-8',
            ]);
        }

        $realPath = (string) $info['realPath'];
        $name = (string) $info['name'];
        $mime = (string) $info['mime'];

        if ($download === 0 && in_array($mime, self::CONVERT_MIMES, true) && class_exists(\Imagick::class)) {
            try {
                $im = new \Imagick();
                $im->readImage($realPath . '[0]');
                if (method_exists($im, 'autoOrient')) {
                    $im->autoOrient();
                }
                if ($im->getImageWidth() > self::VIEW_MAX_SIZE || $im->getImageHeight() > self::VIEW_MAX_SIZE) {
                    $im->thumbnailImage(self::VIEW_MAX_SIZE, self::VIEW_MAX_SIZE, true);
                }
                $im->setImageFormat('jpeg');
                $im->setImageCompressionQuality(self::VIEW_QUALITY);
                $blob = $im->getImageBlob();
                $im->clear();
                $im->destroy();

                $resp = new DataDisplayResponse($blob, Http::STATUS_OK, [
                    'Content-Type' => 'image/jpeg',
                ]);
                $resp->cacheFor(86400);
                return $resp;
            } catch (\Throwable) {
                // Fall through to raw file streaming
            }
        }

        $fileSize = (int) filesize($realPath);
        $start = 0;
        $end = $fileSize > 0 ? $fileSize - 1 : 0;
        $status = Http::STATUS_OK;

        $rangeHeader = (string) $this->request->getHeader('Range');
        if ($rangeHeader !== '' && $fileSize > 0 && preg_match('/bytes=(\d*)-(\d*)/i', $rangeHeader, $m)) {
            if ($m[1] === '' && $m[2] !== '') {
                $suffix = (int) $m[2];
                $start = max(0, $fileSize - $suffix);
                $end = $fileSize - 1;
            } else {
                $start = $m[1] !== '' ? (int) $m[1] : 0;
                $end = $m[2] !== '' ? (int) $m[2] : ($fileSize - 1);
            }
            if ($start >= $fileSize || $end >= $fileSize || $start > $end) {
                return new DataDisplayResponse('', 416, [
                    'Content-Range' => 'bytes */' . $fileSize,
                ]);
            }
            $status = 206;
        }

        $length = $fileSize > 0 ? ($end - $start + 1) : 0;
        $safeName = str_replace(['"', "\r", "\n"], '', $name);
        $isSafeInline = (str_starts_with($mime, 'image/') && $mime !== 'image/svg+xml')
            || str_starts_with($mime, 'video/');
        $forceDownload = ($download === 1) || !$isSafeInline;
        $disposition = ($forceDownload ? 'attachment' : 'inline')
            . '; filename="' . $safeName . '"; filename*=UTF-8\'\'' . rawurlencode($name);

        $headers = [
            'Content-Type' => $mime !== '' ? $mime : 'application/octet-stream',
            'Content-Length' => (string) $length,
            'Accept-Ranges' => 'bytes',
            'Content-Disposition' => $disposition,
            'Cache-Control' => 'private, max-age=3600',
            'Content-Security-Policy' => "default-src 'none'; sandbox",
            'X-Content-Type-Options' => 'nosniff',
        ];
        if ($status === 206) {
            $headers['Content-Range'] = "bytes {$start}-{$end}/{$fileSize}";
        }

        $resp = new class ($realPath, $start, $length, $status, $headers) extends Response implements ICallbackResponse {
            public function __construct(
                private readonly string $filePath,
                private readonly int $offset,
                private readonly int $length,
                int $status,
                array $headers,
            ) {
                parent::__construct($status, $headers);
            }

            public function callback(IOutput $output): void
            {
                $fh = @fopen($this->filePath, 'rb');
                if ($fh === false) {
                    return;
                }
                if ($this->offset > 0) {
                    fseek($fh, $this->offset);
                }
                $remaining = $this->length;
                while ($remaining > 0 && !feof($fh)) {
                    $chunkSize = min(65536, $remaining);
                    $buf = fread($fh, $chunkSize);
                    if ($buf === false || $buf === '') {
                        break;
                    }
                    echo $buf;
                    $remaining -= strlen($buf);
                    if (connection_aborted()) {
                        break;
                    }
                }
                fclose($fh);
            }
        };

        return $resp;
    }
}
