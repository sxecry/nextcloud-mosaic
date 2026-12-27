<?php

declare(strict_types=1);

namespace OCA\Mosaic\Controller;

use OCA\Mosaic\AppInfo\Application;
use OCA\Mosaic\Service\AiIndex;
use OCA\Mosaic\Service\HiddenFiles;
use OCA\Mosaic\Service\UrlSigner;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\DataDisplayResponse;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\RedirectResponse;
use OCP\AppFramework\Http\Response;
use OCP\Constants;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Files\IRootFolder;
use OCP\Files\Node;
use OCP\IConfig;
use OCP\IDBConnection;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;
use OCP\Share\IManager as IShareManager;
use OCP\Share\IShare;

final class ApiController extends Controller
{
    private const THUMB_SIZE = 320;
    private const THUMB_QUALITY = 72;
    private const VIEW_MAX_SIZE = 2048;
    private const VIEW_QUALITY = 88;
    private const MAX_BATCH_THUMBS = 80;
    private const LOOKAHEAD_COUNT = 48;
    private const CONVERT_MIMES = ['image/heic', 'image/heif', 'image/tiff'];

    private function getThumbdBaseUrl(): string
    {
        return rtrim((string) $this->config->getSystemValue('mosaic.thumbd_url', 'http://127.0.0.1:47799'), '/');
    }

    /**
     * Cheap liveness check, so a stopped daemon never breaks the previews of the Files app.
     */
    private function isThumbdReachable(): bool
    {
        $parts = parse_url($this->getThumbdBaseUrl());
        if (!is_array($parts) || !isset($parts['host'])) {
            return false;
        }
        $sock = @stream_socket_client('tcp://' . $parts['host'] . ':' . ($parts['port'] ?? 80), $errno, $errstr, 0.2);
        if ($sock === false) {
            return false;
        }
        fclose($sock);
        return true;
    }

    /**
     * @return array{thumbUrl: ?string, viewUrl: ?string, videoStreamUrl: ?string, videoInfoUrl: ?string}
     */
    private function buildMediaUrls(int $id, int $mtime, string $uid, string $fcPath, string $mime): array
    {
        $token = $this->urlSigner->userToken($id, $mtime, $uid . '/' . $fcPath, $mime);
        $isVideo = str_starts_with($mime, 'video/');
        $hasView = !$isVideo && $mime !== 'image/gif';
        return [
            'thumbUrl' => $token !== null ? '/mosaic-thumb/' . $token : null,
            'viewUrl' => $token !== null && $hasView ? '/mosaic-img/' . $token . '?w=2560' : null,
            'videoStreamUrl' => $token !== null && $isVideo ? '/mosaic-video/' . $token : null,
            'videoInfoUrl' => $token !== null && $isVideo ? '/mosaic-video-info/' . $token : null,
        ];
    }

