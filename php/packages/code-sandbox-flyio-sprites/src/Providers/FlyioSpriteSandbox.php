<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final class FlyioSpriteSandbox
{
    private const int IMPORT_EXTRACT_TIMEOUT_MS = 55_000;

    public readonly string $id;

    public string $status;

    public string $previewUrl;

    public function __construct(
        private readonly FlyioSpritesCodeSandbox $provider,
        private readonly object $sprite,
        string $initialStatus,
    ) {
        $this->id = property_exists($sprite, 'name') && is_string($sprite->name) ? $sprite->name : '';
        $this->status = $initialStatus;
        $this->previewUrl = property_exists($sprite, 'url') && is_string($sprite->url) ? $sprite->url : '';
    }

    public function start(): void {}

    public function stop(): void {}

    public function sleep(): void {}

    public function wake(): void {}

    /**
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}  $opts
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public function exec(string $command, array $opts = []): array
    {
        if (! method_exists($this->sprite, 'execFile')) {
            throw new RuntimeException('Sprite does not expose execFile()');
        }
        try {
            $result = $this->sprite->execFile('sh', ['-c', $command], $opts);

            return self::normalizeExecResult($result);
        } catch (Throwable $error) {
            $extracted = self::extractExecErrorResult($error);
            if ($extracted !== null) {
                return $extracted;
            }
            throw $error;
        }
    }

    public function readFile(string $path): string
    {
        $fs = $this->filesystem();
        if (! method_exists($fs, 'readFile')) {
            throw new RuntimeException('Sprite filesystem does not expose readFile()');
        }

        return (string) $fs->readFile($path, 'utf8');
    }

    public function writeFile(string $path, string $content): void
    {
        $fs = $this->filesystem();
        if (! method_exists($fs, 'writeFile')) {
            throw new RuntimeException('Sprite filesystem does not expose writeFile()');
        }
        $fs->writeFile($path, $content);
    }

    /**
     * @return list<array{name: string, type: 'directory'|'file'}>
     */
    public function readDir(string $path): array
    {
        $fs = $this->filesystem();
        if (! method_exists($fs, 'readdir')) {
            throw new RuntimeException('Sprite filesystem does not expose readdir()');
        }
        $entries = $fs->readdir($path, ['withFileTypes' => true]);
        if (! is_array($entries)) {
            return [];
        }
        $out = [];
        foreach ($entries as $entry) {
            if (is_object($entry) && property_exists($entry, 'name') && is_string($entry->name)) {
                $isDir = method_exists($entry, 'isDirectory') && (bool) $entry->isDirectory();
                $out[] = [
                    'name' => $entry->name,
                    'type' => $isDir ? 'directory' : 'file',
                ];
            } elseif (is_array($entry) && is_string($entry['name'] ?? null)) {
                $isDir = ($entry['isDirectory'] ?? false) === true || ($entry['type'] ?? null) === 'directory';
                $out[] = [
                    'name' => $entry['name'],
                    'type' => $isDir ? 'directory' : 'file',
                ];
            }
        }

        return $out;
    }

    public function deleteFile(string $path): void
    {
        $fs = $this->filesystem();
        if (! method_exists($fs, 'rm')) {
            throw new RuntimeException('Sprite filesystem does not expose rm()');
        }
        $fs->rm($path);
    }

    public function importFiles(string $path, string $archiveBytes): void
    {
        $tmp = '/tmp/mol-import-'.base_convert((string) ((int) (microtime(true) * 1000)), 10, 36).'.tar';
        $fs = $this->filesystem();
        if (! method_exists($fs, 'writeFile')) {
            throw new RuntimeException('Sprite filesystem does not expose writeFile()');
        }
        $fs->writeFile($tmp, $archiveBytes);
        $qPath = FlyioSpritesCodeSandbox::shellQuote($path);
        $qTmp = FlyioSpritesCodeSandbox::shellQuote($tmp);
        $result = $this->exec(
            "mkdir -p {$qPath} && tar -xf {$qTmp} -C {$qPath} --no-same-owner --no-same-permissions && rm -f {$qTmp}",
            ['timeout' => self::IMPORT_EXTRACT_TIMEOUT_MS],
        );
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Extracting the imported archive failed: %s', $result['stderr']));
        }
    }

    public function getPreviewUrl(?int $port = null): string
    {
        unset($port);

        return $this->previewUrl;
    }

    /**
     * @return Closure(): void
     */
    public function onFileChange(callable $cb): Closure
    {
        unset($cb);
        if (! $this->provider->warnedNoFileWatch) {
            $this->provider->warnedNoFileWatch = true;
            $this->provider->log(
                'warning',
                'onFileChange is not supported by the Fly Sprites sandbox provider — the callback will never fire; poll with readDir/readFile if you need change detection.',
            );
        }

        return static function (): void {};
    }

    /**
     * @param  array{cpu?: int|float, memoryMB?: int, diskMB?: int}  $resources
     */
    public function setResources(array $resources): void
    {
        if (array_key_exists('cpu', $resources) || array_key_exists('diskMB', $resources)) {
            throw new RuntimeException('Sprites resource policy can only change the memory ceiling; cpu/disk are fixed.');
        }
        if (isset($resources['memoryMB'])) {
            if (! method_exists($this->sprite, 'updateResourcesPolicy')) {
                throw new RuntimeException('Sprite does not expose updateResourcesPolicy()');
            }
            $this->sprite->updateResourcesPolicy(['memory' => ['limitMB' => $resources['memoryMB']]]);
        }
    }

    /**
     * @internal
     *
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public static function normalizeExecResult(mixed $res): array
    {
        if (is_array($res)) {
            return [
                'stdout' => is_string($res['stdout'] ?? null) ? $res['stdout'] : '',
                'stderr' => is_string($res['stderr'] ?? null) ? $res['stderr'] : '',
                'exitCode' => is_int($res['exitCode'] ?? null) ? $res['exitCode'] : 0,
            ];
        }
        if (is_object($res)) {
            $stdout = property_exists($res, 'stdout') && is_string($res->stdout) ? $res->stdout : '';
            $stderr = property_exists($res, 'stderr') && is_string($res->stderr) ? $res->stderr : '';
            $exitCode = property_exists($res, 'exitCode') && is_int($res->exitCode) ? $res->exitCode : 0;

            return ['stdout' => $stdout, 'stderr' => $stderr, 'exitCode' => $exitCode];
        }

        return ['stdout' => '', 'stderr' => '', 'exitCode' => 0];
    }

    /**
     * @internal
     *
     * @return array{stdout: string, stderr: string, exitCode: int}|null
     */
    public static function extractExecErrorResult(Throwable $error): ?array
    {
        if (! property_exists($error, 'result')) {
            return null;
        }
        $res = $error->result;
        if (is_array($res) || is_object($res)) {
            return self::normalizeExecResult($res);
        }

        return null;
    }

    private function filesystem(): object
    {
        if (! method_exists($this->sprite, 'filesystem')) {
            throw new RuntimeException('Sprite does not expose filesystem()');
        }
        $fs = $this->sprite->filesystem('/');
        if (! is_object($fs)) {
            throw new RuntimeException('Sprite filesystem() did not return an object');
        }

        return $fs;
    }
}
