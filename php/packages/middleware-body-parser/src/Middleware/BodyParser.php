<?php

declare(strict_types=1);

namespace Molecule\Middleware;

use Closure;
use LogicException;
use Molecule\Bonds;
use Symfony\Component\HttpFoundation\Request;

final readonly class BodyParser
{
    private const KEY = 'middleware:body-parser';

    public function __construct(private Bonds $bonds) {}

    public function setBodyParser(callable $handler): void
    {
        $this->bonds->bond(self::KEY, Closure::fromCallable($handler));
    }

    public function hasBodyParser(): bool
    {
        return $this->bonds->isBonded(self::KEY);
    }

    public function getBodyParser(): callable
    {
        return $this->bonds->get(self::KEY) ?? throw new LogicException('No body parser implementation has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express).');
    }

    public function bodyParser(mixed $request, mixed $response, callable $next): mixed
    {
        return ($this->getBodyParser())($request, $response, $next);
    }

    public function setJsonParserFactory(callable $factory): void
    {
        $this->bonds->bond(self::KEY.':json-factory', Closure::fromCallable($factory));
    }

    public function getJsonParserFactory(): ?callable
    {
        return $this->bonds->get(self::KEY.':json-factory');
    }

    /**
     * @param array<string,mixed>|null $options */
    public function createJsonParser(?array $options = null): callable
    {
        $factory = $this->getJsonParserFactory() ?? throw new LogicException('No JSON parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express).');

        return $factory($options);
    }

    public const DEFAULT_MAX_FILE_BYTES = 10485760;

    public const DEFAULT_MAX_FIELDS = 20;

    public const DEFAULT_MAX_FIELD_BYTES = 65536;

    public function setUploadParserFactory(callable $factory): void
    {
        $this->bonds->bond(self::KEY.':upload-factory', Closure::fromCallable($factory));
    }

    public function getUploadParserFactory(): ?callable
    {
        return $this->bonds->get(self::KEY.':upload-factory');
    }

    /** @param array<string,mixed> $options */
    public function createUploadParser(array $options): Closure
    {
        $parser = null;

        return function (mixed $req, mixed $res, callable $next) use (&$parser, $options) {
            if ($parser === null) {
                $factory = $this->getUploadParserFactory();
                if (! $factory) {
                    return $next(new LogicException('No upload parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express) and call setUploadParserFactory().'));
                }
                $parser = $factory($options);
            }

            return $parser($req, $res, $next);
        };
    }

    /** @param list<mixed> $files */
    public static function setParsedUploads(Request $req, string $field, array $files): void
    {
        $uploads = $req->attributes->get('uploads', []);
        $uploads[$field] = $files;
        $req->attributes->set('uploads', $uploads);
    }

    /** @return list<mixed> */
    public static function getParsedUploads(?Request $req, ?string $field = null): array
    {
        $uploads = $req?->attributes->get('uploads') ?? [];

        return array_values($field === null ? array_merge(...array_values($uploads)) : ($uploads[$field] ?? []));
    }
}
