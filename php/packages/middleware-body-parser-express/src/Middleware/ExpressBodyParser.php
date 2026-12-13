<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Core\Uploads;
use Symfony\Component\HttpFoundation\JsonResponse;

final class ExpressBodyParser
{
    public static function formatByteLimit(int $bytes): string
    {
        return $bytes >= 1048576 ? round($bytes / 1048576, 1).' MB' : ($bytes >= 1024 ? round($bytes / 1024, 1).' KB' : $bytes.' B');
    }

    /** @param list<string>|null $types */
    public static function acceptsType(?array $types, string $mimeType): bool
    {
        $mime = Uploads::baseUploadType($mimeType);
        foreach ($types ?? [] as $type) {
            $type = strtolower(trim($type));
            if (str_ends_with($type, '/*') ? str_starts_with($mime, substr($type, 0, -1)) : $type === $mime) {
                return true;
            }
        }

        return ! $types;
    }

    public static function isUrlEncoded(?string $type): bool
    {
        return (bool) preg_match('~^application/x-www-form-urlencoded(?:\s*;|$)~i', $type ?? '');
    }

    public static function isMultipartBody(?string $type): bool
    {
        return str_starts_with(strtolower($type ?? ''), 'multipart/');
    }

    public function __invoke(Request $req, mixed $res, callable $next): mixed
    {
        $type = $req->headers->get('Content-Type');
        if (self::isUrlEncoded($type)) {
            return $this->form($req, $next);
        }
        if (self::isMultipartBody($type) || Uploads::baseUploadType($type ?? '') !== 'application/json') {
            if (! $req->attributes->has('body')) {
                $req->attributes->set('body', new \stdClass);
            }

            return $next();
        }

        return $this->json($req, $res, $next, 2097152, [], true);
    }

    private function form(Request $req, callable $next): mixed
    {
        $large = new JsonResponse(['error' => 'The request is too large.', 'errorKey' => 'middleware.error.payloadTooLarge'], 413);
        $raw = stream_get_contents($req->getContent(true), 6291657);
        if ($raw === false || strlen($raw) > 6291656) {
            return $large;
        }
        $fields = [];
        $size = $count = 0;
        for ($cursor = 0,$length = strlen($raw); $cursor < $length; $cursor = $end + 1) {
            $end = strpos($raw, '&', $cursor);
            if ($end === false) {
                $end = $length;
            }
            $pair = substr($raw, $cursor, $end - $cursor);
            if ($pair === '') {
                continue;
            }
            if (preg_match('/%(?![a-f0-9]{2})/i', $pair)) {
                return new JsonResponse(['error' => 'Bad request.', 'errorKey' => 'middleware.error.badRequest'], 400);
            }
            [$key,$value] = array_map('urldecode', array_pad(explode('=', $pair, 2), 2, ''));
            $size += strlen($key) + strlen($value);
            if (++$count > 100 || strlen($value) > 1048576 || $size > 2097152) {
                return $large;
            }
            try {
                $fields[$key] = json_decode($value, false, flags: JSON_THROW_ON_ERROR);
            } catch (\JsonException) {
                $fields[$key] = $value;
            }
        }
        $req->attributes->set('body', (object) $fields);
        $req->request->replace($fields);

        return $next();
    }

    /** @param array<string,mixed>|null $options */
    public function jsonParserFactory(?array $options = null): Closure
    {
        $limit = (string) ($options['limit'] ?? '100kb');
        if (! preg_match('/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/iD', $limit, $m)) {
            throw new \InvalidArgumentException('Invalid JSON size limit.');
        }
        $bytes = (int) floor((float) $m[1] * (['b' => 1, 'kb' => 1024, 'mb' => 1048576, 'gb' => 1073741824][strtolower($m[2] ?? 'b')]));

        return fn (Request $req, mixed $res, callable $next) => $this->json($req, $res, $next, $bytes, $options ?? [], false);
    }

