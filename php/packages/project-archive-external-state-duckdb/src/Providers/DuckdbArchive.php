<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;

final readonly class DuckdbArchive
{
    public const string KIND = 'duckdb';

    private const string PART_PREFIX = 'database/duckdb/';

    private const string WAL_SUFFIX = '.wal';

    public string $kind;

    /** @var Closure(string):mixed */
    private Closure $databasePaths;

    /** @param Closure(string):mixed|array<string,mixed> $config */
    public function __construct(Closure|array $config)
    {
        $this->kind = self::KIND;
        if ($config instanceof Closure) {
            $this->databasePaths = $config;
        } elseif (is_callable($config['databasePaths'] ?? null)) {
            $this->databasePaths = Closure::fromCallable($config['databasePaths']);
        } else {
            throw new RuntimeException('DuckdbArchive requires a databasePaths resolver.');
        }
    }

    /**
     * @param  array{projectId:string,workDir:string}  $input
     * @return array{parts:list<array<string,mixed>>,records:list<array<string,string>>}
     */
    public function capture(array $input): array
    {
        $projectId = $input['projectId'];
        $paths = $this->resolvePaths($projectId);

        foreach ($paths as $sourcePath) {
            if (! file_exists($sourcePath)) {
                throw new RuntimeException(
                    "databasePaths named {$sourcePath} for project {$projectId}, but there is no file there. Refusing to treat a missing configured database as an absent one.",
                );
            }
        }

        $parts = [];
        $records = [];
        foreach ($paths as $sourcePath) {
            $content = file_get_contents($sourcePath);
            if ($content === false) {
                throw new RuntimeException("Could not read DuckDB database file {$sourcePath}.");
            }
            $partPath = self::partPathFor($sourcePath);
            $parts[] = ['path' => $partPath, 'content' => $content, 'kind' => 'database', 'meta' => ['engine' => self::KIND, 'source' => $sourcePath]];
            $records[] = ['kind' => self::KIND, 'id' => $sourcePath, 'part' => $partPath];

            $walFile = $sourcePath.self::WAL_SUFFIX;
            if (is_file($walFile)) {
                $wal = file_get_contents($walFile);
                if ($wal !== false) {
                    $walPart = self::partPathFor($walFile);
                    $parts[] = ['path' => $walPart, 'content' => $wal, 'kind' => 'database', 'meta' => ['engine' => self::KIND, 'source' => $walFile]];
                    $records[] = ['kind' => self::KIND, 'id' => $walFile, 'part' => $walPart];
                }
            }
        }

        return ['parts' => $parts, 'records' => $records];
    }

    /** @param array{projectId:string,records:list<array{id:string,part?:string}>,partPath:callable(string):string} $input */
    public function restore(array $input): void
    {
        $projectId = $input['projectId'];
        $paths = $this->resolvePaths($projectId);
        $mainSet = array_fill_keys($paths, true);
        $walSet = array_fill_keys(array_map(static fn (string $p): string => $p.self::WAL_SUFFIX, $paths), true);

        foreach ($input['records'] as $record) {
            $id = $record['id'];
            if (empty($record['part'])) {
                throw new RuntimeException("the archive records database {$id} with no copy to restore from");
            }
            if (! isset($mainSet[$id]) && ! isset($walSet[$id])) {
                throw new RuntimeException(
                    "the archive holds the database {$id}, but databasePaths(".self::quote($projectId).') does not name it. Refusing to report the project restored while one of its databases has nowhere to go.',
                );
            }
            $src = $input['partPath']($record['part']);
            $content = file_get_contents($src);
            if ($content === false) {
                throw new RuntimeException("Missing archive part for {$id}.");
            }
            $dir = dirname($id);
            if (! is_dir($dir)) {
                mkdir($dir, 0755, true);
            }
            file_put_contents($id, $content);
        }
    }

    /** @return list<string> */
    private function resolvePaths(string $projectId): array
    {
        $paths = ($this->databasePaths)($projectId);
        $valid = is_array($paths) && array_is_list($paths);
        if ($valid) {
            foreach ($paths as $p) {
                if (! is_string($p) || $p === '') {
                    $valid = false;
                    break;
                }
            }
        }
        if (! $valid) {
            $tag = match (gettype($paths)) {
                'array' => 'Array', 'NULL' => 'Null', 'string' => 'String', 'boolean' => 'Boolean', 'integer', 'double' => 'Number', default => 'Object',
            };
            throw new RuntimeException(
                'databasePaths('.self::quote($projectId).") must return an array of file paths; it returned [object {$tag}]. Refusing to read that as \"this project owns no database\" \u{2014} the caller destroys the project on a successful capture.",
            );
        }

        /** @var list<string> $paths */
        return $paths;
    }

    private static function partPathFor(string $sourcePath): string
    {
        return self::PART_PREFIX.strtr(rawurlencode($sourcePath), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
    }

    private static function quote(string $id): string
    {
        return json_encode($id, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
}