    public function __construct(
        IRequest $request,
        private readonly IDBConnection $db,
        private readonly IUserSession $userSession,
        private readonly IRootFolder $rootFolder,
        private readonly IShareManager $shareManager,
        private readonly IURLGenerator $urlGenerator,
        private readonly IConfig $config,
        private readonly UrlSigner $urlSigner,
        private readonly HiddenFiles $hiddenFiles,
        private readonly AiIndex $aiIndex,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    private function getUid(): ?string
    {
        return $this->userSession->getUser()?->getUID();
    }

    private function getStorageNumericId(string $uid): ?int
    {
        $qb = $this->db->getQueryBuilder();
        $qb->select('numeric_id')
            ->from('storages')
            ->where($qb->expr()->eq('id', $qb->createNamedParameter('home::' . $uid)))
            ->setMaxResults(1);
        $result = $qb->executeQuery();
        $row = $result->fetch();
        $result->closeCursor();

        if ($row === false) {
            return null;
        }

        return (int) $row['numeric_id'];
    }

    private function getPublicShareUrl(string $token): string
    {
        return rtrim($this->urlGenerator->getAbsoluteURL('/'), '/') . '/apps/mosaic/s/' . $token;
    }

    private function getUserFilesRoot(string $uid): ?string
    {
        $dataDir = rtrim((string) $this->config->getSystemValue('datadirectory', ''), '/');
        if ($dataDir === '') {
            return null;
        }
        $root = realpath($dataDir . '/' . $uid . '/files');
        return $root !== false ? $root : null;
    }

    private function resolveSafePath(string $userFilesRoot, string $fcPath): ?string
    {
        if (!str_starts_with($fcPath, 'files/')) {
            return null;
        }
        $rel = substr($fcPath, 6);
        if ($rel === '' || str_contains($rel, "\0")) {
            return null;
        }
        $real = realpath($userFilesRoot . '/' . $rel);
        if ($real === false) {
            return null;
        }
        $prefix = $userFilesRoot . '/';
        if (!str_starts_with($real, $prefix) || !is_file($real)) {
            return null;
        }
        return $real;
    }

    private function getThumbCacheDir(string $uid): string
    {
        $dir = '/tmp/mosaic-thumbs/' . substr(hash('sha256', $uid), 0, 16);
        if (!is_dir($dir)) {
            @mkdir($dir, 0700, true);
        }
        return $dir;
    }

    private function generateThumbBytes(string $realPath, string $mime): ?string
    {
        if (str_starts_with($mime, 'video/')) {
            return $this->generateVideoThumb($realPath);
        }

        // Fast path: embedded EXIF thumbnail for JPEGs
        if ($mime === 'image/jpeg' && function_exists('exif_thumbnail')) {
            $tw = 0;
            $th = 0;
            $tType = 0;
            $bytes = @exif_thumbnail($realPath, $tw, $th, $tType);
            if ($bytes !== false && $tType === IMAGETYPE_JPEG && $tw >= 160) {
                $orientation = 1;
                if (function_exists('exif_read_data')) {
                    $exif = @exif_read_data($realPath, 'IFD0');
                    if (is_array($exif) && isset($exif['Orientation'])) {
                        $orientation = (int) $exif['Orientation'];
                    }
                }
                if (in_array($orientation, [3, 6, 8], true) && function_exists('imagecreatefromstring')) {
                    $img = @imagecreatefromstring($bytes);
                    if ($img !== false) {
                        $angle = match ($orientation) {
                            3 => 180,
                            6 => -90,
                            8 => 90,
                            default => 0,
                        };
                        $rotated = @imagerotate($img, $angle, 0);
                        imagedestroy($img);
                        if ($rotated !== false) {
                            ob_start();
                            imagejpeg($rotated, null, 75);
                            $rotBytes = ob_get_clean();
                            imagedestroy($rotated);
                            if (is_string($rotBytes) && $rotBytes !== '') {
                                return $rotBytes;
                            }
                        }
                    }
                }
                return $bytes;
            }
        }

        // Fallback: Imagick with libjpeg shrink-on-load
        if (class_exists(\Imagick::class)) {
            $im = null;
            try {
                $im = new \Imagick();
                if ($mime === 'image/jpeg') {
                    $im->setOption('jpeg:size', '360x360');
                }
                $im->readImage($realPath . '[0]');
                if (method_exists($im, 'autoOrient')) {
                    $im->autoOrient();
                }
                $im->thumbnailImage(self::THUMB_SIZE, self::THUMB_SIZE, true);
                $im->stripImage();
                $im->setImageFormat('jpeg');
                $im->setImageCompressionQuality(self::THUMB_QUALITY);
                $blob = $im->getImageBlob();
                $im->clear();
                $im->destroy();
                return $blob !== '' ? $blob : null;
            } catch (\Throwable) {
                if ($im instanceof \Imagick) {
                    try {
                        $im->clear();
                        $im->destroy();
                    } catch (\Throwable) {
                    }
                }
            }
        }

        return null;
    }

    private function generateVideoThumb(string $realPath): ?string
    {
        $ffmpeg = '/usr/bin/ffmpeg';
        if (!is_executable($ffmpeg)) {
            return null;
        }

        foreach (['00:00:01', '00:00:00'] as $seek) {
            $cmd = [
                $ffmpeg,
                '-hide_banner',
                '-loglevel', 'error',
                '-ss', $seek,
                '-i', $realPath,
                '-frames:v', '1',
                '-vf', 'scale=320:-2:force_original_aspect_ratio=decrease',
                '-q:v', '6',
                '-f', 'image2pipe',
                '-vcodec', 'mjpeg',
                'pipe:1',
            ];
            $descriptors = [
                0 => ['file', '/dev/null', 'r'],
                1 => ['pipe', 'w'],
                2 => ['file', '/dev/null', 'w'],
            ];
            $pipes = [];
            $proc = @proc_open($cmd, $descriptors, $pipes);
            if (!is_resource($proc)) {
                return null;
            }
            $data = stream_get_contents($pipes[1]);
            fclose($pipes[1]);
            proc_close($proc);
            if (is_string($data) && strlen($data) > 100) {
                return $data;
            }
        }

        return null;
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function list(
        int $offset = 0,
        int $limit = 24,
        string $type = 'all',
        string $q = '',
        string $sort = 'newest',
        int $needTotal = 1,
    ): JSONResponse {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return new JSONResponse(['items' => [], 'total' => 0, 'offset' => 0, 'limit' => $limit, 'hasMore' => false]);
        }

        $offset = max(0, $offset);
        $limit = max(1, min(100, $limit));
        $q = trim($q);
        $fetchTotal = ($offset === 0) || ($needTotal !== 0);

        $aiReady = ($q !== '' || true) ? $this->aiIndex->ensureTable() : false;
        $qTokens = [];
        if ($q !== '') {
            foreach (preg_split('/\s+/u', $q) ?: [] as $tok) {
                $tok = trim($tok);
                if ($tok !== '') {
                    $qTokens[] = $tok;
                }
                if (count($qTokens) >= 6) {
                    break;
                }
            }
        }

        $applyFilters = function (IQueryBuilder $qb) use ($storageId, $type, $qTokens, $aiReady): void {
            $qb->from('filecache', 'fc')
                ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
                ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
                ->andWhere($qb->expr()->like('fc.path', $qb->createNamedParameter('files/%')))
                ->andWhere($qb->expr()->gt('fc.size', $qb->createNamedParameter(0, IQueryBuilder::PARAM_INT)));

            if ($type === 'image') {
                $qb->andWhere($qb->expr()->like('m.mimetype', $qb->createNamedParameter('image/%')))
                    ->andWhere($qb->expr()->neq('m.mimetype', $qb->createNamedParameter('image/svg+xml')));
            } elseif ($type === 'video') {
                $qb->andWhere($qb->expr()->like('m.mimetype', $qb->createNamedParameter('video/%')));
            } else {
                $qb->andWhere($qb->expr()->orX(
                    $qb->expr()->andX(
                        $qb->expr()->like('m.mimetype', $qb->createNamedParameter('image/%')),
                        $qb->expr()->neq('m.mimetype', $qb->createNamedParameter('image/svg+xml')),
                    ),
                    $qb->expr()->like('m.mimetype', $qb->createNamedParameter('video/%')),
                ));
            }

            if ($qTokens !== []) {
                if ($aiReady) {
                    $qb->leftJoin('fc', 'mosaic_ai', 'ai', $qb->expr()->eq('ai.fileid', 'fc.fileid'));
                }
                foreach ($qTokens as $tok) {
                    $esc = $this->db->escapeLikeParameter($tok);
                    $pathPat = 'files/%' . $esc . '%';
                    if ($aiReady) {
                        $anyPat = '%' . $esc . '%';
                        $qb->andWhere($qb->expr()->orX(
                            $qb->expr()->iLike('fc.path', $qb->createNamedParameter($pathPat)),
                            $qb->expr()->iLike('ai.tags', $qb->createNamedParameter($anyPat)),
                            $qb->expr()->iLike('ai.description', $qb->createNamedParameter($anyPat)),
                            $qb->expr()->iLike('ai.ocr_text', $qb->createNamedParameter($anyPat)),
                        ));
                    } else {
                        $qb->andWhere($qb->expr()->iLike('fc.path', $qb->createNamedParameter($pathPat)));
                    }
                }
            }
        };

        // Total count only on first page (or when explicitly requested)
        $total = null;
        if ($fetchTotal) {
            $countQb = $this->db->getQueryBuilder();
            $countQb->select($countQb->func()->count('fc.fileid', 'cnt'));
            $applyFilters($countQb);
            $countRes = $countQb->executeQuery();
            $total = (int) ($countRes->fetch()['cnt'] ?? 0);
            $countRes->closeCursor();
        }

        // Page query (fetch limit+1 so hasMore is exact without COUNT(*) on scroll pages)
        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.fileid', 'fc.path', 'fc.name', 'fc.size', 'fc.mtime', 'fc.storage_mtime', 'm.mimetype');
        $applyFilters($qb);

        if ($sort === 'uploaded') {
            // storage_mtime is the preserved modification time; the real upload time is only known
            // for files that arrived through WebDAV
            $qb->leftJoin('fc', 'filecache_extended', 'fe', $qb->expr()->eq('fe.fileid', 'fc.fileid'))
                ->orderBy($qb->createFunction('COALESCE(NULLIF(fe.upload_time, 0), fc.storage_mtime)'), 'DESC')
                ->addOrderBy('fc.fileid', 'DESC');
        } else {
            $qb->orderBy('fc.mtime', 'DESC')
                ->addOrderBy('fc.fileid', 'DESC');
        }

        $qb->setFirstResult($offset)
            ->setMaxResults($limit + self::LOOKAHEAD_COUNT);

        $res = $qb->executeQuery();
        $allRows = $res->fetchAll();
        $res->closeCursor();

        $hasMore = count($allRows) > $limit;
        $rows = array_slice($allRows, 0, $limit);
        $lookaheadRows = array_slice($allRows, $limit, self::LOOKAHEAD_COUNT);
        if ($total === null) {
            $total = $offset + count($rows) + ($hasMore ? 1 : 0);
        }

        // Fetch existing public link shares for this batch
        $sharesById = [];
        if ($rows !== []) {
            $itemSources = array_map(static fn (array $r): string => (string) $r['fileid'], $rows);
            $sQb = $this->db->getQueryBuilder();
            $sQb->select('item_source', 'token')
                ->from('share')
                ->where($sQb->expr()->eq('share_type', $sQb->createNamedParameter(IShare::TYPE_LINK, IQueryBuilder::PARAM_INT)))
                ->andWhere($sQb->expr()->eq('uid_owner', $sQb->createNamedParameter($uid)))
                ->andWhere($sQb->expr()->in('item_source', $sQb->createNamedParameter($itemSources, IQueryBuilder::PARAM_STR_ARRAY)));
            $sRes = $sQb->executeQuery();
            while (($sRow = $sRes->fetch()) !== false) {
                $token = (string) ($sRow['token'] ?? '');
                if ($token !== '') {
                    $sharesById[(string) $sRow['item_source']] = $token;
                }
            }
            $sRes->closeCursor();
        }

        // Zero-waterfall prewarm: warm current page first, then lookahead rows for next scroll
        $userFilesRoot = $this->getUserFilesRoot($uid);
        if ($userFilesRoot !== null && ($rows !== [] || $lookaheadRows !== []) && function_exists('curl_init')) {
            $mapDaemon = function (array $list) use ($userFilesRoot): array {
                $out = [];
                foreach ($list as $r) {
                    $realPath = $this->resolveSafePath($userFilesRoot, (string) $r['path']);
                    if ($realPath !== null) {
                        $out[] = [
                            'id' => (int) $r['fileid'],
                            'path' => $realPath,
                            'mtime' => (int) $r['mtime'],
                            'mime' => (string) $r['mimetype'],
                        ];
                    }
                }
                return $out;
            };
            $prewarmItems = $mapDaemon($rows);
            $prewarmLook = $mapDaemon($lookaheadRows);
            if ($prewarmItems !== [] || $prewarmLook !== []) {
                $ch = curl_init($this->getThumbdBaseUrl() . '/prewarm');
                if ($ch !== false) {
                    curl_setopt_array($ch, [
                        CURLOPT_POST => true,
                        CURLOPT_POSTFIELDS => json_encode([
                            'items' => $prewarmItems,
                            'lookahead' => $prewarmLook,
                        ]),
                        CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
                        CURLOPT_RETURNTRANSFER => true,
                        CURLOPT_TCP_NODELAY => true,
                        CURLOPT_CONNECTTIMEOUT_MS => 100,
                        CURLOPT_TIMEOUT_MS => 150,
                    ]);
                    @curl_exec($ch);
                    curl_close($ch);
                }
            }
        }

        $hiddenMap = $this->hiddenFiles->get($uid);
        $fileIds = array_map(static fn (array $r): int => (int) $r['fileid'], $rows);
        $aiMap = $aiReady ? $this->aiIndex->getByFileIds($fileIds) : [];
        $items = [];
        foreach ($rows as $row) {
            $id = (int) $row['fileid'];
            $path = (string) $row['path'];
            $relPath = str_starts_with($path, 'files/') ? substr($path, 6) : $path;
            $dir = dirname($relPath);
            $folder = ($dir === '.' || $dir === '') ? '' : $dir;
            $mime = (string) $row['mimetype'];
            $mtime = (int) $row['mtime'];
            $token = $sharesById[(string) $id] ?? null;

            $isVideo = str_starts_with($mime, 'video/');
            $items[] = [
                'id' => $id,
                'name' => (string) $row['name'],
                'relPath' => $relPath,
                'folder' => $folder,
                'mime' => $mime,
                'isVideo' => $isVideo,
                'needsConvert' => in_array($mime, self::CONVERT_MIMES, true),
                'size' => (int) $row['size'],
                'mtime' => $mtime,
                'hidden' => isset($hiddenMap[$id]),
                ...$this->buildMediaUrls($id, $mtime, $uid, $path, $mime),
                'shareUrl' => $token !== null ? $this->getPublicShareUrl($token) : null,
                'ai' => $aiMap[$id] ?? null,
            ];
        }

        return new JSONResponse([
            'items' => $items,
            'total' => $fetchTotal ? $total : null,
            'hiddenCount' => count($hiddenMap),
            'offset' => $offset,
            'limit' => $limit,
            'hasMore' => $hasMore,
        ]);
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function item(int $fileid): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return new JSONResponse(['error' => 'Storage not found'], Http::STATUS_NOT_FOUND);
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.fileid', 'fc.path', 'fc.name', 'fc.size', 'fc.mtime', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('fc.fileid', $qb->createNamedParameter($fileid, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->like('fc.path', $qb->createNamedParameter('files/%')))
            ->andWhere($qb->expr()->gt('fc.size', $qb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->orX(
                $qb->expr()->andX(
                    $qb->expr()->like('m.mimetype', $qb->createNamedParameter('image/%')),
                    $qb->expr()->neq('m.mimetype', $qb->createNamedParameter('image/svg+xml')),
                ),
                $qb->expr()->like('m.mimetype', $qb->createNamedParameter('video/%')),
            ))
            ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if ($row === false) {
            return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
        }

        $id = (int) $row['fileid'];
        $mtime = (int) $row['mtime'];
        $path = (string) $row['path'];
        $relPath = str_starts_with($path, 'files/') ? substr($path, 6) : $path;
        $dir = dirname($relPath);
        $folder = ($dir === '.' || $dir === '') ? '' : $dir;
        $mime = (string) $row['mimetype'];
        $isVideo = str_starts_with($mime, 'video/');

        $shareToken = null;
        $sQb = $this->db->getQueryBuilder();
        $sQb->select('token')
            ->from('share')
            ->where($sQb->expr()->eq('share_type', $sQb->createNamedParameter(IShare::TYPE_LINK, IQueryBuilder::PARAM_INT)))
            ->andWhere($sQb->expr()->eq('uid_owner', $sQb->createNamedParameter($uid)))
            ->andWhere($sQb->expr()->eq('item_source', $sQb->createNamedParameter((string) $id)))
            ->setMaxResults(1);
        $sRes = $sQb->executeQuery();
        $sRow = $sRes->fetch();
        $sRes->closeCursor();
        if ($sRow !== false && !empty($sRow['token'])) {
            $shareToken = (string) $sRow['token'];
        }

        $hiddenMap = $this->hiddenFiles->get($uid);
        $aiMap = $this->aiIndex->getByFileIds([$id]);

        $findNeighbor = function (bool $newer) use ($storageId, $mtime, $id, $hiddenMap): ?int {
            $nQb = $this->db->getQueryBuilder();
            $nQb->select('fc.fileid')
                ->from('filecache', 'fc')
                ->innerJoin('fc', 'mimetypes', 'm', $nQb->expr()->eq('fc.mimetype', 'm.id'))
                ->where($nQb->expr()->eq('fc.storage', $nQb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
                ->andWhere($nQb->expr()->like('fc.path', $nQb->createNamedParameter('files/%')))
                ->andWhere($nQb->expr()->gt('fc.size', $nQb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
                ->andWhere($nQb->expr()->orX(
                    $nQb->expr()->andX(
                        $nQb->expr()->like('m.mimetype', $nQb->createNamedParameter('image/%')),
                        $nQb->expr()->neq('m.mimetype', $nQb->createNamedParameter('image/svg+xml')),
                    ),
                    $nQb->expr()->like('m.mimetype', $nQb->createNamedParameter('video/%')),
                ));
            if ($newer) {
                $nQb->andWhere($nQb->expr()->orX(
                    $nQb->expr()->gt('fc.mtime', $nQb->createNamedParameter($mtime, IQueryBuilder::PARAM_INT)),
                    $nQb->expr()->andX(
                        $nQb->expr()->eq('fc.mtime', $nQb->createNamedParameter($mtime, IQueryBuilder::PARAM_INT)),
                        $nQb->expr()->gt('fc.fileid', $nQb->createNamedParameter($id, IQueryBuilder::PARAM_INT)),
                    ),
                ))
                    ->orderBy('fc.mtime', 'ASC')
                    ->addOrderBy('fc.fileid', 'ASC');
            } else {
                $nQb->andWhere($nQb->expr()->orX(
                    $nQb->expr()->lt('fc.mtime', $nQb->createNamedParameter($mtime, IQueryBuilder::PARAM_INT)),
                    $nQb->expr()->andX(
                        $nQb->expr()->eq('fc.mtime', $nQb->createNamedParameter($mtime, IQueryBuilder::PARAM_INT)),
                        $nQb->expr()->lt('fc.fileid', $nQb->createNamedParameter($id, IQueryBuilder::PARAM_INT)),
                    ),
                ))
                    ->orderBy('fc.mtime', 'DESC')
                    ->addOrderBy('fc.fileid', 'DESC');
            }
            $nQb->setMaxResults(20);
            $nRes = $nQb->executeQuery();
            $found = null;
            while (($nRow = $nRes->fetch()) !== false) {
                $cand = (int) $nRow['fileid'];
                if (!isset($hiddenMap[$cand])) {
                    $found = $cand;
                    break;
                }
            }
            $nRes->closeCursor();
            return $found;
        };

        $item = [
            'id' => $id,
            'name' => (string) $row['name'],
            'relPath' => $relPath,
            'folder' => $folder,
            'mime' => $mime,
            'isVideo' => $isVideo,
            'needsConvert' => in_array($mime, self::CONVERT_MIMES, true),
            'size' => (int) $row['size'],
            'mtime' => $mtime,
            'hidden' => isset($hiddenMap[$id]),
            ...$this->buildMediaUrls($id, $mtime, $uid, $path, $mime),
            'shareUrl' => $shareToken !== null ? $this->getPublicShareUrl($shareToken) : null,
            'ai' => $aiMap[$id] ?? null,
        ];

        return new JSONResponse([
            'item' => $item,
            'prevId' => $findNeighbor(true),
            'nextId' => $findNeighbor(false),
        ]);
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function folder(int $fileid = 0, string $path = '', string $sort = 'mtime', string $dir = 'desc'): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return new JSONResponse(['error' => 'Storage not found'], Http::STATUS_NOT_FOUND);
        }

        // Resolve target file row to get its parent folder
        $target = false;
        if ($fileid > 0) {
            $tQb = $this->db->getQueryBuilder();
            $tQb->select('fileid', 'parent', 'path')
                ->from('filecache')
                ->where($tQb->expr()->eq('storage', $tQb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
                ->andWhere($tQb->expr()->eq('fileid', $tQb->createNamedParameter($fileid, IQueryBuilder::PARAM_INT)))
                ->setMaxResults(1);
            $tRes = $tQb->executeQuery();
            $target = $tRes->fetch();
            $tRes->closeCursor();
        }
        if ($target === false && $path !== '') {
            $norm = ltrim(rawurldecode($path), '/');
            if (!str_starts_with($norm, 'files/')) {
                $norm = 'files/' . $norm;
            }
            $tQb = $this->db->getQueryBuilder();
            $tQb->select('fileid', 'parent', 'path')
                ->from('filecache')
                ->where($tQb->expr()->eq('storage', $tQb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
                ->andWhere($tQb->expr()->eq('path', $tQb->createNamedParameter($norm)))
                ->setMaxResults(1);
            $tRes = $tQb->executeQuery();
            $target = $tRes->fetch();
            $tRes->closeCursor();
        }
        if ($target === false) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }

        $targetId = (int) $target['fileid'];
        $parentId = (int) $target['parent'];

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.fileid', 'fc.path', 'fc.name', 'fc.size', 'fc.mtime', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('fc.parent', $qb->createNamedParameter($parentId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->gt('fc.size', $qb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->orX(
                $qb->expr()->andX(
                    $qb->expr()->like('m.mimetype', $qb->createNamedParameter('image/%')),
                    $qb->expr()->neq('m.mimetype', $qb->createNamedParameter('image/svg+xml')),
                ),
                $qb->expr()->like('m.mimetype', $qb->createNamedParameter('video/%')),
            ));
        $sqlDir = strtolower($dir) === 'asc' ? 'ASC' : 'DESC';
        switch (strtolower($sort)) {
            case 'name':
                $qb->orderBy('fc.name', $sqlDir);
                break;
            case 'size':
                $qb->orderBy('fc.size', $sqlDir)->addOrderBy('fc.name', $sqlDir);
                break;
            case 'mtime':
            default:
                $qb->orderBy('fc.mtime', $sqlDir)->addOrderBy('fc.name', $sqlDir);
                break;
        }
        $res = $qb->executeQuery();
        $rows = $res->fetchAll();
        $res->closeCursor();

        if ($rows === []) {
            return new JSONResponse(['error' => 'No media files'], Http::STATUS_NOT_FOUND);
        }

        // Fetch existing public link shares (without IN list to avoid QueryBuilder 1000-item Oracle limit)
        $sharesById = [];
        $sQb = $this->db->getQueryBuilder();
        $sQb->select('item_source', 'token')
            ->from('share')
            ->where($sQb->expr()->eq('share_type', $sQb->createNamedParameter(IShare::TYPE_LINK, IQueryBuilder::PARAM_INT)))
            ->andWhere($sQb->expr()->eq('uid_owner', $sQb->createNamedParameter($uid)));
        $sRes = $sQb->executeQuery();
        while (($sRow = $sRes->fetch()) !== false) {
            $token = (string) ($sRow['token'] ?? '');
            if ($token !== '') {
                $sharesById[(string) $sRow['item_source']] = $token;
            }
        }
        $sRes->closeCursor();

        $hiddenMap = $this->hiddenFiles->get($uid);
        $fileIds = array_map(static fn (array $r): int => (int) $r['fileid'], $rows);
        $aiMap = $this->aiIndex->getByFileIds($fileIds);
        $items = [];
        $startIndex = 0;
        foreach ($rows as $idx => $row) {
            $id = (int) $row['fileid'];
            if ($id === $targetId) {
                $startIndex = $idx;
            }
            $rowPath = (string) $row['path'];
            $relPath = str_starts_with($rowPath, 'files/') ? substr($rowPath, 6) : $rowPath;
            $dir = dirname($relPath);
            $folder = ($dir === '.' || $dir === '') ? '' : $dir;
            $mime = (string) $row['mimetype'];
            $mtime = (int) $row['mtime'];
            $isVideo = str_starts_with($mime, 'video/');
            $token = $sharesById[(string) $id] ?? null;

            $items[] = [
                'id' => $id,
                'name' => (string) $row['name'],
                'relPath' => $relPath,
                'folder' => $folder,
                'mime' => $mime,
                'isVideo' => $isVideo,
                'needsConvert' => in_array($mime, self::CONVERT_MIMES, true),
                'size' => (int) $row['size'],
                'mtime' => $mtime,
                'hidden' => isset($hiddenMap[$id]),
                ...$this->buildMediaUrls($id, $mtime, $uid, $rowPath, $mime),
                'shareUrl' => $token !== null ? $this->getPublicShareUrl($token) : null,
                'ai' => $aiMap[$id] ?? null,
            ];
        }

        $apiBase = rtrim($this->urlGenerator->linkToRoute('mosaic.Page.index'), '/');
        $davBase = rtrim($this->urlGenerator->getAbsoluteURL('/remote.php/dav/files/' . rawurlencode($uid)), '/');

        return new JSONResponse([
            'items' => $items,
            'startIndex' => $startIndex,
            'apiBase' => $apiBase,
            'davBase' => $davBase,
        ]);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    public function preview(int $fileId = 0, int $fileid = 0, int $x = 250, int $y = 250): Response
    {
        $id = $fileId > 0 ? $fileId : $fileid;
        $fallback = static function (): RedirectResponse {
            $rawQs = (string) ($_SERVER['QUERY_STRING'] ?? '');
            parse_str($rawQs, $params);
            $params['mosaic_fb'] = '1';
            $url = '/core/preview?' . http_build_query($params);
            return new RedirectResponse($url, Http::STATUS_TEMPORARY_REDIRECT);
        };

        $uid = $this->getUid();
        if (session_status() === PHP_SESSION_ACTIVE) {
            @session_write_close();
        }
        if ($uid === null || $id <= 0) {
            return $fallback();
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return $fallback();
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.path', 'fc.size', 'fc.mtime', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('fc.fileid', $qb->createNamedParameter($id, IQueryBuilder::PARAM_INT)))
            ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();

        if ($row === false || (int) $row['size'] <= 0) {
            return $fallback();
        }

        $mime = (string) $row['mimetype'];
        $isImage = str_starts_with($mime, 'image/') && $mime !== 'image/svg+xml';
        $isVideo = str_starts_with($mime, 'video/');
        if (!$isImage && !$isVideo) {
            return $fallback();
        }

        $rowPath = (string) $row['path'];
        $mtime = (int) $row['mtime'];
        $maxDim = max($x, $y);
        $token = $this->urlSigner->userToken($id, $mtime, $uid . '/' . $rowPath, $mime);
        if ($token === null || !$this->isThumbdReachable()) {
            return $fallback();
        }

        // fb=1: files the daemon cannot render are sent back to Nextcloud's own preview generator
        $query = 'fb=1&x=' . max(16, $x) . '&y=' . max(16, $y);
        $url = $isImage && $mime !== 'image/gif' && $maxDim > 512
            ? '/mosaic-img/' . $token . '?w=' . min(2560, $maxDim) . '&' . $query
            : '/mosaic-thumb/' . $token . '?' . $query;

        $resp = new RedirectResponse($url, Http::STATUS_TEMPORARY_REDIRECT);
        $resp->addHeader('X-Mosaic-Preview', '1');
        $resp->cacheFor(3600);
        return $resp;
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function thumbs(string $ids = ''): JSONResponse
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            @session_write_close();
        }

        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        $userFilesRoot = $this->getUserFilesRoot($uid);
        if ($storageId === null || $userFilesRoot === null) {
            return new JSONResponse(['thumbs' => new \stdClass()]);
        }

        $parsedIds = [];
        foreach (explode(',', $ids) as $part) {
            $id = (int) trim($part);
            if ($id > 0) {
                $parsedIds[$id] = $id;
            }
            if (count($parsedIds) >= self::MAX_BATCH_THUMBS) {
                break;
            }
        }
        if ($parsedIds === []) {
            return new JSONResponse(['thumbs' => new \stdClass()]);
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.fileid', 'fc.path', 'fc.mtime', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->like('fc.path', $qb->createNamedParameter('files/%')))
            ->andWhere($qb->expr()->in('fc.fileid', $qb->createNamedParameter(array_values($parsedIds), IQueryBuilder::PARAM_INT_ARRAY)));

        $res = $qb->executeQuery();
        $rows = $res->fetchAll();
        $res->closeCursor();

        // Try Rust mosaic-thumbd daemon first (parallel EXIF + SIMD resize + RAM cache)
        $daemonItems = [];
        $resolvedRows = [];
        foreach ($rows as $row) {
            $realPath = $this->resolveSafePath($userFilesRoot, (string) $row['path']);
            if ($realPath === null) {
                continue;
            }
            $row['__realPath'] = $realPath;
            $resolvedRows[] = $row;
            $daemonItems[] = [
                'id' => (int) $row['fileid'],
                'path' => $realPath,
                'mtime' => (int) $row['mtime'],
                'mime' => (string) $row['mimetype'],
            ];
        }

        if ($daemonItems !== [] && function_exists('curl_init')) {
            $ch = curl_init($this->getThumbdBaseUrl() . '/batch');
            if ($ch !== false) {
                $payload = json_encode(['items' => $daemonItems]);
                curl_setopt_array($ch, [
                    CURLOPT_POST => true,
                    CURLOPT_POSTFIELDS => $payload,
                    CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
                    CURLOPT_RETURNTRANSFER => true,
                    CURLOPT_TCP_NODELAY => true,
                    CURLOPT_CONNECTTIMEOUT_MS => 300,
                    CURLOPT_TIMEOUT => 15,
                ]);
                $rawResp = curl_exec($ch);
                $httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
                curl_close($ch);
                if (is_string($rawResp) && $httpCode === 200) {
                    $decoded = json_decode($rawResp, true);
                    if (is_array($decoded) && isset($decoded['thumbs']) && is_array($decoded['thumbs'])) {
                        $response = new JSONResponse([
                            'thumbs' => $decoded['thumbs'] === [] ? new \stdClass() : $decoded['thumbs'],
                        ]);
                        $response->cacheFor(3600);
                        return $response;
                    }
                }
            }
        }

        // Automatic fallback: PHP EXIF/Imagick/ffmpeg + tmpfs cache
        $cacheDir = $this->getThumbCacheDir($uid);
        $thumbs = [];

        foreach ($resolvedRows as $row) {
            $fileid = (int) $row['fileid'];
            $mtime = (int) $row['mtime'];
            $mime = (string) $row['mimetype'];
            $realPath = (string) $row['__realPath'];

            $cacheFile = $cacheDir . '/' . $fileid . '_' . $mtime . '.jpg';
            $bytes = null;
            if (is_file($cacheFile)) {
                $cached = @file_get_contents($cacheFile);
                if (is_string($cached) && $cached !== '') {
                    $bytes = $cached;
                }
            }

            if ($bytes === null) {
                $bytes = $this->generateThumbBytes($realPath, $mime);
                if ($bytes !== null && $bytes !== '') {
                    $tmpFile = $cacheFile . '.' . getmypid() . '.tmp';
                    if (@file_put_contents($tmpFile, $bytes) !== false) {
                        @rename($tmpFile, $cacheFile);
                    }
                }
            }

            if ($bytes !== null && $bytes !== '') {
                $thumbs[(string) $fileid] = 'data:image/jpeg;base64,' . base64_encode($bytes);
            }
        }

        $response = new JSONResponse([
            'thumbs' => $thumbs === [] ? new \stdClass() : $thumbs,
        ]);
        $response->cacheFor(3600);
        return $response;
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function view(int $fileid): Response
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            @session_write_close();
        }

        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        $userFilesRoot = $this->getUserFilesRoot($uid);
        if ($storageId === null || $userFilesRoot === null) {
            return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.path', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('fc.fileid', $qb->createNamedParameter($fileid, IQueryBuilder::PARAM_INT)))
            ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();

        if ($row === false) {
            return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
        }

        $realPath = $this->resolveSafePath($userFilesRoot, (string) $row['path']);
        if ($realPath === null) {
            return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
        }

        if (!class_exists(\Imagick::class)) {
            return new JSONResponse(['error' => 'Imagick unavailable'], Http::STATUS_INTERNAL_SERVER_ERROR);
        }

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

            $response = new DataDisplayResponse($blob, Http::STATUS_OK, [
                'Content-Type' => 'image/jpeg',
            ]);
            $response->cacheFor(86400);
            return $response;
        } catch (\Throwable $e) {
            return new JSONResponse(['error' => $e->getMessage()], Http::STATUS_INTERNAL_SERVER_ERROR);
        }
    }

    #[NoAdminRequired]
    public function createShare(int $fileid): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }

        $nodes = $this->rootFolder->getUserFolder($uid)->getById($fileid);
        if ($nodes === []) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }
        $node = $nodes[0];
        if (!$node instanceof Node) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }

        $existing = $this->shareManager->getSharesBy($uid, IShare::TYPE_LINK, $node, false, 1);
        if ($existing !== []) {
            $token = (string) $existing[0]->getToken();
            return new JSONResponse([
                'url' => $this->getPublicShareUrl($token),
                'token' => $token,
                'existing' => true,
            ]);
        }

        try {
            $share = $this->shareManager->newShare();
            $share->setNode($node);
            $share->setShareType(IShare::TYPE_LINK);
            $share->setSharedBy($uid);
            $share->setShareOwner($uid);
            $share->setPermissions(Constants::PERMISSION_READ);

            $created = $this->shareManager->createShare($share);
            $token = (string) $created->getToken();

            return new JSONResponse([
                'url' => $this->getPublicShareUrl($token),
                'token' => $token,
                'existing' => false,
            ]);
        } catch (\Throwable $e) {
            return new JSONResponse(['error' => $e->getMessage()], Http::STATUS_INTERNAL_SERVER_ERROR);
        }
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function hidden(): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        return new JSONResponse(['ids' => array_keys($this->hiddenFiles->get($uid))]);
    }

    #[NoAdminRequired]
    public function toggleHide(int $fileid): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return new JSONResponse(['error' => 'Storage not found'], Http::STATUS_NOT_FOUND);
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('fileid')
            ->from('filecache')
            ->where($qb->expr()->eq('storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('fileid', $qb->createNamedParameter($fileid, IQueryBuilder::PARAM_INT)))
            ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if ($row === false) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }

        $map = $this->hiddenFiles->get($uid);
        if (isset($map[$fileid])) {
            unset($map[$fileid]);
            $hidden = false;
        } else {
            $map[$fileid] = true;
            $hidden = true;
        }
        $this->hiddenFiles->save($uid, $map);

        return new JSONResponse([
            'id' => $fileid,
            'hidden' => $hidden,
            'hiddenCount' => count($map),
        ]);
    }

    #[NoAdminRequired]
    public function deleteShare(int $fileid): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }

        $nodes = $this->rootFolder->getUserFolder($uid)->getById($fileid);
        if ($nodes === []) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }
        $node = $nodes[0];
        if (!$node instanceof Node) {
            return new JSONResponse(['error' => 'File not found'], Http::STATUS_NOT_FOUND);
        }

        try {
            $shares = $this->shareManager->getSharesBy($uid, IShare::TYPE_LINK, $node, false, -1);
            foreach ($shares as $share) {
                $this->shareManager->deleteShare($share);
            }
            return new JSONResponse(['deleted' => true]);
        } catch (\Throwable $e) {
            return new JSONResponse(['error' => $e->getMessage()], Http::STATUS_INTERNAL_SERVER_ERROR);
        }
    }

