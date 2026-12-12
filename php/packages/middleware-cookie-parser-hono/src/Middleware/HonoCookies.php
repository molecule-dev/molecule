<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use DateTimeImmutable;
use DateTimeInterface;
use InvalidArgumentException;

final class HonoCookies extends CookieAdapter
{
    protected function stripsQuotes(): bool
    {
        return false;
    }

    /** @param array<string,mixed> $options */
    public function serializeCookie(string $name, string $value, array $options = [], #[\SensitiveParameter] ?string $secret = null, ?int $nowMs = null): string
    {
        if (! empty($options['signed'])) {
            if (! $secret) {
                throw new InvalidArgumentException('Signed cookies require a configured cookie signing secret.');
            }
            $value = 's:'.$value.'.'.self::signature($value, $secret);
        }
        $encoded = isset($options['encode']) ? $options['encode']($value) : strtr(rawurlencode($value), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']);
        if (! preg_match('/^[!#-\x2b\x2d-\x3a\x3c\x3e-\x5b\x5d-\x7e]+$/D', $name) || preg_match('/[;\x00-\x1f\x7f]/', $encoded)) {
            throw new InvalidArgumentException('Invalid cookie name or value');
        }
        $line = $name.'='.$encoded;
        $expires = $options['expires'] ?? null;
        if (isset($options['maxAge'])) {
            $line .= '; Max-Age='.floor($options['maxAge'] / 1000);
            $expires = DateTimeImmutable::createFromTimestamp((($nowMs ?? (int) floor(microtime(true) * 1000)) + $options['maxAge']) / 1000);
        }
        if (isset($options['domain'])) {
            if (! preg_match('/^[a-z0-9.-]+$/iD', $options['domain'])) {
                throw new InvalidArgumentException('Invalid domain');
            }
            $line .= '; Domain='.$options['domain'];
        }
        $path = $options['path'] ?? '/';
        if (preg_match('/[;\x00-\x1f\x7f]/', $path)) {
            throw new InvalidArgumentException('Invalid path');
        }
        if ($path !== '') {
            $line .= '; Path='.$path;
        }
        if ($expires instanceof DateTimeInterface) {
            $line .= '; Expires='.gmdate('D, d M Y H:i:s \G\M\T', $expires->getTimestamp());
        }
        foreach (['httpOnly' => 'HttpOnly', 'secure' => 'Secure', 'partitioned' => 'Partitioned'] as $key => $label) {
            if (! empty($options[$key])) {
                $line .= '; '.$label;
            }
        }
        foreach (['priority' => ['low', 'medium', 'high'], 'sameSite' => ['none', 'lax', 'strict']] as $key => $allowed) {
            if (empty($options[$key])) {
                continue;
            }
            $setting = $options[$key] === true ? 'strict' : strtolower($options[$key]);
            if (! in_array($setting, $allowed, true)) {
                throw new InvalidArgumentException('Invalid cookie option');
            }
            $line .= '; '.ucfirst($key).'='.ucfirst($setting);
        }

        return $line;
    }
}
