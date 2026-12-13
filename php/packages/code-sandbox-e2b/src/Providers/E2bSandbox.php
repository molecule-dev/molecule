<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final class E2bSandbox
{
    public const int IMPORT_PIECE_BYTES = 8 * 1024 * 1024;

    public const int EXPORT_READ_TIMEOUT_MS = 300_000;

    public readonly string $id;

    public string $status = 'running';

    public string $previewUrl;

    private object $sbx;

    private object $client;

    private int $previewPort;

    private int $timeoutMs;

    public function __construct(object $sbx, object $client, int $previewPort, int $timeoutMs)
    {
        $this->sbx = $sbx;
        $this->id = property_exists($sbx, 'sandboxId') && is_string($sbx->sandboxId) ? $sbx->sandboxId : '';
        $this->client = $client;
        $this->previewPort = $previewPort;
        $this->timeoutMs = $timeoutMs;
        $this->previewUrl = $this->getPreviewUrl();
    }

    public function getPreviewUrl(?int $port = null): string
    {
        $targetPort = $port ?? $this->previewPort;
        if (method_exists($this->sbx, 'getHost')) {
            return 'https://'.(string) $this->sbx->getHost($targetPort);
        }

        return "https://{$targetPort}-{$this->id}.e2b.app";
    }

    public function start(): void
    {
        $this->wake();
    }

    public function stop(): void
    {
        $this->sleep();
    }

    public function sleep(): void
    {
        $this->hibernate();
    }

    public function wake(): void
    {
        $this->resume();
    }

    /**
     * @return array{processesPreserved: bool, mechanism: string, detail?: string}
     */
    public function hibernate(): array
    {
        if (method_exists($this->sbx, 'pause')) {
            $paused = $this->sbx->pause();
        } elseif (method_exists($this->sbx, 'betaPause')) {
            $paused = $this->sbx->betaPause();
        } else {
            throw new RuntimeException(
                'hibernate: this e2b SDK build exposes neither pause() nor betaPause(); the sandbox is still running',
            );
        }

        $this->status = 'sleeping';
        $outcome = [
            'processesPreserved' => true,
            'mechanism' => 'pause',
        ];
        if ($paused === false) {
            $outcome['detail'] = 'the sandbox was already paused';
        }

        return $outcome;
    }

    /**
     * @return array{processesPreserved: bool, mechanism: string}
     */
    public function resume(): array
    {
        if (! method_exists($this->client, 'connect')) {
            throw new RuntimeException('E2B client does not expose connect()');
        }
        $connected = $this->client->connect($this->id, ['timeoutMs' => $this->timeoutMs]);
        if (! is_object($connected)) {
            throw new RuntimeException('E2B client connect() returned non-object');
        }
        $this->sbx = $connected;
        $this->status = 'running';
        $this->previewUrl = $this->getPreviewUrl();

        return ['processesPreserved' => true, 'mechanism' => 'resume'];
    }

    /**
     * @param  array{cwd?: string, timeout?: int, env?: array<string, string>}  $opts
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public function exec(string $command, array $opts = []): array
    {
        if (! property_exists($this->sbx, 'commands') || ! is_object($this->sbx->commands) || ! method_exists($this->sbx->commands, 'run')) {
            throw new RuntimeException('E2B sandbox does not expose commands.run()');
        }

        $runOpts = ['background' => true];
        if (isset($opts['cwd'])) {
            $runOpts['cwd'] = $opts['cwd'];
        }
        if (isset($opts['timeout'])) {
            $runOpts['timeoutMs'] = $opts['timeout'];
        }
        if (isset($opts['env'])) {
            $runOpts['envs'] = $opts['env'];
        }

        try {
            $handle = $this->sbx->commands->run($command, $runOpts);
            $res = (is_object($handle) && method_exists($handle, 'wait')) ? $handle->wait() : $handle;

            return self::normalizeExecResult($res);
        } catch (Throwable $error) {
            $extracted = self::extractCommandExitResult($error);
            if ($extracted !== null) {
                return $extracted;
            }
            throw $error;
        }
    }

    public function readFile(string $path): string
    {
        $files = $this->filesObject();
        if (! method_exists($files, 'read')) {
            throw new RuntimeException('E2B sandbox files API does not expose read()');
        }

        return (string) $files->read($path);
    }

    public function writeFile(string $path, string $content): void
    {
        $files = $this->filesObject();
        if (! method_exists($files, 'write')) {
            throw new RuntimeException('E2B sandbox files API does not expose write()');
        }
        $files->write($path, $content);
    }

    public function readFileBytes(string $path): string
    {
        $files = $this->filesObject();
        if (! method_exists($files, 'read')) {
            throw new RuntimeException('E2B sandbox files API does not expose read()');
        }

        return (string) $files->read($path, ['format' => 'bytes']);
    }

    public function writeFileBytes(string $path, string $data): void
    {
        $files = $this->filesObject();
        if (! method_exists($files, 'write')) {
            throw new RuntimeException('E2B sandbox files API does not expose write()');
        }
        $files->write($path, $data);
    }

    /**
     * @return list<array{name: string, type: 'directory'|'file', size?: int, symlinkTarget?: string}>
     */
    public function readDir(string $path): array
    {
        $dirPath = str_ends_with($path, '/') ? $path : "{$path}/";
        $result = $this->exec('ls -la --time-style=+%s '.E2bCodeSandbox::shellQuote($dirPath));
        if ($result['exitCode'] !== 0) {
            $err = $result['stderr'] !== '' ? $result['stderr'] : 'exit '.$result['exitCode'];
            throw new RuntimeException("Failed to list {$path}: {$err}");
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
            $isSymlink = str_starts_with($line, 'l');
            $arrowIdx = strpos($rawName, ' -> ');
            $name = ($isSymlink && $arrowIdx !== false) ? substr($rawName, 0, $arrowIdx) : $rawName;
            if ($name === '.' || $name === '..' || $name === '') {
                continue;
            }
            $symlinkTarget = ($isSymlink && $arrowIdx !== false) ? substr($rawName, $arrowIdx + 4) : null;
            $entry = [
                'name' => $name,
                'type' => str_starts_with($line, 'd') ? 'directory' : 'file',
            ];
            if (ctype_digit($parts[4])) {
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
        $files = $this->filesObject();
        if (! method_exists($files, 'remove')) {
            throw new RuntimeException('E2B sandbox files API does not expose remove()');
        }
        $files->remove($path);
    }

    /**
     * @return Closure(): void
     */
    public function onFileChange(callable $cb): Closure
    {
        unset($cb);

        return static function (): void {};
    }

    public function importFiles(string $path, string $archiveBytes): void
    {
        $tag = base_convert((string) ((int) (microtime(true) * 1000)), 10, 36).'-'.bin2hex(random_bytes(3));
        $tarPath = "/tmp/mol-import-{$tag}.tar";
        $piecePath = "{$tarPath}.piece";
        $files = $this->filesObject();
        if (! method_exists($files, 'write')) {
            throw new RuntimeException('E2B sandbox files API does not expose write()');
        }
        $pieces = 0;

        try {
            $len = strlen($archiveBytes);
            for ($offset = 0; $offset < $len; $offset += self::IMPORT_PIECE_BYTES) {
                $piece = substr($archiveBytes, $offset, self::IMPORT_PIECE_BYTES);
                $files->write($piecePath, $piece);
                $redir = $pieces === 0 ? '>' : '>>';
                $r = $this->runInlineCommand("cat {$piecePath} {$redir} {$tarPath} && rm -f {$piecePath}", 120_000);
                if ($r['exitCode'] !== 0) {
                    throw new RuntimeException(sprintf('importFiles: spooling the archive failed (%d): %s', $r['exitCode'], substr($r['stderr'], 0, 300)));
                }
                $pieces++;
            }

            if ($pieces === 0) {
                $created = $this->runInlineCommand(": > {$tarPath}", 30_000);
                if ($created['exitCode'] !== 0) {
                    throw new RuntimeException(sprintf('importFiles: creating the empty archive failed (%d): %s', $created['exitCode'], substr($created['stderr'], 0, 300)));
                }
            }

            $qPath = E2bCodeSandbox::shellQuote($path);
            $r = $this->runInlineCommand(
                "mkdir -p {$qPath} && tar xf {$tarPath} -C {$qPath} --no-same-owner --no-same-permissions",
                300_000,
            );
            if ($r['exitCode'] !== 0) {
                throw new RuntimeException(sprintf('importFiles: tar extract failed (%d): %s', $r['exitCode'], substr($r['stderr'], 0, 300)));
            }
        } finally {
            try {
                $this->runInlineCommand("rm -f {$tarPath} {$piecePath}", 30_000);
            } catch (Throwable) {
                // Best-effort cleanup.
            }
        }
    }

    public function exportFiles(string $path): string
    {
        $trimmed = rtrim($path, '/');
        $slash = strrpos($trimmed, '/');
        $parent = ($slash === false || $slash <= 0) ? '/' : substr($trimmed, 0, $slash);
        $name = $slash === false ? '' : substr($trimmed, $slash + 1);
        if (! str_starts_with($trimmed, '/') || $name === '') {
            throw new RuntimeException("exportFiles: path must be an absolute directory below \"/\" (got \"{$path}\")");
        }

        $tarPath = '/tmp/mol-export-'.base_convert((string) ((int) (microtime(true) * 1000)), 10, 36).'-'.bin2hex(random_bytes(3)).'.tar';
        $files = $this->filesObject();
        if (! method_exists($files, 'read')) {
            throw new RuntimeException('E2B sandbox files API does not expose read()');
        }

        try {
            $r = $this->runInlineCommand(
                sprintf('tar cf %s -C %s %s', $tarPath, E2bCodeSandbox::shellQuote($parent), E2bCodeSandbox::shellQuote($name)),
                300_000,
            );
            if ($r['exitCode'] !== 0) {
                throw new RuntimeException(sprintf('exportFiles: tar create failed (%d): %s', $r['exitCode'], substr($r['stderr'], 0, 300)));
            }

            return (string) $files->read($tarPath, [
                'format' => 'bytes',
                'requestTimeoutMs' => self::EXPORT_READ_TIMEOUT_MS,
            ]);
        } finally {
            try {
                $this->runInlineCommand("rm -f {$tarPath}", 20_000);
            } catch (Throwable) {
                // Best-effort cleanup.
            }
        }
    }

    /**
     * @param  array{maxBytes: int, maxArchiveBytes?: int, timeoutMs: int}  $options
     * @return array{url: string, expiresAt: int, dispose: Closure(): void}
     */
    public function exportArchive(string $path, array $options): array
    {
        $trimmed = rtrim($path, '/');
        $slash = strrpos($trimmed, '/');
        $parent = ($slash === false || $slash <= 0) ? '/' : substr($trimmed, 0, $slash);
        $name = $slash === false ? '' : substr($trimmed, $slash + 1);
        if (! str_starts_with($trimmed, '/') || $name === '' || $name === '.' || $name === '..') {
            throw new RuntimeException('exportArchive: path must be an absolute directory below "/"');
        }
        $maxBytes = $options['maxBytes'];
        $maxArchiveBytes = $options['maxArchiveBytes'] ?? $maxBytes;
        $timeoutMs = $options['timeoutMs'];
        if ($maxBytes <= 0 || $maxArchiveBytes <= 0 || $timeoutMs <= 0) {
            throw new RuntimeException('exportArchive: positive size and timeout limits are required');
        }

        $nowMs = (int) floor(microtime(true) * 1000);
        $deadline = $nowMs + $timeoutMs;
        $archive = '/tmp/mol-export-'.bin2hex(random_bytes(8)).'.tar.gz';
        $disposed = false;
        $dispose = function () use (&$disposed, $archive): void {
            if ($disposed) {
                return;
            }
            try {
                $this->deleteFile($archive);
                $disposed = true;
            } catch (Throwable) {
                throw new RuntimeException('exportArchive: source scratch cleanup failed');
            }
        };

        try {
            if (! method_exists($this->sbx, 'downloadUrl')) {
                throw new RuntimeException('expiring file downloads unavailable');
            }
            $seconds = $timeoutMs / 1000;
            $script = implode("\n", [
                'set -e',
                'archive='.E2bCodeSandbox::shellQuote($archive),
                'trap \'rm -f "$archive"\' EXIT',
                "trap 'exit 124' HUP INT TERM",
                'bytes=$(du -sb -- '.E2bCodeSandbox::shellQuote($trimmed).')',
                'bytes=${bytes%%[!0-9]*}',
                '[ "$bytes" -le '.$maxBytes.' ] || exit 65',
                'tar -czf "$archive" -C '.E2bCodeSandbox::shellQuote($parent).' -- '.E2bCodeSandbox::shellQuote($name),
                '[ "$(stat -c %s "$archive")" -le '.$maxArchiveBytes.' ] || exit 65',
                'trap - EXIT',
            ]);
            $result = $this->runInlineCommand(
                sprintf('timeout --signal=TERM %ss sh -c %s', (string) $seconds, E2bCodeSandbox::shellQuote($script)),
                $timeoutMs + 5000,
            );
            if ($result['exitCode'] !== 0) {
                throw new RuntimeException('archive preparation failed');
            }

            $ttl = (int) floor(($deadline - (int) floor(microtime(true) * 1000)) / 1000);
            if ($ttl < 1) {
                throw new RuntimeException('archive preparation exhausted the deadline');
            }
            $url = (string) $this->sbx->downloadUrl($archive, ['useSignatureExpiration' => $ttl]);
            $parts = parse_url($url);
            if (! is_array($parts) || ($parts['scheme'] ?? null) !== 'https') {
                throw new RuntimeException('expiring file downloads unavailable');
            }
            $query = [];
            parse_str($parts['query'] ?? '', $query);
            $sig = $query['signature'] ?? null;
            $expRaw = $query['signature_expiration'] ?? null;
            if (! is_string($sig) || $sig === '' || ! is_string($expRaw) || ! ctype_digit($expRaw)) {
                throw new RuntimeException('expiring file downloads unavailable');
            }
            $expiresAt = (int) $expRaw * 1000;
            $checkNowMs = (int) floor(microtime(true) * 1000);
            if ($expiresAt <= $checkNowMs || $expiresAt > $deadline) {
                throw new RuntimeException('expiring file downloads unavailable');
            }

            return ['url' => $url, 'expiresAt' => $expiresAt, 'dispose' => $dispose];
        } catch (Throwable) {
            try {
                $dispose();
            } catch (Throwable) {
                // Best-effort cleanup.
            }
            throw new RuntimeException('exportArchive: archive preparation or signed read unavailable');
        }
    }

    public function keepAlive(int $ms): void
    {
        if (! method_exists($this->sbx, 'setTimeout')) {
            throw new RuntimeException('E2B sandbox does not expose setTimeout()');
        }
        $this->sbx->setTimeout($ms);
    }

    /**
     * @param  list<string>  $allowOut
     * @param  array{open?: bool}  $options
     */
    public function applyNetwork(array $allowOut, array $options = []): void
    {
        if (($options['open'] ?? false) === true) {
            if (! method_exists($this->sbx, 'updateNetwork')) {
                throw new RuntimeException(
                    'e2b: this SDK build exposes no updateNetwork(), so the public-internet policy (private ranges denied) CANNOT be applied — refusing to report success',
                );
            }
            $this->sbx->updateNetwork(E2bCodeSandbox::publicInternetOnly());

            return;
        }
        if ($allowOut === []) {
            return;
        }
        if (! method_exists($this->sbx, 'updateNetwork')) {
            throw new RuntimeException(
                sprintf(
                    'e2b: this SDK build exposes no updateNetwork(), so the egress allow-list (%s) CANNOT be applied — refusing to report success for a sandbox whose outbound traffic is still unrestricted',
                    implode(', ', $allowOut),
                ),
            );
        }
        $this->sbx->updateNetwork(E2bCodeSandbox::denyByDefault($allowOut));
    }

    /**
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    private function runInlineCommand(string $cmd, int $timeoutMs): array
    {
        if (! property_exists($this->sbx, 'commands') || ! is_object($this->sbx->commands) || ! method_exists($this->sbx->commands, 'run')) {
            throw new RuntimeException('E2B sandbox does not expose commands.run()');
        }
        try {
            $res = $this->sbx->commands->run($cmd, ['timeoutMs' => $timeoutMs]);

            return self::normalizeExecResult($res);
        } catch (Throwable $error) {
            $extracted = self::extractCommandExitResult($error);
            if ($extracted !== null) {
                return $extracted;
            }
            throw $error;
        }
    }

    private function filesObject(): object
    {
        if (! property_exists($this->sbx, 'files') || ! is_object($this->sbx->files)) {
            throw new RuntimeException('E2B sandbox does not expose files API');
        }

        return $this->sbx->files;
    }

    /**
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    private static function normalizeExecResult(mixed $res): array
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
     * @return array{stdout: string, stderr: string, exitCode: int}|null
     */
    private static function extractCommandExitResult(Throwable $error): ?array
    {
        if (! property_exists($error, 'result')) {
            return null;
        }
        $res = $error->result;
        if (is_array($res) && is_int($res['exitCode'] ?? null)) {
            return [
                'stdout' => is_string($res['stdout'] ?? null) ? $res['stdout'] : '',
                'stderr' => is_string($res['stderr'] ?? null) ? $res['stderr'] : '',
                'exitCode' => $res['exitCode'],
            ];
        }
        if (is_object($res) && property_exists($res, 'exitCode') && is_int($res->exitCode)) {
            return [
                'stdout' => property_exists($res, 'stdout') && is_string($res->stdout) ? $res->stdout : '',
                'stderr' => property_exists($res, 'stderr') && is_string($res->stderr) ? $res->stderr : '',
                'exitCode' => $res->exitCode,
            ];
        }

        return null;
    }
}
