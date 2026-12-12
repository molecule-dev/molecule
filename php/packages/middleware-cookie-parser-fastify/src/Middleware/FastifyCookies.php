<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use DateTimeImmutable;
use DateTimeInterface;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\Request;

final class FastifyCookies extends CookieAdapter
{
    protected function stripsQuotes(): bool
    {
        return false;
    }

    /**
     * @param  string|list<string>|null  $secret
     * @param  array{decode?:callable}|null  $options
     */
    public function cookieParserFactory(#[\SensitiveParameter] string|array|null $secret = null, ?array $options = null): Closure
    {
        $inner = parent::cookieParserFactory($secret, $options);
        $keys = is_string($secret) ? [$secret] : ($secret ?? []);

        return static function (Request $request, mixed $response, callable $next) use ($inner, $keys) {
            if (! $request->attributes->has('signedCookies')) {
                $request->attributes->set('secret', $keys[0] ?? null);
            }

            return $inner($request, $response, $next);
        };
    }

    public function signCookie(string $value, #[\SensitiveParameter] string $secret): string
    {
        return 's:'.$value.'.'.self::signature($value, $secret);
    }

    /** @param list<string> $secrets */
    public function unsignCookie(string $signed, #[\SensitiveParameter] array $secrets): string|false
    {
        $split = strrpos($signed, '.');
        if ($split === false) {
            return false;
        }
        $value = substr($signed, 0, $split);
        $mac = substr($signed, $split + 1);
        if (! preg_match('/^[A-Za-z0-9+\/]{43}$/D', $mac)) {
            return false;
        }
        foreach ($secrets as $secret) {
            if ($this->verifyCookie($value, $mac, $secret)) {
                return $value;
            }
        }

        return false;
    }

    /** @param array<string,mixed> $options */
    public function serializeCookie(string $name, string $value, array $options = [], #[\SensitiveParameter] ?string $secret = null, ?int $nowMs = null): string
    {
        if (! empty($options['signed'])) {
            if (! $secret) {
                throw new InvalidArgumentException('Signed cookies require a configured cookie signing secret.');
            }
            $value = $this->signCookie($value, $secret);
        }
        if (! preg_match('/^[\x21-\x3a\x3c\x3e-\x7e]+$/D', $name)) {
            throw new InvalidArgumentException('argument name is invalid: '.$name);
        }
        $encoded = $value === ''
            ? ''
            : (isset($options['encode']) ? (string) $options['encode']($value) : strtr(rawurlencode($value), ['%21' => '!', '%2A' => '*', '%27' => "'", '%28' => '(', '%29' => ')']));
        if (! preg_match('/^[\x21-\x3a\x3c-\x7e]*$/D', $encoded)) {
            throw new InvalidArgumentException('argument val is invalid: '.$value);
        }
        $line = $name.'='.$encoded;
        $expires = $options['expires'] ?? null;
        if (isset($options['maxAge'])) {
            $maxAgeSec = (int) floor((float) $options['maxAge'] / 1000);
            $line .= '; Max-Age='.$maxAgeSec;
            $expires = DateTimeImmutable::createFromTimestamp((($nowMs ?? (int) floor(microtime(true) * 1000)) + (float) $options['maxAge']) / 1000);
        }
        if (! empty($options['domain'])) {
            $domain = (string) $options['domain'];
            if (! preg_match('/^([.]?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/iD', $domain)) {
                throw new InvalidArgumentException('option domain is invalid: '.$domain);
            }
            $line .= '; Domain='.$domain;
        }
        $path = array_key_exists('path', $options) ? $options['path'] : '/';
        if (is_string($path) && $path !== '') {
            if (! preg_match('/^[\x20-\x3a\x3d-\x7e]*$/D', $path)) {
                throw new InvalidArgumentException('option path is invalid: '.$path);
            }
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
            $setting = $options[$key] === true ? 'strict' : strtolower((string) $options[$key]);
            if (! in_array($setting, $allowed, true)) {
                throw new InvalidArgumentException('option '.$key.' is invalid: '.(string) $options[$key]);
            }
            $line .= '; '.ucfirst($key).'='.ucfirst($setting);
        }

        return $line;
    }
}
