<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;

final class FlyioSandbox
{
    private const int WRITE_CHUNK_BASE64 = 12_000;

    private const int FILE_OP_TIMEOUT_MS = 30_000;

    private const int IMPORT_EXTRACT_TIMEOUT_MS = 55_000;

    public readonly string $id;

    public string $status;

    public string $previewUrl;

    /** @var Closure(list<string>, int): array{stdout?: string, stderr?: string, exit_code?: int, exit_signal?: int} */
    private Closure $rawExec;

    public function __construct(
        private readonly FlyioCodeSandbox $provider,
        private readonly string $app,
        private readonly string $machineId,
        string $initialStatus = 'running',
    ) {
        $this->id = FlyioCodeSandbox::toSandboxId($app, $machineId);
        $this->status = $initialStatus;
        $this->previewUrl = $provider->renderPreviewUrl($app, $machineId);
        $this->rawExec = $provider->rawExec($app, $machineId);
    }

    public function start(): void
    {
        $this->provider->startMachine($this->app, $this->machineId);
        $this->status = 'running';
    }

    public function stop(): void
    {
        $this->provider->client()->request("/apps/{$this->app}/machines/{$this->machineId}/stop", ['method' => 'POST']);
        $this->status = 'stopped';
    }

    public function sleep(): void
    {
        $this->provider->client()->request("/apps/{$this->app}/machines/{$this->machineId}/suspend", ['method' => 'POST']);
        $this->status = 'sleeping';
    }

    public function wake(): void
    {
        $this->provider->startMachine($this->app, $this->machineId);
        $this->status = 'running';
    }

    public function setIdleAction(string $action): void
    {
        $this->status = $this->provider->applyIdleAction($this->app, $this->machineId, $action);
    }

    /**
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}  $opts
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public function exec(string $command, array $opts = []): array
    {
        return FlyioCodeSandbox::execCommand(
            $this->rawExec,
            $command,
            $opts,
            FlyioCodeSandbox::WORKSPACE_PATH,
            $this->provider->client()->sleep,
        );
    }

    public function readFile(string $path): string
    {
        $result = $this->exec('cat '.FlyioCodeSandbox::shellQuote($path), ['timeout' => self::FILE_OP_TIMEOUT_MS]);
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to read %s: %s', $path, $result['stderr']));
        }

        return $result['stdout'];
    }

    public function writeFile(string $path, string $content): void
    {
        $b64 = base64_encode($content);
        $quoted = FlyioCodeSandbox::shellQuote($path);
        $first = $this->exec(
            sprintf(
                'mkdir -p "$(dirname %s)" && printf %%s %s | base64 -d > %s',
                $quoted,
                FlyioCodeSandbox::shellQuote(substr($b64, 0, self::WRITE_CHUNK_BASE64)),
                $quoted,
            ),
            ['timeout' => self::FILE_OP_TIMEOUT_MS],
        );
        if ($first['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to write %s: %s', $path, $first['stderr']));
        }
        $len = strlen($b64);
        for ($i = self::WRITE_CHUNK_BASE64; $i < $len; $i += self::WRITE_CHUNK_BASE64) {
            $res = $this->exec(
                sprintf(
                    'printf %%s %s | base64 -d >> %s',
                    FlyioCodeSandbox::shellQuote(substr($b64, $i, self::WRITE_CHUNK_BASE64)),
                    $quoted,
                ),
                ['timeout' => self::FILE_OP_TIMEOUT_MS],
            );
            if ($res['exitCode'] !== 0) {
                throw new RuntimeException(sprintf('Failed to write %s: %s', $path, $res['stderr']));
            }
        }
    }

    /**
     * @return list<array{name: string, type: 'directory'|'file', size?: int, symlinkTarget?: string}>
     */
    public function readDir(string $path): array
    {
        $dirPath = str_ends_with($path, '/') ? $path : "{$path}/";
        $result = $this->exec('ls -la --time-style=+%s '.FlyioCodeSandbox::shellQuote($dirPath), ['timeout' => self::FILE_OP_TIMEOUT_MS]);
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to list %s: %s', $path, $result['stderr']));
        }

