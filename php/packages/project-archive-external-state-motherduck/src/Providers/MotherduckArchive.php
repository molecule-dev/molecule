<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;

final readonly class MotherduckArchive
{
    public const string KIND = 'motherduck';

    private const string PART_PREFIX = 'database/motherduck/';

    private const string DEFAULT_TOKEN_ENV = 'MOTHERDUCK_TOKEN';

    private const string TOKEN_HELP_URL = 'https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck';

    public string $kind;

    /** @var Closure(string):mixed */
    private Closure $databases;

    private ?string $token;

    private string $tokenEnv;

    /** @var ?Closure(string, string, string): void */
    private ?Closure $runner;

    /**
     * @param  Closure(string):mixed|array<string,mixed>  $config
     * @param  array<string,mixed>  $options
     */
    public function __construct(Closure|array $config, array $options = [])
    {
        $this->kind = self::KIND;
        if ($config instanceof Closure) {
            $this->databases = $config;
            $opts = $options;
        } else {
            if (! is_callable($config['databases'] ?? null)) {
                throw new RuntimeException('MotherduckArchive requires a databases resolver.');
            }
            $this->databases = Closure::fromCallable($config['databases']);
            $opts = array_merge($config, $options);
        }
        $this->token = is_string($opts['token'] ?? null) && $opts['token'] !== '' ? $opts['token'] : null;
        $this->tokenEnv = is_string($opts['tokenEnv'] ?? null) && $opts['tokenEnv'] !== '' ? $opts['tokenEnv'] : self::DEFAULT_TOKEN_ENV;
        $this->runner = isset($opts['runner']) && is_callable($opts['runner']) ? Closure::fromCallable($opts['runner']) : null;
    }

    /**
     * @param  array{projectId:string,workDir:string}  $input
     * @return array{parts:list<array<string,mixed>>,records:list<array{kind:string,id:string,part:string,detail:array<string,string>}>}
     */
    public function capture(array $input): array
    {
        $databases = $this->resolveDatabases($input['projectId']);
        $token = $this->resolveToken();
        $parts = [];
        $records = [];
        if ($databases === []) {
            return ['parts' => $parts, 'records' => $records];
        }

        $stage = rtrim($input['workDir'], '/').'/motherduck-'.bin2hex(random_bytes(6));
        mkdir($stage, 0700, true);
        try {
            foreach ($databases as $index => $database) {
                $exportDir = $stage.'/'.$index;
                mkdir($exportDir, 0700, true);
                try {
                    $escapedDir = str_replace("'", "''", $exportDir);
                    $this->runSql($database, $token, "EXPORT DATABASE '{$escapedDir}' (FORMAT PARQUET)");
                } catch (Throwable) {
                    throw new RuntimeException('MotherDuck could not export a configured database.');
                }
                $files = self::filesUnder($exportDir);
                sort($files, SORT_STRING);
                self::assertExportScripts($files);
                foreach ($files as $file) {
                    self::assertArchiveFile($file);
                    $content = file_get_contents($exportDir.'/'.$file);
                    if ($content === false) {
                        throw new RuntimeException("Could not read MotherDuck export file {$file}.");
                    }
                    $path = self::PART_PREFIX.self::encodeUriComponent($database).'/'.$file;
                    $parts[] = [
                        'path' => $path,
                        'content' => $content,
                        'kind' => 'database',
                        'meta' => ['engine' => self::KIND, 'database' => $database, 'file' => $file],
                    ];
                    $records[] = [
                        'kind' => self::KIND,
                        'id' => "{$database}:{$file}",
                        'part' => $path,
                        'detail' => ['database' => $database],
                    ];
                }
            }
        } finally {
            self::rmDirRecursive($stage);
        }

        return ['parts' => $parts, 'records' => $records];
    }

    /** @param array{projectId:string,records:list<array{kind?:string,id:string,part?:string,detail?:array<string,mixed>}>,partPath:callable(string):string} $input */
    public function restore(array $input): void
    {
        $projectId = $input['projectId'];
        $databases = $this->resolveDatabases($projectId);
        $token = $this->resolveToken();

        /** @var array<string,array<string,string>> $grouped */
        $grouped = [];
        foreach ($input['records'] as $record) {
            $detail = is_array($record['detail'] ?? null) ? $record['detail'] : [];
            $database = is_string($detail['database'] ?? null) ? $detail['database'] : '';
            if (
                ($record['kind'] ?? null) !== self::KIND
                || $database === ''
                || ! in_array($database, $databases, true)
                || ! str_starts_with($record['id'], "{$database}:")
            ) {
                $label = $database !== '' ? $database : '(unnamed)';
                throw new RuntimeException(
                    "the archive holds the MotherDuck database {$label}, but databases(".self::quote($projectId).') does not name it. Refusing to report the project restored while one of its databases has nowhere to go.',
                );
            }
            if (empty($record['part'])) {
                throw new RuntimeException("the archive records MotherDuck database {$database} file {$record['id']} with no copy to restore from");
            }
            $file = substr($record['id'], strlen($database) + 1);
            self::assertArchiveFile($file);
            self::assertArchiveFile($record['part']);
            $source = $input['partPath']($record['part']);
            if (! str_starts_with($source, '/') || ! is_file($source)) {
                throw new RuntimeException('The MotherDuck part resolver must name an absolute file path.');
            }
            if (isset($grouped[$database][$file])) {
                throw new RuntimeException('The MotherDuck restore contains a duplicate file.');
            }
            $grouped[$database][$file] = $source;
        }

        foreach ($grouped as $files) {
            self::assertExportScripts(array_keys($files));
        }

        foreach ($grouped as $database => $files) {
            $importDir = sys_get_temp_dir().'/mol-motherduck-'.bin2hex(random_bytes(6));
            mkdir($importDir, 0700, true);
            try {
                foreach ($files as $file => $source) {
                    $content = file_get_contents($source);
                    if ($content === false) {
                        throw new RuntimeException("Missing MotherDuck part {$source}.");
                    }
                    $dest = $importDir.'/'.$file;
                    $destDir = dirname($dest);
                    if (! is_dir($destDir)) {
                        mkdir($destDir, 0755, true);
                    }
                    file_put_contents($dest, $content);
                }
                try {
                    $quotedName = str_replace('"', '""', $database);
                    $escapedDir = str_replace("'", "''", $importDir);
                    $this->runSql('', $token, "CREATE DATABASE IF NOT EXISTS \"{$quotedName}\"; USE \"{$quotedName}\"; IMPORT DATABASE '{$escapedDir}'");
                } catch (Throwable) {
                    throw new RuntimeException('MotherDuck could not import the archived database.');
                }
            } finally {
                self::rmDirRecursive($importDir);
            }
        }
    }

    /** @return list<string> */
    private function resolveDatabases(string $projectId): array
    {
        $names = ($this->databases)($projectId);
        $valid = is_array($names) && array_is_list($names);
        if ($valid) {
            foreach ($names as $name) {
                if (! is_string($name) || $name === '') {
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
                'databases('.self::quote($projectId).") must return an array of database names; it returned [object {$tag}]. Refusing to read that as \"this project owns no database\" \u{2014} the caller destroys the project on a successful capture.",
            );
        }

        /** @var list<string> $names */
        $normalized = array_map(static fn (string $n): string => (string) preg_replace('/^md:/i', '', $n), $names);
        foreach ($normalized as $name) {
            if (
                $name === ''
                || $name !== trim($name)
                || preg_match('/[:\/\\\\?#]/', $name) === 1
                || str_contains($name, "\0")
                || $name === '.'
                || $name === '..'
            ) {
                throw new RuntimeException('Invalid MotherDuck database name.');
            }
        }
        if (count(array_unique($normalized)) !== count($normalized)) {
            throw new RuntimeException('The MotherDuck database list has duplicate names.');
        }

        return $normalized;
    }

    private function resolveToken(): string
    {
        if ($this->token !== null) {
            return $this->token;
        }
        $v = $_ENV[$this->tokenEnv] ?? getenv($this->tokenEnv);
        if (! is_string($v) || $v === '') {
            throw new RuntimeException(
                "{$this->tokenEnv} is not set \u{2014} a MotherDuck capture/export cannot run. Create a token at ".self::TOKEN_HELP_URL." (UI: Settings \u{2192} \"+ Create token\") and pass it or set the env var.",
            );
        }

        return $v;
    }

    private function runSql(string $database, string $token, string $sql): void
    {
        if ($this->runner !== null) {
            ($this->runner)($database, $token, $sql);

            return;
        }
        $connStr = $database !== '' ? "md:{$database}" : 'md:';
        $proc = new Process(['duckdb', $connStr, $sql], null, ['motherduck_token' => $token], null, 1800.0);
        if ($proc->run() !== 0) {
            throw new RuntimeException('MotherDuck SQL failed');
        }
    }

    private static function assertArchiveFile(string $path): void
    {
        if ($path === '' || str_contains($path, "\0") || str_contains($path, '\\') || preg_match('/^[a-zA-Z]:/', $path) === 1) {
            throw new RuntimeException('Archive paths must be canonical relative POSIX file paths.');
        }
        foreach (explode('/', $path) as $seg) {
            if ($seg === '' || $seg === '.' || $seg === '..' || $seg !== trim($seg)) {
                throw new RuntimeException('Archive paths must be canonical relative POSIX file paths.');
            }
        }
    }

    /** @param list<string> $files */
    private static function assertExportScripts(array $files): void
    {
        if (! in_array('schema.sql', $files, true) || ! in_array('load.sql', $files, true)) {
            throw new RuntimeException('The MotherDuck export is missing its schema or load script.');
        }
    }

    /** @return list<string> */
    private static function filesUnder(string $dir): array
    {
        $out = [];
        $items = scandir($dir);
        if ($items === false) {
            return [];
        }
        foreach ($items as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $full = $dir.'/'.$entry;
            if (is_link($full)) {
                throw new RuntimeException('The MotherDuck export contains a symbolic link.');
            }
            if (is_dir($full)) {
                foreach (self::filesUnder($full) as $nested) {
                    $out[] = "{$entry}/{$nested}";
                }
            } elseif (is_file($full)) {
                $out[] = $entry;
            }
        }

        return $out;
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
