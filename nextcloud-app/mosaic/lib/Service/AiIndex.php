<?php

declare(strict_types=1);

namespace OCA\Mosaic\Service;

use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

final class AiIndex
{
    private const VALID_CATEGORIES = ['photo', 'screenshot', 'document'];
    private ?bool $tableReady = null;

    public function __construct(
        private readonly IDBConnection $db,
    ) {
    }

    public function ensureTable(): bool
    {
        if ($this->tableReady !== null) {
            return $this->tableReady;
        }
        try {
            $sql = <<<'SQL'
CREATE TABLE IF NOT EXISTS `*PREFIX*mosaic_ai` (
    `fileid` BIGINT NOT NULL PRIMARY KEY,
    `mtime` BIGINT NOT NULL DEFAULT 0,
    `category` VARCHAR(32) NOT NULL DEFAULT 'photo',
    `tags` TEXT NOT NULL,
    `description` TEXT NOT NULL,
    `ocr_text` MEDIUMTEXT NOT NULL,
    `model` VARCHAR(64) NOT NULL DEFAULT '',
    `indexed_at` BIGINT NOT NULL DEFAULT 0,
    KEY `idx_mosaic_ai_category` (`category`),
    FULLTEXT KEY `idx_mosaic_ai_search` (`tags`, `description`, `ocr_text`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
SQL;
            $this->db->executeStatement($sql);
            $this->tableReady = true;
        } catch (\Throwable) {
            try {
                $this->db->executeQuery('SELECT 1 FROM `*PREFIX*mosaic_ai` LIMIT 1')->closeCursor();
                $this->tableReady = true;
            } catch (\Throwable) {
                $this->tableReady = false;
            }
        }
        return $this->tableReady;
    }

    /**
     * @param list<int> $fileIds
     * @return array<int, array{category: string, tags: list<string>, description: string, ocr: string}>
     */
    public function getByFileIds(array $fileIds): array
    {
        $clean = [];
        foreach ($fileIds as $id) {
            $i = (int) $id;
            if ($i > 0) {
                $clean[$i] = $i;
            }
        }
        if ($clean === [] || !$this->ensureTable()) {
            return [];
        }

        $out = [];
        foreach (array_chunk(array_values($clean), 500) as $chunk) {
            $qb = $this->db->getQueryBuilder();
            $qb->select('fileid', 'category', 'tags', 'description', 'ocr_text')
                ->from('mosaic_ai')
                ->where($qb->expr()->in('fileid', $qb->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)));
            $res = $qb->executeQuery();
            while (($row = $res->fetch()) !== false) {
                $fid = (int) $row['fileid'];
                $rawTags = (string) ($row['tags'] ?? '');
                $tags = [];
                foreach (explode(',', $rawTags) as $t) {
                    $t = trim($t);
                    if ($t !== '') {
                        $tags[] = $t;
                    }
                }
                $out[$fid] = [
                    'category' => (string) ($row['category'] ?? 'photo'),
                    'tags' => $tags,
                    'description' => (string) ($row['description'] ?? ''),
                    'ocr' => (string) ($row['ocr_text'] ?? ''),
                ];
            }
            $res->closeCursor();
        }
        return $out;
    }

    /**
     * @param list<string> $tags
     */
    public function upsert(
        int $fileId,
        int $mtime,
        string $category,
        array $tags,
        string $description,
        string $ocrText,
        string $model,
        bool $syncSystemTags = true,
    ): void {
        if ($fileId <= 0 || !$this->ensureTable()) {
            return;
        }

        $cat = strtolower(trim($category));
        if (!in_array($cat, self::VALID_CATEGORIES, true)) {
            $cat = 'photo';
        }

        $normTags = [];
        $seen = [];
        foreach ($tags as $t) {
            if (!is_string($t)) {
                continue;
            }
            // Also guard against comma-joined tag strings
            foreach (explode(',', $t) as $part) {
                $clean = mb_strtolower(trim($part), 'UTF-8');
                $len = mb_strlen($clean, 'UTF-8');
                if ($len < 1 || $len > 60 || isset($seen[$clean])) {
                    continue;
                }
                $seen[$clean] = true;
                $normTags[] = $clean;
                if (count($normTags) >= 18) {
                    break 2;
                }
            }
        }

        $tagsStr = implode(', ', $normTags);
        $desc = trim($description);
        $ocr = trim($ocrText);
        $modelStr = mb_substr(trim($model), 0, 64, 'UTF-8');
        $now = time();

        $sql = 'INSERT INTO `*PREFIX*mosaic_ai` (`fileid`, `mtime`, `category`, `tags`, `description`, `ocr_text`, `model`, `indexed_at`)'
            . ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            . ' ON DUPLICATE KEY UPDATE'
            . ' `mtime` = VALUES(`mtime`),'
            . ' `category` = VALUES(`category`),'
            . ' `tags` = VALUES(`tags`),'
            . ' `description` = VALUES(`description`),'
            . ' `ocr_text` = VALUES(`ocr_text`),'
            . ' `model` = VALUES(`model`),'
            . ' `indexed_at` = VALUES(`indexed_at`)';

        $this->db->executeStatement($sql, [
            $fileId,
            $mtime,
            $cat,
            $tagsStr,
            $desc,
            $ocr,
            $modelStr,
            $now,
        ]);

        if ($syncSystemTags && $normTags !== []) {
            $this->syncSystemTags($fileId, $normTags);
        }
    }

    /**
     * @param list<string> $tags
     */
    private function syncSystemTags(int $fileId, array $tags): void
    {
        $objectId = (string) $fileId;
        foreach ($tags as $tag) {
            $name = mb_substr($tag, 0, 64, 'UTF-8');
            if ($name === '') {
                continue;
            }
            try {
                $this->db->executeStatement(
                    'INSERT IGNORE INTO `*PREFIX*systemtag` (`name`, `visibility`, `editable`) VALUES (?, 1, 1)',
                    [$name],
                );
                $res = $this->db->executeQuery(
                    'SELECT `id` FROM `*PREFIX*systemtag` WHERE `name` = ? AND `visibility` = 1 AND `editable` = 1 LIMIT 1',
                    [$name],
                );
                $row = $res->fetch();
                $res->closeCursor();
                if ($row === false) {
                    continue;
                }
                $tagId = (int) $row['id'];
                if ($tagId > 0) {
                    $this->db->executeStatement(
                        'INSERT IGNORE INTO `*PREFIX*systemtag_object_mapping` (`objectid`, `objecttype`, `systemtagid`) VALUES (?, \'files\', ?)',
                        [$objectId, $tagId],
                    );
                }
            } catch (\Throwable) {
                // Non-fatal: keep AI row saved even if systemtag sync fails
            }
        }
    }

    /**
     * @return array{total: int, indexed: int, pending: int}
     */
    public function getStats(int $storageId): array
    {
        $totalQb = $this->db->getQueryBuilder();
        $totalQb->select($totalQb->func()->count('fc.fileid', 'cnt'))
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $totalQb->expr()->eq('fc.mimetype', 'm.id'))
            ->where($totalQb->expr()->eq('fc.storage', $totalQb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($totalQb->expr()->like('fc.path', $totalQb->createNamedParameter('files/%')))
            ->andWhere($totalQb->expr()->gt('fc.size', $totalQb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
            ->andWhere($totalQb->expr()->like('m.mimetype', $totalQb->createNamedParameter('image/%')))
            ->andWhere($totalQb->expr()->neq('m.mimetype', $totalQb->createNamedParameter('image/svg+xml')));
        $totalRes = $totalQb->executeQuery();
        $total = (int) ($totalRes->fetch()['cnt'] ?? 0);
        $totalRes->closeCursor();

        if (!$this->ensureTable()) {
            return ['total' => $total, 'indexed' => 0, 'pending' => $total];
        }

        $idxQb = $this->db->getQueryBuilder();
        $idxQb->select($idxQb->func()->count('fc.fileid', 'cnt'))
            ->from('filecache', 'fc')
            ->innerJoin('fc', 'mimetypes', 'm', $idxQb->expr()->eq('fc.mimetype', 'm.id'))
            ->innerJoin('fc', 'mosaic_ai', 'ai', $idxQb->expr()->andX(
                $idxQb->expr()->eq('ai.fileid', 'fc.fileid'),
                $idxQb->expr()->eq('ai.mtime', 'fc.mtime'),
            ))
            ->where($idxQb->expr()->eq('fc.storage', $idxQb->createNamedParameter($storageId, IQueryBuilder::PARAM_INT)))
            ->andWhere($idxQb->expr()->like('fc.path', $idxQb->createNamedParameter('files/%')))
            ->andWhere($idxQb->expr()->gt('fc.size', $idxQb->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
            ->andWhere($idxQb->expr()->like('m.mimetype', $idxQb->createNamedParameter('image/%')))
            ->andWhere($idxQb->expr()->neq('m.mimetype', $idxQb->createNamedParameter('image/svg+xml')));
        $idxRes = $idxQb->executeQuery();
        $indexed = (int) ($idxRes->fetch()['cnt'] ?? 0);
        $idxRes->closeCursor();

        return [
            'total' => $total,
            'indexed' => $indexed,
            'pending' => max(0, $total - $indexed),
        ];
    }
}
