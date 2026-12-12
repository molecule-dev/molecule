<?php

declare(strict_types=1);

namespace Molecule\Core;

use Closure;
use RuntimeException;
use Symfony\Component\Process\Process;

abstract readonly class SqlArchive
{
    /** @param Closure(string):mixed $resolve */
    public function __construct(public string $kind, private Closure $resolve) {}

    /** @return array{database:string,args?:list<string>,env:array<string,string>} */
    abstract protected function connection(string $source): array;

    /** @return list<string> */
    private function sources(string $id): array
    {
        $paths = ($this->resolve)($id);
        $sqlite = $this->kind === 'sqlite';
        $method = $sqlite ? 'databasePaths' : 'databaseUrls';
        $type = $sqlite ? 'file paths' : 'connection URLs';
        if (! is_array($paths) || ! array_is_list($paths) || array_filter($paths, static fn ($path) => ! is_string($path) || $path === '')) {
            $tag = match (gettype($paths)) {
                'array' => 'Array','NULL' => 'Null','string' => 'String','boolean' => 'Boolean','integer','double' => 'Number',default => 'Object'
            };
            throw new RuntimeException($method.'('.self::quote($id).") must return an array of $type; it returned [object $tag]. Refusing to read that as \"this project owns no database\" — the caller destroys the project on a successful capture.");
        }

        return $paths;
    }

    protected static function quote(string $id): string
    {
        return json_encode($id, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    private static function encode(string $path): string
    {
        return strtr(rawurlencode($path), ['%21' => '!', '%27' => "'", '%28' => '(', '%29' => ')', '%2A' => '*']);
    }

    /** @return array{database:string,host?:string,port?:string,user?:string,pass?:string} */
    protected static function parse(string $url, string $engine): array
    {
        $parts = parse_url($url);
        if (! $parts || empty($parts['scheme'])) {
            throw new RuntimeException("a $engine connection URL could not be parsed");
        }
        $database = rawurldecode(preg_replace('~^/~', '', $parts['path'] ?? '') ?? '');
        if ($database === '') {
            throw new RuntimeException("a $engine connection URL names no database");
        }
        $out = compact('database');
        foreach (['host', 'port', 'user', 'pass'] as $key) {
            if (isset($parts[$key]) && $parts[$key] !== '') {
                $out[$key] = rawurldecode((string) $parts[$key]);
            }
        }

        return $out;
    }

    /** @param array{database:string,args?:list<string>,env:array<string,string>} $connection
     * @return list<string> */
    abstract protected function command(array $connection, bool $restore): array;

    /** @param array{projectId:string,workDir:string} $input
     * @return array{parts:list<array<string,mixed>>,records:list<array<string,string>>} */
    public function capture(array $input): array
    {
        $id = $input['projectId'];
        $sources = $this->sources($id);
        $parts = $records = [];
        $sqlite = $this->kind === 'sqlite';
        if ($sqlite) {
            foreach ($sources as $source) {
                if (! is_file($source)) {
                    throw new RuntimeException("databasePaths named $source for project $id, but there is no file there. Refusing to treat a missing configured database as an absent one.");
                }
            }
        }
        foreach ($sources as $source) {
            $conn = $this->connection($source);
            $db = $conn['database'];
            $ext = $this->kind === 'postgresql' ? '.dump' : '.sql';
            $dest = $input['workDir'].'/'.self::encode($sqlite ? basename($db) : $db).$ext;
            $cmd = $this->command($conn, false);
            $process = new Process($cmd, null, $conn['env'], null, 1800);
            if ($process->run() !== 0) {
                throw new RuntimeException($cmd[0].' exited '.$process->getExitCode().': '.(trim(substr($process->getErrorOutput(), 0, 8192)) ?: 'no output'));
            }
            $content = $process->getOutput();
            if ($content === '') {
                throw new RuntimeException($cmd[0].' produced 0 bytes — refusing to archive an empty dump.');
            }
            if (is_link($dest) || file_put_contents($dest, $content, LOCK_EX) !== strlen($content) || file_get_contents($dest) !== $content) {
                throw new RuntimeException('Refusing to archive a file that changed under us.');
            }
            $path = 'database/'.$this->kind.'/'.self::encode($db).$ext;
            $parts[] = ['path' => $path, 'content' => $content, 'kind' => 'database', 'meta' => ['engine' => $this->kind, ($sqlite ? 'source' : 'database') => $db]];
            $records[] = ['kind' => $this->kind, 'id' => $db, 'part' => $path];
        }

        return compact('parts', 'records');
    }

    /** @param array{projectId:string,records:list<array{id:string,part?:string}>,partPath:callable(string):string} $input */
    public function restore(array $input): void
    {
        $map = [];
        foreach ($this->sources($input['projectId']) as $source) {
            $connection = $this->connection($source);
            $map[$connection['database']] = $connection;
        }
        foreach ($input['records'] as $record) {
            $db = $record['id'];
            if (empty($record['part'])) {
                throw new RuntimeException("the archive records database $db with no dump to restore from");
            }
            if (! isset($map[$db])) {
                $sqlite = $this->kind === 'sqlite';
                $article = $sqlite ? 'the ' : '';
                $resolver = $sqlite ? 'databasePaths' : 'databaseUrls';
                throw new RuntimeException("the archive holds {$article}database $db, but $resolver(".self::quote($input['projectId']).') does not name it. Refusing to report the project restored while one of its databases has nowhere to go.');
            }
            $src = $input['partPath']($record['part']);
            $conn = $map[$db];
            $handle = fopen($src, 'rb');
            if (! $handle) {
                throw new RuntimeException('Missing archive part.');
            }
            try {
                $cmd = $this->command($conn, true);
                $process = new Process($cmd, null, $conn['env'], $handle, 1800);
                if ($process->run() !== 0) {
                    throw new RuntimeException($cmd[0].' exited '.$process->getExitCode().': '.(trim(substr($process->getErrorOutput(), 0, 8192)) ?: 'no output'));
                }
            } finally {
                fclose($handle);
            }
        }
    }
}