    /** @param array<string,mixed> $options */
    private function json(Request $req, mixed $res, callable $next, int $limit, array $options, bool $general): mixed
    {
        $header = $req->headers->get('Content-Type') ?? '';
        $match = $options['type'] ?? 'application/json';
        $matches = is_callable($match) && ! is_string($match)
            ? $match($req)
            : array_any((array) $match, static fn ($type) => is_string($type) && fnmatch($type === 'json' ? 'application/json' : strtolower($type), Uploads::baseUploadType($header)));
        if (! $matches) {
            return $next();
        }
        if (preg_match('/;\s*charset=([^;]+)/i', $header, $m) && ! in_array(strtolower(trim($m[1], '" ')), ['utf-8', 'utf8'], true)) {
            return $next(new JsonBodyError(415));
        }
        $encoding = strtolower($req->headers->get('Content-Encoding') ?? 'identity');
        if (! in_array($encoding, ['identity', 'gzip', 'deflate'], true) || ($encoding !== 'identity' && ($options['inflate'] ?? true) === false)) {
            return $next(new JsonBodyError(415));
        }
        $raw = stream_get_contents($req->getContent(true), $limit + 1);
        if ($raw === false || strlen($raw) > $limit) {
            return $next(new JsonBodyError(413));
        }
        if ($encoding !== 'identity') {
            $raw = @zlib_decode($raw, $limit + 1);
            if ($raw === false) {
                return $next(new JsonBodyError(400));
            }
            if (strlen($raw) > $limit) {
                return $next(new JsonBodyError(413));
            }
        }
        if ($general && $raw !== '') {
            $req->attributes->set('rawBody', $raw);
        }
        if (isset($options['verify'])) {
            try {
                $options['verify']($req, $res, $raw, 'utf-8');
            } catch (\Throwable $e) {
                return $next($e);
            }
        }
        if (str_starts_with($raw, "\xEF\xBB\xBF")) {
            $raw = substr($raw, 3);
        }
        if ($raw !== '' && ($options['strict'] ?? true) && ! preg_match('/^[\x20\t\r\n]*[\[{]/', $raw)) {
            return $next(new JsonBodyError(400));
        }
        try {
            $body = $raw === '' ? new \stdClass : json_decode($raw, false, flags: JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
        } catch (\JsonException) {
            return $next(new JsonBodyError(400));
        }
        $req->attributes->set('body', $body);
        if (is_object($body) || is_array($body)) {
            $req->request->replace((array) $body);
        }

        return $next();
    }

    /** @param array{field:string,storage:callable,types?:list<string>,maxFiles?:int,maxFileBytes?:int,maxFields?:int,maxFieldBytes?:int,required?:bool,allowActiveTypes?:bool} $options */
    public function uploadParserFactory(array $options): Closure
    {
        return static function (Request $req, mixed $res, callable $next) use ($options) {
            $uploads = new Uploads(new Bonds);
            $field = $options['field'];
            $type = $req->headers->get('Content-Type') ?? '';
            if (Uploads::baseUploadType($type) === 'multipart/form-data') {
                if (! preg_match('/;\s*boundary=(?:"[^"]+"|[^;\s]+)/i', $type)) {
                    return new JsonResponse(['error' => 'Bad request.', 'errorKey' => 'middleware.error.badRequest'], 400);
                }
                try {
                    $uploads->setProvider($options['storage']());
                } catch (\Throwable $e) {
                    return $next($e);
                }
            }
            $receive = $uploads->receiveUploads($options);
            try {
                return $receive($req, static function (Request $req) use ($field, $next) {
                    BodyParser::setParsedUploads($req, $field, Uploads::getUploads($req, $field));
                    $req->attributes->set('body', (object) $req->request->all());

                    return $next();
                });
            } finally {
                BodyParser::setParsedUploads($req, $field, Uploads::getUploads($req, $field));
            }
        };
    }
}
