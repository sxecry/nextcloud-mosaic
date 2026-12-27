<?php

declare(strict_types=1);

namespace OCA\Mosaic\Service;

use OCA\Mosaic\AppInfo\Application;
use OCP\IConfig;

/**
 * Per-user list of file ids flagged as hidden (blurred, skipped while stepping).
 */
final class HiddenFiles
{
    public function __construct(private readonly IConfig $config)
    {
    }

    /**
     * @return array<int, true>
     */
    public function get(string $uid): array
    {
        $ids = json_decode((string) $this->config->getUserValue($uid, Application::APP_ID, 'hidden_ids', '[]'), true);
        $map = [];
        foreach (is_array($ids) ? $ids : [] as $id) {
            if ((int) $id > 0) {
                $map[(int) $id] = true;
            }
        }
        return $map;
    }

    /**
     * @param array<int, true> $map
     */
    public function save(string $uid, array $map): void
    {
        $ids = array_keys($map);
        sort($ids);
        $this->config->setUserValue($uid, Application::APP_ID, 'hidden_ids', json_encode($ids));
    }
}
