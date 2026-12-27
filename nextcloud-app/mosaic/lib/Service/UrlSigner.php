<?php

declare(strict_types=1);

namespace OCA\Mosaic\Service;

use OCP\IConfig;

/**
 * Issues the "<payload>/<hmac>" tokens mosaic-thumbd accepts. One token is valid for every
 * daemon route (/mosaic-thumb/, /mosaic-img/, /mosaic-video/, /mosaic-video-info/).
 */
final class UrlSigner
{
    private const SECRET_FILE = '/etc/mosaic-thumbd.secret';

    private ?string $secret = null;

    public function __construct(private readonly IConfig $config)
    {
    }

    /**
     * Expiry rounded up to a fixed window, so the same file keeps the same URL (and stays in the
     * browser cache) until the window turns over. Valid for at least $minTtl seconds.
     */
    public static function stableExpiry(int $window, int $minTtl): int
    {
        return (intdiv(time(), $window) + 1) * $window + $minTtl;
    }

    /**
     * Token for the file's own user.
     */
    public function userToken(int $id, int $mtime, string $relPath, string $mime): ?string
    {
        return $this->sign([
            'i' => $id,
            'm' => $mtime,
            'p' => $relPath,
            't' => $mime,
            'e' => self::stableExpiry(43200, 86400),
        ]);
    }

    /**
     * Token for anonymous visitors: the path (owner + folders) is encrypted and the lifetime is
     * short, because a token outlives the revocation of the share it was issued for.
     */
    public function publicToken(int $id, int $mtime, string $relPath, string $mime, ?int $shareExpires): ?string
    {
        $secret = $this->secret();
        if ($secret === '' || !function_exists('sodium_crypto_aead_chacha20poly1305_ietf_encrypt')) {
            return null;
        }
        $expires = self::stableExpiry(3600, 3600);
        if ($shareExpires !== null) {
            $expires = min($expires, $shareExpires);
        }
        $key = hash_hmac('sha256', 'mosaic-path-v1', $secret, true);
        // Deterministic nonce: same path, same ciphertext, stable URL. Never reused for another path.
        $nonce = substr(hash_hmac('sha256', 'nonce:' . $relPath, $secret, true), 0, 12);
        $sealed = sodium_crypto_aead_chacha20poly1305_ietf_encrypt($relPath, '', $nonce, $key);

        return $this->sign([
            'i' => $id,
            'm' => $mtime,
            'x' => self::base64Url($nonce . $sealed),
            't' => $mime,
            'e' => $expires,
        ]);
    }

    private function secret(): string
    {
        if ($this->secret === null) {
            $raw = @file_get_contents((string) $this->config->getSystemValue('mosaic.secret_file', self::SECRET_FILE));
            $this->secret = is_string($raw) ? trim($raw) : '';
        }
        return $this->secret;
    }

    /**
     * @param array<string, int|string> $payload
     */
    private function sign(array $payload): ?string
    {
        $secret = $this->secret();
        $json = json_encode($payload, JSON_UNESCAPED_SLASHES);
        if ($secret === '' || !is_string($json)) {
            return null;
        }
        $b64 = self::base64Url($json);
        return $b64 . '/' . hash_hmac('sha256', $b64, $secret);
    }

    private static function base64Url(string $raw): string
    {
        return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    }
}
