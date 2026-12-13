<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Symfony\Component\Process\Process;

final readonly class D1Archive
{
    public const string KIND = 'd1';

    private const string PART_PREFIX = 'database/d1/';

    public string $kind;

    /** @var Closure(string):mixed */
    private Closure $databaseNames;

    private string $wranglerPath;

    /** @var list<string> */
    private array $wranglerArgs;

    private bool $remote;

    /**
     * @param  Closure(string):mixed|array<string,mixed>  $config
     * @param  array<string,mixed>  $options
     */
    public function __construct(Closure|array $config, array $options = [])
    {
        $this->kind = self::KIND;
        if ($config instanceof Closure) {
            $this->databaseNames = $config;
            $opts = $options;
        } else {
            if (! is_callable($config['databaseNames'] ?? null)) {
                throw new RuntimeException('D1Archive requires a databaseNames resolver.');
            }
            $this->databaseNames = Closure::fromCallable($config['databaseNames']);
            $opts = array_merge($config, $options);
        }
        $this->wranglerPath = is_string($opts['wranglerPath'] ?? null) && $opts['wranglerPath'] !== ''
            ? $opts['wranglerPath']
            : 'wrangler';
        $this->wranglerArgs = is_array($opts['wranglerArgs'] ?? null)
            ? array_values(array_map(static fn (mixed $a): string => (string) $a, $opts['wranglerArgs']))
            : [];
        $this->remote = ($opts['remote'] ?? true) !== false;
    }

    /**
     * @param  array{projectId:string,workDir:string}  $input
     * @return array{parts:list<array<string,mixed>>,records:list<array{kind:string,id:string,part:string}>}
     */
    public function capture(array $input): array
    {
        $projectId = $input['projectId'];
        $names = $this->resolveNames($projectId);
        $parts = [];
        $records = [];
        if ($names === []) {
            return ['parts' => $parts, 'records' => $records];
        }

        $scratch = rtrim($input['workDir'], '/').'/d1-'.bin2hex(random_bytes(6));
        mkdir($scratch, 0700, true);
        try {
            foreach ($names as $name) {
                $dumpPath = $scratch.'/'.self::encodeUriComponent($name).'.sql';
                $args = ['d1', 'export', $name, ...$this->baseArgs(), '--output', $dumpPath];
                $this->runWrangler($args);
                if (is_link($dumpPath) || ! is_file($dumpPath)) {
                    throw new RuntimeException('Wrangler did not produce the D1 SQL export.');
                }
                $bytes = filesize($dumpPath);
                $content = file_get_contents($dumpPath);
                if ($content === false || $bytes === false || strlen($content) !== $bytes) {
                    $actual = is_string($content) ? strlen($content) : 0;
                    throw new RuntimeException("the export of D1 database {$name} is {$actual} bytes on disk but {$bytes} were streamed. Refusing to archive a file that changed under us.");
                }
                if ($content === '') {
                    throw new RuntimeException(
                        "the export of D1 database {$name} is empty. Refusing to treat a zero-byte export as an empty database \u{2014} check the name, CLOUDFLARE_ACCOUNT_ID and the API token.",
                    );
                }
                $path = self::PART_PREFIX.self::encodeUriComponent($name).'.sql';
                $parts[] = ['path' => $path, 'content' => $content, 'kind' => 'database', 'meta' => ['engine' => self::KIND, 'source' => $name]];
                $records[] = ['kind' => self::KIND, 'id' => $name, 'part' => $path];
            }
        } finally {
            foreach (glob($scratch.'/*') ?: [] as $f) {
                @unlink($f);
            }
            @rmdir($scratch);
        }

        return ['parts' => $parts, 'records' => $records];
    }

    /** @param array{projectId:string,records:list<array{kind?:string,id:string,part?:string}>,partPath:callable(string):string} $input */
    public function restore(array $input): void
    {
        $projectId = $input['projectId'];
        $names = array_fill_keys($this->resolveNames($projectId), true);
        $destinations = [];

        foreach ($input['records'] as $record) {
            $id = $record['id'];
            if (empty($record['part'])) {
                throw new RuntimeException("the archive records D1 database {$id} with no export to restore from");
            }
            if (! isset($names[$id])) {
                throw new RuntimeException(
                    "the archive holds the D1 database {$id}, but databaseNames(".self::quote($projectId).') does not name it. Refusing to report the project restored while one of its databases has nowhere to go.',
                );
            }
            if (($record['kind'] ?? null) !== self::KIND || isset($destinations[$id])) {
                throw new RuntimeException('The archived D1 database has an unexpected or duplicate destination.');
            }
            $path = $input['partPath']($record['part']);
            if (! str_starts_with($path, '/') || is_link($path) || ! is_file($path)) {
                throw new RuntimeException('The D1 part resolver must name an absolute file path.');
            }
            $destinations[$id] = $path;
        }

        foreach ($destinations as $name => $path) {
            $this->runWrangler(['d1', 'execute', $name, ...$this->baseArgs(), '--file', $path]);
        }
    }

    /** @return list<string> */
    private function resolveNames(string $projectId): array
    {
        $names = ($this->databaseNames)($projectId);
        $valid = is_array($names) && array_is_list($names);
        if ($valid) {
            foreach ($names as $name) {
                if (! is_string($name) || $name === '' || str_starts_with($name, '-') || preg_match('/[\x00-\x1f]/', $name) === 1) {
                    $valid = false;
                    break;
                }
            }
        }
        if (! $valid) {
            $tag = match (gettype($names)) {
                'array' => 'Array', 'NULL' => 'Null', 'string' => 'String', 'boolean' => 'Boolean', 'integer', 'double' => 'Number', default => 'Object',
            };
            throw new RuntimeException(
                'databaseNames('.self::quote($projectId).") must return an array of D1 database names; it returned [object {$tag}]. Refusing to read that as \"this project owns no database\" \u{2014} the caller destroys the project on a successful capture.",
            );
        }
        /** @var list<string> $names */
        if (count(array_unique($names)) !== count($names)) {
            throw new RuntimeException('databaseNames returned a duplicate D1 database name.');
        }

        return $names;
    }

    /** @return list<string> */
    private function baseArgs(): array
    {
        return [$this->remote ? '--remote' : '--local', ...$this->wranglerArgs];
    }

    /** @param list<string> $args */
    private function runWrangler(array $args): void
    {
        $tool = basename($this->wranglerPath);
        try {
            $process = new Process([$this->wranglerPath, ...$args], null, null, null, 1800.0);
            $code = $process->run();
        } catch (\Throwable) {
            throw new RuntimeException("Could not start the {$tool} database archive tool.");
        }
        if ($code === 127) {
            throw new RuntimeException("Could not start the {$tool} database archive tool.");
        }
        if ($process->hasBeenSignaled()) {
            throw new RuntimeException("Database archive tool {$tool} terminated with ".$process->getTermSignal().'.');
        }
        if ($code !== 0) {
            throw new RuntimeException("Database archive tool {$tool} exited with status {$code}.");
        }
    }

    private static function quote(string $id): string
    {
        return json_encode($id, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    private static function encodeUriComponent(string $value): string
    {
        return strtr(rawurlencode($value), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
    }
}
