<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Illuminate\Http\Client\Factory;
use Molecule\Contracts\PasswordRangeCache;
use RuntimeException;
use SensitiveParameter;

/** Defensive password screening using the HIBP range API. Only the five-character prefix leaves the process. */
final readonly class BreachCheck
{
    public function __construct(private Factory $http) {}

    /** @return array{prefix:string,suffix:string} */
    public static function sha1Split(#[SensitiveParameter] string $plaintext): array
    {
        $hash = strtoupper(sha1($plaintext));

        return ['prefix' => substr($hash, 0, 5), 'suffix' => substr($hash, 5)];
    }

    public static function findCountForSuffix(string $body, string $suffix): int
    {
        foreach (explode("\n", $body) as $line) {
            $fields = explode(':', $line, 2);
            if (isset($fields[1]) && strcasecmp($fields[0], $suffix) === 0) {
                return preg_match('/^\s*\+?([0-9]+)/u', $fields[1], $matches) ? (int) $matches[1] : 0;
            }
        }

        return 0;
    }

    /**
     * @param  array{apiUrl?:string,padding?:bool,userAgent?:string,timeoutMs?:int,cache?:PasswordRangeCache,cacheTtlMs?:int}  $options
     * @return array{pwned:bool,count:int}
     */
    public function checkPassword(#[SensitiveParameter] string $plaintext, array $options = []): array
    {
        ['prefix' => $prefix, 'suffix' => $suffix] = self::sha1Split($plaintext);
        $padding = $options['padding'] ?? true;
        $key = 'breach-check:'.$prefix.($padding ? ':padded' : ':plain');
        $cache = $options['cache'] ?? null;
        $body = $cache?->get($key);
        if (! is_string($body)) {
            $headers = ['User-Agent' => $options['userAgent'] ?? 'molecule-api-breach-check'];
            if ($padding) {
                $headers['Add-Padding'] = 'true';
            }
            $url = rtrim($options['apiUrl'] ?? 'https://api.pwnedpasswords.com/range', '/').'/'.$prefix;
            $response = $this->http->withHeaders($headers)->timeout(($options['timeoutMs'] ?? 5000) / 1000)->get($url);
            if (! $response->successful()) {
                throw new RuntimeException("breach-check: HIBP API returned {$response->status()} {$response->reason()}");
            }
            $body = $response->body();
            $cache?->set($key, $body, $options['cacheTtlMs'] ?? 60_000);
        }
        $count = self::findCountForSuffix($body, $suffix);

        return ['pwned' => $count > 0, 'count' => $count];
    }
}