        $entries = [];
        foreach (explode("\n", trim($result['stdout'])) as $line) {
            if ($line === '' || preg_match('/^total\s/', $line) === 1) {
                continue;
            }
            $parts = preg_split('/\s+/', $line);
            if ($parts === false || count($parts) < 7) {
                continue;
            }
            $rawName = implode(' ', array_slice($parts, 6));
            $isDir = str_starts_with($line, 'd');
            $isSymlink = str_starts_with($line, 'l');
            $arrowIdx = strpos($rawName, ' -> ');
            $name = ($isSymlink && $arrowIdx !== false) ? substr($rawName, 0, $arrowIdx) : $rawName;
            if ($name === '.' || $name === '..' || $name === '') {
                continue;
            }
            $symlinkTarget = ($isSymlink && $arrowIdx !== false) ? substr($rawName, $arrowIdx + 4) : null;
            $entry = [
                'name' => $name,
                'type' => $isDir ? 'directory' : 'file',
            ];
            if (! $isDir) {
                $entry['size'] = (int) $parts[4];
            }
            if ($symlinkTarget !== null && $symlinkTarget !== '') {
                $entry['symlinkTarget'] = $symlinkTarget;
            }
            $entries[] = $entry;
        }

        return $entries;
    }

    public function deleteFile(string $path): void
    {
        $result = $this->exec('rm -rf '.FlyioCodeSandbox::shellQuote($path), ['timeout' => self::FILE_OP_TIMEOUT_MS]);
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to delete %s: %s', $path, $result['stderr']));
        }
    }

    public function importFiles(string $path, string $archiveBytes): void
    {
        $gz = gzencode($archiveBytes);
        if ($gz === false) {
            throw new RuntimeException('Failed to gzip archive for Fly importFiles');
        }
        $b64 = base64_encode($gz);
        $tmp = FlyioCodeSandbox::WORKSPACE_PATH.'/.mol-import-'.$this->machineId.'-'.bin2hex(random_bytes(5)).'.tgz';
        $quotedTmp = FlyioCodeSandbox::shellQuote($tmp);
        $quotedPath = FlyioCodeSandbox::shellQuote($path);

        $first = $this->exec(
            sprintf('printf %%s %s | base64 -d > %s', FlyioCodeSandbox::shellQuote(substr($b64, 0, self::WRITE_CHUNK_BASE64)), $quotedTmp),
            ['timeout' => self::FILE_OP_TIMEOUT_MS],
        );
        if ($first['exitCode'] !== 0) {
            throw new RuntimeException("Failed to write import archive: {$first['stderr']}");
        }
        $len = strlen($b64);
        for ($i = self::WRITE_CHUNK_BASE64; $i < $len; $i += self::WRITE_CHUNK_BASE64) {
            $res = $this->exec(
                sprintf('printf %%s %s | base64 -d >> %s', FlyioCodeSandbox::shellQuote(substr($b64, $i, self::WRITE_CHUNK_BASE64)), $quotedTmp),
                ['timeout' => self::FILE_OP_TIMEOUT_MS],
            );
            if ($res['exitCode'] !== 0) {
                throw new RuntimeException("Failed to write import archive: {$res['stderr']}");
            }
        }

        $extracted = $this->exec(
            "mkdir -p {$quotedPath} && tar -xzf {$quotedTmp} -C {$quotedPath} --no-same-owner --no-same-permissions; rc=\$?; rm -f {$quotedTmp}; exit \$rc",
            ['timeout' => self::IMPORT_EXTRACT_TIMEOUT_MS],
        );
        if ($extracted['exitCode'] !== 0) {
            throw new RuntimeException("Failed to extract import archive: {$extracted['stderr']}");
        }
    }

    public function getPreviewUrl(?int $port = null): string
    {
        return $this->provider->renderPreviewUrl($this->app, $this->machineId, $port);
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
                'onFileChange is not supported by the Fly.io sandbox provider — the Machines API exposes no filesystem-event channel. The callback will never fire; poll with readDir/readFile if you need change detection.',
            );
        }

        return static function (): void {};
    }
}
