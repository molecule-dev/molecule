<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use Illuminate\Http\Request as IlluminateRequest;
use InvalidArgumentException;
use JsonException;
use LengthException;
use Molecule\Bonds;
use Molecule\Core\Uploads;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Throwable;

final class FastifyBodyParser
{
    private const MEGABYTE = 1048576;

    private const FORM_MAX_FIELDS = 100;

    private const FORM_MAX_FIELD_BYTES = self::MEGABYTE;

    private const FORM_MAX_TOTAL_BYTES = 2 * self::MEGABYTE;

    public static function formatByteLimit(int $bytes): string
    {
        return $bytes >= self::MEGABYTE
            ? round($bytes / self::MEGABYTE, 1).' MB'
            : ($bytes >= 1024 ? round($bytes / 1024, 1).' KB' : $bytes.' B');
    }

    /** @param list<string>|null $types */
    public static function acceptsType(?array $types, string $mimeType): bool
    {
        if (! $types) {
            return true;
        }
        $mime = Uploads::baseUploadType($mimeType);
        foreach ($types as $type) {
            $accepted = strtolower(trim($type));
            if (str_ends_with($accepted, '/*') ? str_starts_with($mime, substr($accepted, 0, -1)) : $accepted === $mime) {
                return true;
            }
        }

        return false;
    }

    public static function isUrlEncoded(?string $type): bool
    {
        return (bool) preg_match('~^application/x-www-form-urlencoded(?:\s*;|$)~i', $type ?? '');
    }

    public static function isMultipartBody(?string $type): bool
    {
        return str_starts_with(strtolower($type ?? ''), 'multipart/');
    }

    private static function byteLimit(int|float|string $limit): int
    {
        if (! preg_match('/^([\d.]+)\s*(b|kb|mb|gb)?$/iD', (string) $limit, $match) || ! is_numeric($match[1])) {
            throw new InvalidArgumentException('Invalid request body limit.');
        }
        $units = ['b' => 1, 'kb' => 1024, 'mb' => self::MEGABYTE, 'gb' => self::MEGABYTE * 1024];
        $bytes = floor((float) $match[1] * $units[strtolower($match[2] ?? 'b')]);
        if ($bytes < 1 || $bytes > 9007199254740991) {
            throw new InvalidArgumentException('Invalid request body limit.');
        }

        return (int) $bytes;
    }

    private static function matchesType(string $actual, string $offered): bool
    {
        [$type, $subtype] = array_pad(explode('/', strtolower($offered), 2), 2, '');
        [$actualType, $actualSubtype] = array_pad(explode('/', $actual, 2), 2, '');
        if ($type === '' || $subtype === '' || $actualType === '' || $actualSubtype === '') {
            return $actual === strtolower($offered);
        }
        if ($type !== '*' && $type !== $actualType) {
            return false;
        }
        if (str_starts_with($subtype, '*+')) {
            return str_ends_with($actualSubtype, substr($subtype, 1));
        }

        return $subtype === '*' || $subtype === $actualSubtype;
    }

    /** @throws LengthException */
    private static function readStreamBytes(Request $req, int $limit): string
    {
        $declared = $req->headers->get('Content-Length');
        if ($declared !== null && is_numeric($declared) && (float) $declared > $limit) {
            throw new LengthException;
        }
        $stream = $req->getContent(true);
        $raw = stream_get_contents($stream, $limit + 1);
        if ($raw === false || strlen($raw) > $limit) {
            throw new LengthException;
        }

        return $raw;
    }

    /** @throws LengthException */
    private static function parseForm(string $raw): object
    {
        $fields = [];
        $count = 0;
        $totalBytes = 0;
        foreach (explode('&', $raw) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$name, $value] = array_pad(explode('=', $pair, 2), 2, '');
            $name = urldecode($name);
            $value = urldecode($value);
            if (++$count > self::FORM_MAX_FIELDS) {
                throw new LengthException;
            }
            $fieldBytes = strlen($value);
            if ($fieldBytes > self::FORM_MAX_FIELD_BYTES) {
                throw new LengthException;
            }
            $totalBytes += strlen($name) + $fieldBytes;
            if ($totalBytes > self::FORM_MAX_TOTAL_BYTES) {
                throw new LengthException;
            }
            try {
                $fields[$name] = json_decode($value, false, flags: JSON_THROW_ON_ERROR);
            } catch (JsonException) {
                $fields[$name] = $value;
            }
        }

