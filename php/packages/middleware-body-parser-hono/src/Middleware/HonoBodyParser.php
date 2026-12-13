<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use InvalidArgumentException;
use JsonException;
use LengthException;
use RuntimeException;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;

final class HonoBodyParser
{
    /** @param array<string,mixed>|null $options */
    public function jsonParserFactory(?array $options = null): Closure
    {
        $limit = $options['limit'] ?? '100kb';
        if (! preg_match('/^([\d.]+)\s*(b|kb|mb|gb)?$/iD', (string) $limit, $match) || ! is_numeric($match[1])) {
            throw new InvalidArgumentException('Invalid request body limit.');
        }
        $bytes = floor((float) $match[1] * (['b' => 1, 'kb' => 1024, 'mb' => 1048576, 'gb' => 1073741824][strtolower($match[2] ?? 'b')]));
        if ($bytes < 1 || $bytes > 9007199254740991) {
            throw new InvalidArgumentException('Invalid request body limit.');
        }

        return fn (Request $request, mixed $response, callable $next) => $this->parse($request, $next, (int) $bytes, $options ?? [], false);
    }

    public function __invoke(Request $request, mixed $response, callable $next): mixed
    {
        return $this->parse($request, $next, 2097152, [], true);
    }

    private static function matches(string $actual, string $offered): bool
    {
        [$type,$sub] = array_pad(explode('/', strtolower($offered), 2), 2, '');
        [$a,$b] = array_pad(explode('/', $actual, 2), 2, '');
        if (! $type || ! $sub || ! $a || ! $b) {
            return $actual === strtolower($offered);
        }

        return ($type === '*' || $type === $a) && ($sub === '*' || $sub === $b || (str_starts_with($sub, '*+') && str_ends_with($b, substr($sub, 1))));
    }

    private static function form(string $raw): object
    {
        $fields = [];
        $count = 0;
        foreach (explode('&', $raw) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$name,$value] = array_pad(explode('=', $pair, 2), 2, '');
            $value = urldecode($value);
            if (++$count > 100 || strlen($value) > 1048576) {
                throw new LengthException;
            }
            try {
                $parsed = json_decode($value, false, flags: JSON_THROW_ON_ERROR);
            } catch (JsonException) {
                $parsed = $value;
            }
            $fields[urldecode($name)] = $parsed;
        }

        return (object) $fields;
    }

    /** @param array<string,mixed> $options */
    private function parse(Request $request, callable $next, int $limit, array $options, bool $general): mixed
    {
        $type = strtolower(trim(explode(';', $request->headers->get('Content-Type') ?? '')[0]));
        $form = $general && $type === 'application/x-www-form-urlencoded';
        if ($request->attributes->has('body') || (! $form && ! array_any((array) ($options['type'] ?? 'application/json'), static fn ($t) => self::matches($type, $t)))) {
            $request->attributes->set('body', $request->attributes->get('body') ?? new \stdClass);

            return $next();
        }
        try {
            if ((float) $request->headers->get('Content-Length', '0') > $limit) {
                throw new LengthException;
            }
            $stream = $request->getContent(true);
            $raw = stream_get_contents($stream, $limit + 1);
            if ($raw === false || strlen($raw) > $limit) {
                throw new LengthException;
            }
            if (str_starts_with($raw, "\xEF\xBB\xBF")) {
                $raw = substr($raw, 3);
            }
            if ($form) {
                $body = self::form($raw);
            } else {
                if ($general && $raw !== '') {
                    $request->attributes->set('rawBody', $raw);
                }
                if ($raw !== '' && ($options['strict'] ?? true) !== false && ! preg_match('/^[\x20\t\r\n]*[\[{]/', $raw)) {
                    throw new JsonException;
                }
                $body = $raw === '' ? new \stdClass : json_decode($raw, false, flags: JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
            }
        } catch (JsonException|LengthException) {
            if (! $form) {
                return $next(new RuntimeException('Invalid JSON request body.'));
            }

            return new JsonResponse(['error' => 'The request is too large.', 'errorKey' => 'middleware.error.payloadTooLarge'], 413);
        }
        $request->attributes->set('body', $body);
        if (is_object($body) || is_array($body)) {
            $request->request->replace((array) $body);
        }

        return $next();
    }
}
