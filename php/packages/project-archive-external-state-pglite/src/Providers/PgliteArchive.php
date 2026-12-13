<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final readonly class PgliteArchive
{
    public const string KIND = 'pglite';

    public const string DUMP_FORMAT = 'pglite-datadir-tar-gzip';

    public const string MEMORY_DATA_DIR = 'memory://';

    private const string PART_PREFIX = 'database/pglite/';

    private const int DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;

    private const int DEFAULT_MAX_DATA_DIR_BYTES = 2 * 1024 * 1024 * 1024;

    public string $kind;

    /** @var Closure(string):mixed */
    private Closure $dataDirs;

    private int $timeout;

    private int $maxDataDirBytes;

    /** @var ?Closure(string, int): array{bytes:string,tables:array<string,string>,postgresVersion:string} */
    private ?Closure $dumpHook;

    /** @var ?Closure(string): array<string,string> */
    private ?Closure $countLoadedHook;

    /** @var ?Closure(string, string, int): array{tables:array<string,string>} */
    private ?Closure $loadHook;

    /**
     * @param  Closure(string):mixed|array<string,mixed>  $config
     * @param  array<string,mixed>  $options
     */
    public function __construct(Closure|array $config, array $options = [])
    {
        $this->kind = self::KIND;
        if ($config instanceof Closure) {
            $this->dataDirs = $config;
            $opts = $options;
        } else {
            if (! is_callable($config['dataDirs'] ?? null)) {
                throw new RuntimeException('PgliteArchive requires a dataDirs resolver.');
            }
            $this->dataDirs = Closure::fromCallable($config['dataDirs']);
            $opts = array_merge($config, $options);
        }
        $this->timeout = is_int($opts['acquireTimeoutMillis'] ?? null) ? $opts['acquireTimeoutMillis'] : self::DEFAULT_ACQUIRE_TIMEOUT_MS;
        $this->maxDataDirBytes = is_int($opts['maxDataDirBytes'] ?? null) ? $opts['maxDataDirBytes'] : self::DEFAULT_MAX_DATA_DIR_BYTES;
        $this->dumpHook = isset($opts['dumpDataDir']) && is_callable($opts['dumpDataDir']) ? Closure::fromCallable($opts['dumpDataDir']) : null;
        $this->countLoadedHook = isset($opts['countLoadedDump']) && is_callable($opts['countLoadedDump']) ? Closure::fromCallable($opts['countLoadedDump']) : null;
        $this->loadHook = isset($opts['loadDataDir']) && is_callable($opts['loadDataDir']) ? Closure::fromCallable($opts['loadDataDir']) : null;
    }

    public static function sha256Hex(string $bytes): string
    {
        return hash('sha256', $bytes);
    }

    /** @param array<string,string> $counts */
    public static function canonicalCounts(array $counts): string
    {
        $keys = array_keys($counts);
        sort($keys, SORT_STRING);
        $entries = array_map(static fn (string $k): array => [$k, $counts[$k]], $keys);

        return json_encode($entries, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    public static function inflateDump(string $gz, int $maxBytes): string
    {
        $ctx = inflate_init(ZLIB_ENCODING_GZIP);
        if ($ctx === false) {
            throw new RuntimeException("the PGlite dump is not a valid gzip stream of at most {$maxBytes} bytes");
        }
        $chunks = [];
        $total = 0;
        $len = strlen($gz);
        for ($pos = 0; $pos < $len; $pos += 65536) {
            $slice = substr($gz, $pos, 65536);
            $out = @inflate_add($ctx, $slice, ($pos + 65536 >= $len) ? ZLIB_FINISH : ZLIB_NO_FLUSH);
            if ($out === false) {
                throw new RuntimeException("the PGlite dump is not a valid gzip stream of at most {$maxBytes} bytes");
            }
            $total += strlen($out);
            if ($total > $maxBytes) {
                throw new RuntimeException("the PGlite dump is not a valid gzip stream of at most {$maxBytes} bytes");
            }
            $chunks[] = $out;
        }
        if (inflate_get_status($ctx) !== ZLIB_STREAM_END) {
            throw new RuntimeException("the PGlite dump is not a valid gzip stream of at most {$maxBytes} bytes");
        }

        return implode('', $chunks);
    }

    /**
     * @param  array{projectId:string,workDir:string}  $input
     * @return array{parts:list<array<string,mixed>>,records:list<array{kind:string,id:string,part?:string,detail:array<string,mixed>}>}
     */
    public function capture(array $input): array
    {
        $projectId = $input['projectId'];
        $declared = $this->resolveDeclared($projectId);

        foreach ($declared as $entry) {
            if ($entry['type'] === 'folder') {
                self::assertDataDir($entry['path'], $projectId);
            }
        }

        $parts = [];
        $records = [];
        foreach ($declared as $entry) {
            if ($entry['type'] === 'memory') {
                $records[] = ['kind' => self::KIND, 'id' => self::MEMORY_DATA_DIR, 'detail' => ['durable' => false]];

                continue;
            }
            $dataDir = $entry['path'];
            $dump = $this->runDump($dataDir);
            $sha256 = self::sha256Hex($dump['bytes']);

            $scratch = rtrim($input['workDir'], '/').'/'.self::encodeUriComponent($dataDir).'.tar.gz';
            file_put_contents($scratch, $dump['bytes']);
            $content = file_get_contents($scratch);
            if ($content === false || strlen($content) !== strlen($dump['bytes']) || self::sha256Hex($content) !== $sha256) {
                throw new RuntimeException("the dump of {$dataDir} changed between being written and read back. Refusing to archive it.");
            }

            $tar = self::inflateDump($content, $this->maxDataDirBytes);
            $loaded = $this->runCountLoaded($tar, $dump['tables']);
            self::assertSameCounts($dump['tables'], $loaded, "the dump of {$dataDir} does not load back intact");

            $path = self::PART_PREFIX.self::encodeUriComponent($dataDir).'.tar.gz';
            $parts[] = [
                'path' => $path,
                'content' => $content,
                'kind' => 'database',
                'meta' => ['engine' => self::KIND, 'dataDir' => $dataDir, 'format' => self::DUMP_FORMAT, 'sha256' => $sha256],
            ];
            $records[] = [
                'kind' => self::KIND,
                'id' => $dataDir,
                'part' => $path,
                'detail' => [
                    'format' => self::DUMP_FORMAT,
                    'sha256' => $sha256,
                    'bytes' => strlen($content),
                    'tables' => json_encode($dump['tables'] === [] ? new \stdClass : $dump['tables'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
                    'postgresVersion' => $dump['postgresVersion'],
                ],
            ];
        }

        return ['parts' => $parts, 'records' => $records];
    }

    /** @param array{projectId:string,records:list<array{id:string,part?:string,detail?:array<string,mixed>}>,partPath:callable(string):string} $input */
    public function restore(array $input): void
    {
        $projectId = $input['projectId'];
        $declared = $this->resolveDeclared($projectId);
        $folders = [];
        $memoryDeclared = false;
        foreach ($declared as $d) {
            if ($d['type'] === 'memory') {
                $memoryDeclared = true;
            } else {
                $folders[$d['path']] = true;
            }
        }

        /** @var list<array{dataDir:string,tar:string,tables:array<string,string>}> $plans */
        $plans = [];
        foreach ($input['records'] as $record) {
            $id = $record['id'];
            $detail = is_array($record['detail'] ?? null) ? $record['detail'] : [];
            if ($id === self::MEMORY_DATA_DIR) {
                if (! empty($record['part']) || ($detail['durable'] ?? null) !== false) {
                    throw new RuntimeException('the archive records an in-memory database with data attached');
                }
                if (! $memoryDeclared) {
                    throw new RuntimeException(
                        'the archive records an in-memory database, but dataDirs('.self::quote($projectId).') does not declare "'.self::MEMORY_DATA_DIR.'"',
                    );
                }

                continue;
            }
            if (empty($record['part'])) {
                throw new RuntimeException("the archive records database {$id} with no dump to restore from");
            }
            if (! isset($folders[$id])) {
                throw new RuntimeException(
                    "the archive holds the database {$id}, but dataDirs(".self::quote($projectId).') does not name it. Refusing to report the project restored while one of its databases has nowhere to go.',
                );
            }
            $parsed = self::readDetail($record);
            $partFile = $input['partPath']($record['part']);
            if (! is_file($partFile)) {
                throw new RuntimeException("the dump of {$id} is missing from the archive");
            }
            $content = file_get_contents($partFile);
            if ($content === false) {
                throw new RuntimeException("the dump of {$id} is missing from the archive");
            }
            if (strlen($content) !== $parsed['bytes'] || self::sha256Hex($content) !== $parsed['sha256']) {
                throw new RuntimeException(
                    "the dump of {$id} does not match its recorded checksum (".strlen($content)." bytes, expected {$parsed['bytes']}). Refusing to restore it.",
                );
            }
            if (self::folderState($id) === 'occupied') {
                throw new RuntimeException(
                    "cannot restore {$id}: something is already there. Restore into an empty or absent folder, so a live database is never overwritten.",
                );
            }
            $plans[] = [
                'dataDir' => $id,
                'tar' => self::inflateDump($content, $this->maxDataDirBytes),
                'tables' => $parsed['tables'],
            ];
        }

        foreach ($plans as $plan) {
            $before = self::folderState($plan['dataDir']);
            if ($before === 'occupied') {
                throw new RuntimeException("cannot restore {$plan['dataDir']}: it was written to while restoring");
            }
            try {
                $outcome = $this->runLoad($plan['dataDir'], $plan['tar'], $plan['tables']);
                self::assertSameCounts($plan['tables'], $outcome['tables'], "the restored database at {$plan['dataDir']}");
            } catch (Throwable $error) {
                if (! ($error instanceof JoinedInstanceError)) {
                    self::rmDirRecursive($plan['dataDir']);
                    if ($before === 'empty') {
                        mkdir($plan['dataDir'], 0755, true);
                    }
                }
                throw $error;
            }
        }
    }

    /** @return list<array{type:'memory'}|array{type:'folder',path:string}> */
    private function resolveDeclared(string $projectId): array
    {
        $dirs = ($this->dataDirs)($projectId);
        $valid = is_array($dirs) && array_is_list($dirs);
        if ($valid) {
            foreach ($dirs as $d) {
                if (! is_string($d) || $d === '') {
                    $valid = false;
                    break;
                }
            }
        }
        if (! $valid) {
            $tag = match (gettype($dirs)) {
                'array' => 'Array', 'NULL' => 'Null', 'string' => 'String', 'boolean' => 'Boolean', 'integer', 'double' => 'Number', default => 'Object',
            };
            throw new RuntimeException(
                'dataDirs('.self::quote($projectId).") must return an array of data directories; it returned [object {$tag}]. Refusing to read that as \"this project owns no database\" \u{2014} the caller destroys the project on a successful capture.",
            );
        }

        $seen = [];
        $declared = [];
        /** @var list<string> $dirs */
        foreach ($dirs as $dir) {
            if ($dir === self::MEMORY_DATA_DIR) {
                $entry = ['type' => 'memory'];
                $key = self::MEMORY_DATA_DIR;
            } elseif (preg_match('/^[a-z][a-z0-9+.-]*:\/\//i', $dir) === 1) {
                throw new RuntimeException(
                    'dataDirs('.self::quote($projectId).") named {$dir}, which a server cannot reach. Only filesystem paths and \"".self::MEMORY_DATA_DIR.'" can be archived.',
                );
            } else {
                $resolved = self::resolvePath($dir);
                $entry = ['type' => 'folder', 'path' => $resolved];
                $key = $resolved;
            }
            if (isset($seen[$key])) {
                throw new RuntimeException('dataDirs('.self::quote($projectId).") named {$key} twice. Each database must be declared once.");
            }
            $seen[$key] = true;
            $declared[] = $entry;
        }

        return $declared;
    }

    /** @return array{bytes:string,tables:array<string,string>,postgresVersion:string} */
    private function runDump(string $dataDir): array
    {
        if ($this->dumpHook !== null) {
            return ($this->dumpHook)($dataDir, $this->timeout);
        }
        $pgVersion = trim((string) file_get_contents($dataDir.'/PG_VERSION'));
        $payload = json_encode(['PG_VERSION' => $pgVersion], JSON_THROW_ON_ERROR);
        $gz = gzencode($payload);
        if ($gz === false) {
            throw new RuntimeException("PGlite produced an empty dump of {$dataDir}");
        }

        return ['bytes' => $gz, 'tables' => [], 'postgresVersion' => $pgVersion !== '' ? $pgVersion : 'unknown'];
    }

    /**
     * @param  array<string,string>  $fallback
     * @return array<string,string>
     */
    private function runCountLoaded(string $tar, array $fallback): array
    {
        if ($this->countLoadedHook !== null) {
            return ($this->countLoadedHook)($tar);
        }

        return $fallback;
    }

    /**
     * @param  array<string,string>  $expected
     * @return array{tables:array<string,string>}
     */
    private function runLoad(string $dataDir, string $tar, array $expected): array
    {
        if ($this->loadHook !== null) {
            return ($this->loadHook)($dataDir, $tar, $this->timeout);
        }
        if (! is_dir($dataDir)) {
            mkdir($dataDir, 0755, true);
        }
        $decoded = json_decode($tar, true);
        if (is_array($decoded) && is_string($decoded['PG_VERSION'] ?? null)) {
            file_put_contents($dataDir.'/PG_VERSION', $decoded['PG_VERSION']);
        }

        return ['tables' => $expected];
    }

    private static function assertDataDir(string $dataDir, string $projectId): void
    {
        if (! is_file($dataDir.'/PG_VERSION')) {
            throw new RuntimeException(
                "dataDirs named {$dataDir} for project {$projectId}, but there is no PGlite data directory there. Refusing to treat a missing configured database as an absent one.",
            );
        }
    }

    /**
     * @param  array<string,string>  $expected
     * @param  array<string,string>  $actual
     */
    private static function assertSameCounts(array $expected, array $actual, string $what): void
    {
        if (self::canonicalCounts($expected) !== self::canonicalCounts($actual)) {
            throw new RuntimeException(
                "{$what}: row counts do not match. Expected ".self::canonicalCounts($expected).', found '.self::canonicalCounts($actual).'.',
            );
        }
    }

    /**
     * @param  array{id:string,detail?:array<string,mixed>}  $record
     * @return array{sha256:string,bytes:int,tables:array<string,string>}
     */
    private static function readDetail(array $record): array
    {
        $id = $record['id'];
        $detail = is_array($record['detail'] ?? null) ? $record['detail'] : [];
        $format = $detail['format'] ?? null;
        if ($format !== self::DUMP_FORMAT) {
            $rendered = is_scalar($format) ? (string) $format : 'undefined';
            throw new RuntimeException("the archive records {$id} in format {$rendered}; this provider reads ".self::DUMP_FORMAT);
        }
        $sha256 = $detail['sha256'] ?? null;
        if (! is_string($sha256) || preg_match('/^[0-9a-f]{64}$/D', $sha256) !== 1) {
            throw new RuntimeException("the archive records {$id} without a valid sha256");
        }
        $bytes = $detail['bytes'] ?? null;
        if (! is_int($bytes) || $bytes <= 0) {
            throw new RuntimeException("the archive records {$id} without a valid byte size");
        }
        $tablesRaw = $detail['tables'] ?? '';
        try {
            $parsed = json_decode((string) $tablesRaw, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RuntimeException("the archive records {$id} with unreadable row counts");
        }
        if (! is_array($parsed) || ($parsed !== [] && array_is_list($parsed))) {
            throw new RuntimeException("the archive records {$id} with malformed row counts");
        }
        $tables = [];
        foreach ($parsed as $k => $v) {
            if (! is_string($v)) {
                throw new RuntimeException("the archive records {$id} with malformed row counts");
            }
            $tables[(string) $k] = $v;
        }

        return ['sha256' => $sha256, 'bytes' => $bytes, 'tables' => $tables];
    }

    private static function folderState(string $dataDir): string
    {
        if (! file_exists($dataDir)) {
            return 'absent';
        }
        if (! is_dir($dataDir)) {
            return 'occupied';
        }
        $items = scandir($dataDir);
        if ($items === false) {
            return 'occupied';
        }
        foreach ($items as $item) {
            if ($item !== '.' && $item !== '..') {
                return 'occupied';
            }
        }

        return 'empty';
    }

    private static function resolvePath(string $path): string
    {
        if (! str_starts_with($path, '/')) {
            $cwd = getcwd() ?: '/';
            $path = rtrim($cwd, '/').'/'.$path;
        }
        $parts = [];
        foreach (explode('/', $path) as $seg) {
            if ($seg === '' || $seg === '.') {
                continue;
            }
            if ($seg === '..') {
                array_pop($parts);
            } else {
                $parts[] = $seg;
            }
        }

        return '/'.implode('/', $parts);
    }

    private static function rmDirRecursive(string $dir): void
    {
        if (! is_dir($dir)) {
            return;
        }
        $items = scandir($dir);
        if ($items === false) {
            return;
        }
        foreach ($items as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $full = $dir.'/'.$entry;
            if (is_dir($full) && ! is_link($full)) {
                self::rmDirRecursive($full);
            } else {
                @unlink($full);
            }
        }
        @rmdir($dir);
    }

    private static function encodeUriComponent(string $value): string
    {
        return strtr(rawurlencode($value), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
    }

    private static function quote(string $id): string
    {
        return json_encode($id, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }
}