        return (object) $fields;
    }

    public function __invoke(Request $req, mixed $res, callable $next): mixed
    {
        return $this->parse($req, $next, 2 * self::MEGABYTE, [], true);
    }

    /** @param array<string,mixed>|null $options */
    public function jsonParserFactory(?array $options = null): Closure
    {
        $opts = $options ?? [];
        $limit = self::byteLimit($opts['limit'] ?? '100kb');

        return fn (Request $req, mixed $res, callable $next) => $this->parse($req, $next, $limit, $opts, false);
    }

    /** @param array<string,mixed>|null $options */
    public function rawParserFactory(?array $options = null): Closure
    {
        $opts = $options ?? [];
        $limit = self::byteLimit($opts['limit'] ?? '100kb');
        $rawTypes = array_values((array) ($opts['type'] ?? 'application/octet-stream'));

        return static function (Request $req, mixed $res, callable $next) use ($limit, $rawTypes) {
            $rawContentType = $req->headers->get('Content-Type') ?? '';
            $mediaType = Uploads::baseUploadType($rawContentType);
            if ($req->attributes->has('body') || ! array_any($rawTypes, static fn ($offered) => is_string($offered) && self::matchesType($mediaType, $offered))) {
                return $next();
            }
            try {
                $buffer = self::readStreamBytes($req, $limit);
                $req->attributes->set('body', $buffer);
                if ($buffer !== '') {
                    $req->attributes->set('rawBody', $buffer);
                }
            } catch (LengthException) {
                return $next(new FastifyBodyError(413));
            } catch (Throwable) {
                return $next(new FastifyBodyError(400));
            }

            return $next();
        };
    }

    /** @param array{field:string,storage:callable,types?:list<string>,maxFiles?:int,maxFileBytes?:int,maxFields?:int,maxFieldBytes?:int,required?:bool,allowActiveTypes?:bool} $options */
    public function uploadParserFactory(array $options): Closure
    {
        return static function (Request $req, mixed $res, callable $next) use ($options) {
            $httpReq = $req instanceof IlluminateRequest ? $req : IlluminateRequest::createFromBase($req);
            $uploads = new Uploads(new Bonds);
            $field = $options['field'];
            $type = $httpReq->headers->get('Content-Type') ?? '';
            if (Uploads::baseUploadType($type) === 'multipart/form-data') {
                if (! preg_match('/;\s*boundary=(?:"[^"]+"|[^;\s]+)/i', $type)) {
                    return new JsonResponse(['error' => 'Bad request.', 'errorKey' => 'middleware.error.badRequest'], 400);
                }
                try {
                    $uploads->setProvider($options['storage']());
                } catch (Throwable $e) {
                    return $next($e);
                }
            }
            $receive = $uploads->receiveUploads($options);
            try {
                return $receive($httpReq, static function (IlluminateRequest $handled) use ($req, $field, $next) {
                    BodyParser::setParsedUploads($req, $field, Uploads::getUploads($handled, $field));
                    $req->attributes->set('body', (object) $handled->request->all());

                    return $next();
                });
            } finally {
                BodyParser::setParsedUploads($req, $field, Uploads::getUploads($httpReq, $field));
            }
        };
    }

    /** @param array<string,mixed> $options */
    private function parse(Request $req, callable $next, int $limit, array $options, bool $parseForms): mixed
    {
        $rawContentType = $req->headers->get('Content-Type') ?? '';
        $mediaType = Uploads::baseUploadType($rawContentType);

        if (self::isMultipartBody($rawContentType)) {
            if (! $req->attributes->has('body')) {
                $req->attributes->set('body', new \stdClass);
            }

            return $next();
        }

        $form = $parseForms && self::isUrlEncoded($rawContentType);
        $jsonTypes = array_values((array) ($options['type'] ?? 'application/json'));
        $matchesJson = array_any($jsonTypes, static fn ($offered) => is_string($offered) && self::matchesType($mediaType, $offered));

        if ($req->attributes->has('body') || (! $form && ! $matchesJson)) {
            if (! $req->attributes->has('body')) {
                $req->attributes->set('body', new \stdClass);
            }

            return $next();
        }

        try {
            $raw = self::readStreamBytes($req, $limit);
            if ($form) {
                $body = self::parseForm($raw);
            } else {
                if ($parseForms && $raw !== '') {
                    $req->attributes->set('rawBody', $raw);
                }
                if ($raw !== '' && ($options['strict'] ?? true) !== false && ! preg_match('/^[\x20\t\r\n]*[\[{]/', $raw)) {
                    throw new JsonException('JSON request must contain an object or array.');
                }
                $body = $raw === '' ? new \stdClass : json_decode($raw, false, flags: JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
            }
        } catch (LengthException|JsonException $error) {
            $sizeError = $error instanceof LengthException;
            $status = $sizeError ? 413 : 400;
            $errorKey = $sizeError ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest';
            $message = $sizeError ? 'The request is too large.' : 'Bad request.';
            if (! $form) {
                return $next(new FastifyBodyError($status, $errorKey, $message));
            }

            return new JsonResponse(['error' => $message, 'errorKey' => $errorKey], $status);
        }

        $req->attributes->set('body', $body);
        if (is_object($body) || is_array($body)) {
            $req->request->replace((array) $body);
        }

        return $next();
    }
}