    private function verifyAiToken(): bool
    {
        $expected = trim((string) $this->config->getSystemValue('mosaic.ai_token', ''));
        if ($expected === '') {
            return false;
        }
        $provided = trim((string) $this->request->getHeader('X-Mosaic-AI-Token'));
        return $provided !== '' && hash_equals($expected, $provided);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    public function aiPending(string $user = '', int $limit = 50, int $afterId = 0): JSONResponse
    {
        if (!$this->verifyAiToken()) {
            return new JSONResponse(['error' => 'Forbidden'], Http::STATUS_FORBIDDEN);
        }
        $user = trim($user);
        if ($user === '') {
            return new JSONResponse(['error' => 'Missing user'], Http::STATUS_BAD_REQUEST);
        }
        $storageId = $this->getStorageNumericId($user);
        if ($storageId === null) {
            return new JSONResponse(['error' => 'User storage not found'], Http::STATUS_NOT_FOUND);
        }

        $this->aiIndex->ensureTable();
        $limit = max(1, min(200, $limit));

        $qb = $this->db->getQueryBuilder();
        $qb->select('fc.fileid', 'fc.path', 'fc.name', 'fc.mtime', 'm.mimetype')
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $qb->expr()->eq('fc.mimetype', 'm.id'))
            ->leftJoin('fc', 'mosaic_ai', 'ai', $qb->expr()->eq('ai.fileid', 'fc.fileid'))
            ->where($qb->expr()->eq('fc.storage', $qb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->like('fc.path', $qb->createNamedParameter('files/%')))
            ->andWhere($qb->expr()->gt('fc.size', $qb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->like('m.mimetype', $qb->createNamedParameter('image/%')))
            ->andWhere($qb->expr()->neq('m.mimetype', $qb->createNamedParameter('image/svg+xml')))
            ->andWhere($qb->expr()->orX(
                $qb->expr()->isNull('ai.fileid'),
                $qb->expr()->neq('ai.mtime', 'fc.mtime'),
            ));

        if ($afterId > 0) {
            $qb->andWhere($qb->expr()->gt('fc.fileid', $qb->createNamedParameter($afterId, IQueryBuilder::PARAM_INT)))
                ->orderBy('fc.fileid', 'ASC');
        } else {
            $qb->orderBy('fc.mtime', 'DESC')
                ->addOrderBy('fc.fileid', 'DESC');
        }

        $qb->setMaxResults($limit);
        $res = $qb->executeQuery();
        $rows = $res->fetchAll();
        $res->closeCursor();

        $items = [];
        foreach ($rows as $row) {
            $id = (int) $row['fileid'];
            $mtime = (int) $row['mtime'];
            $fcPath = (string) $row['path'];
            $mime = (string) $row['mimetype'];
            $token = $this->urlSigner->userToken($id, $mtime, $user . '/' . $fcPath, $mime);
            if ($token === null) {
                continue;
            }
            $items[] = [
                'id' => $id,
                'mtime' => $mtime,
                'name' => (string) $row['name'],
                'path' => $fcPath,
                'mime' => $mime,
                'imageUrl' => '/mosaic-img/' . $token . '?w=1024',
            ];
        }

        return new JSONResponse([
            'items' => $items,
            'stats' => $this->aiIndex->getStats($storageId),
        ]);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    public function aiSave(): JSONResponse
    {
        if (!$this->verifyAiToken()) {
            return new JSONResponse(['error' => 'Forbidden'], Http::STATUS_FORBIDDEN);
        }
        $raw = (string) file_get_contents('php://input');
        $body = json_decode($raw, true);
        if (!is_array($body) || !isset($body['items']) || !is_array($body['items'])) {
            return new JSONResponse(['error' => 'Invalid JSON'], Http::STATUS_BAD_REQUEST);
        }

        $model = (string) ($body['model'] ?? '');
        $syncSystemTags = (bool) ($body['syncSystemTags'] ?? true);
        $this->aiIndex->ensureTable();

        $saved = 0;
        foreach (array_slice($body['items'], 0, 100) as $it) {
            if (!is_array($it)) {
                continue;
            }
            $id = (int) ($it['id'] ?? 0);
            $mtime = (int) ($it['mtime'] ?? 0);
            if ($id <= 0) {
                continue;
            }
            $category = (string) ($it['category'] ?? 'photo');
            $tags = isset($it['tags']) && is_array($it['tags']) ? $it['tags'] : [];
            $desc = (string) ($it['description'] ?? '');
            $ocr = (string) ($it['ocr'] ?? '');
            $this->aiIndex->upsert($id, $mtime, $category, $tags, $desc, $ocr, $model, $syncSystemTags);
            $saved += 1;
        }

        return new JSONResponse(['saved' => $saved]);
    }

    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function aiStats(): JSONResponse
    {
        $uid = $this->getUid();
        if ($uid === null) {
            return new JSONResponse(['error' => 'Unauthorized'], Http::STATUS_UNAUTHORIZED);
        }
        $storageId = $this->getStorageNumericId($uid);
        if ($storageId === null) {
            return new JSONResponse(['total' => 0, 'indexed' => 0, 'pending' => 0]);
        }
        return new JSONResponse($this->aiIndex->getStats($storageId));
    }
}
