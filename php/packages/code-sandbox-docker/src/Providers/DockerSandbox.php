<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use RuntimeException;
use Throwable;

final class DockerSandbox
{
    public readonly string $id;

    public string $status;

    public string $previewUrl;

    private DockerCodeSandbox $provider;

    public function __construct(DockerCodeSandbox $provider, string $containerId, string $initialStatus = 'stopped')
    {
        $this->provider = $provider;
        $this->id = $containerId;
        $this->status = $initialStatus;
        $this->previewUrl = $provider->previewUrlForPort(5173);
    }

    public function start(): void
    {
        $this->provider->dockerApi("/containers/{$this->id}/start", 'POST', null, 120_000);
        $this->status = 'running';
    }

    public function stop(): void
    {
        $this->provider->dockerApi("/containers/{$this->id}/stop", 'POST');
        $this->status = 'stopped';
    }

    public function sleep(): void
    {
        $this->provider->dockerApi("/containers/{$this->id}/stop", 'POST');
        $this->status = 'sleeping';
    }

    public function wake(): void
    {
        $this->provider->dockerApi("/containers/{$this->id}/start", 'POST', null, 120_000);
        $this->status = 'running';
    }

    /**
     * @return array{processesPreserved: bool, mechanism: string, detail?: string}
     */
    public function hibernate(): array
    {
        $fallbackReason = 'this host does not support CRIU checkpoints';
        if ($this->provider->checkpointsSupported) {
            try {
                $this->provider->dockerApi("/containers/{$this->id}/checkpoints", 'POST', [
                    'CheckpointID' => DockerCodeSandbox::checkpointName($this->id),
                    'Exit' => true,
                ]);
                $this->status = 'sleeping';

                return ['processesPreserved' => true, 'mechanism' => 'checkpoint'];
            } catch (Throwable $error) {
                $message = $error->getMessage();
                if (self::isCheckpointUnsupported($message)) {
                    $this->provider->checkpointsSupported = false;
                    $this->provider->log('info', 'CRIU checkpoints are not available on this host — hibernating by stopping from now on', [
                        'containerId' => $this->id,
                        'error' => $message,
                    ]);
                } else {
                    $this->provider->log('warning', 'Checkpoint failed — falling back to stopping the sandbox', [
                        'containerId' => $this->id,
                        'error' => $message,
                    ]);
                    $fallbackReason = "checkpoint failed: {$message}";
                }
            }
        }

        $this->provider->dockerApi("/containers/{$this->id}/stop", 'POST');
        $this->status = 'sleeping';

        return ['processesPreserved' => false, 'mechanism' => 'stop', 'detail' => $fallbackReason];
    }

    /**
     * @return array{processesPreserved: bool, mechanism: string, detail?: string}
     */
    public function resume(): array
    {
        $name = DockerCodeSandbox::checkpointName($this->id);
        if ($this->provider->checkpointsSupported) {
            try {
                $this->provider->dockerApi(
                    "/containers/{$this->id}/start?checkpoint=".rawurlencode($name),
                    'POST',
                    null,
                    120_000,
                );
                try {
                    $this->provider->dockerApi("/containers/{$this->id}/checkpoints/{$name}", 'DELETE');
                } catch (Throwable $error) {
                    $this->provider->log(
                        'warning',
                        'Could not delete a consumed checkpoint — the next resume may restore stale state',
                        ['containerId' => $this->id, 'error' => $error->getMessage()],
                    );
                }
                $this->status = 'running';

                return ['processesPreserved' => true, 'mechanism' => 'restore'];
            } catch (Throwable $error) {
                $message = $error->getMessage();
                if (self::isCheckpointUnsupported($message)) {
                    $this->provider->checkpointsSupported = false;
                } elseif (preg_match('/no such (checkpoint|file)|does not exist|not found|\b404\b/i', $message) !== 1) {
                    $this->provider->log('warning', 'Checkpoint restore failed — starting the sandbox cold instead', [
                        'containerId' => $this->id,
                        'error' => $message,
                    ]);
                }
            }
        }

        $this->provider->dockerApi("/containers/{$this->id}/start", 'POST', null, 120_000);
        $this->status = 'running';

        return [
            'processesPreserved' => false,
            'mechanism' => 'start',
            'detail' => 'started from a stopped state — no process tree was restored, so anything launched inside the sandbox must be relaunched',
        ];
    }

    /**
     * @param  array{cwd?: string, env?: array<string, string>, timeout?: int}  $opts
     * @return array{stdout: string, stderr: string, exitCode: int}
     */
    public function exec(string $command, array $opts = []): array
    {
        $timeoutMs = $opts['timeout'] ?? null;
        $wrappedCommand = $timeoutMs !== null
            ? sprintf('timeout %d sh -c %s', (int) ceil($timeoutMs / 1000), DockerCodeSandbox::shellQuote($command))
            : $command;

        $attempt = function () use ($wrappedCommand, $opts, $timeoutMs): array {
            $body = [
                'Cmd' => ['sh', '-c', $wrappedCommand],
                'AttachStdout' => true,
                'AttachStderr' => true,
                'WorkingDir' => $opts['cwd'] ?? '/workspace',
            ];
            if (isset($opts['env']) && $opts['env'] !== []) {
                $envList = [];
                foreach ($opts['env'] as $k => $v) {
                    $envList[] = "{$k}={$v}";
                }
                $body['Env'] = $envList;
            }
            $execCreate = $this->provider->dockerApi("/containers/{$this->id}/exec", 'POST', $body);
            if (! is_array($execCreate) || ! is_string($execCreate['Id'] ?? null)) {
                throw new RuntimeException('Docker exec creation returned no Id');
            }
            $execId = $execCreate['Id'];

            $raw = $this->provider->dockerApiRaw("/exec/{$execId}/start", 'POST', [
                'Detach' => false,
                'Tty' => false,
            ]);
            $streams = DockerCodeSandbox::decodeDockerMuxStream($raw);

            $inspectRes = $this->provider->dockerApi("/exec/{$execId}/json");
            $running = is_array($inspectRes) && ($inspectRes['Running'] ?? false) === true;
            if ($running) {
                $deadline = microtime(true) + ($timeoutMs !== null ? ($timeoutMs + 30_000) / 1000.0 : 600.0);
                while ($running && microtime(true) < $deadline) {
                    usleep(50_000);
                    $inspectRes = $this->provider->dockerApi("/exec/{$execId}/json");
                    $running = is_array($inspectRes) && ($inspectRes['Running'] ?? false) === true;
                }
            }

            $exitCode = is_array($inspectRes) && is_int($inspectRes['ExitCode'] ?? null)
                ? $inspectRes['ExitCode']
                : -1;

            return [
                'stdout' => $streams['stdout'],
                'stderr' => $streams['stderr'],
                'exitCode' => $exitCode,
            ];
        };

        try {
            return $attempt();
        } catch (Throwable $error) {
            if (preg_match('/is not running|\b409\b/', $error->getMessage()) === 1 || $error->getCode() === 409) {
                try {
                    $this->provider->dockerApi("/containers/{$this->id}/start", 'POST', null, 120_000);
                } catch (Throwable) {
                    // Proceed to retry to surface real error if gone.
                }

                return $attempt();
            }
            throw $error;
        }
    }

    public function readFile(string $path): string
    {
        $result = $this->exec('cat '.DockerCodeSandbox::shellQuote($path));
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to read %s: %s', $path, $result['stderr']));
        }

        return $result['stdout'];
    }

    public function writeFile(string $path, string $content): void
    {
        $b64 = base64_encode($content);
        $qp = DockerCodeSandbox::shellQuote($path);
        $chunkSize = 60_000;

        $first = $this->exec(
            sprintf(
                'mkdir -p "$(dirname %s)" && echo %s | base64 -d > %s',
                $qp,
                DockerCodeSandbox::shellQuote(substr($b64, 0, $chunkSize)),
                $qp,
            ),
        );
        if ($first['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to write %s: %s', $path, $first['stderr']));
        }

        $len = strlen($b64);
        for ($i = $chunkSize; $i < $len; $i += $chunkSize) {
            $res = $this->exec(
                sprintf(
                    'echo %s | base64 -d >> %s',
                    DockerCodeSandbox::shellQuote(substr($b64, $i, $chunkSize)),
                    $qp,
                ),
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
        $result = $this->exec('ls -la --time-style=+%s '.DockerCodeSandbox::shellQuote($dirPath));
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to list %s: %s', $path, $result['stderr']));
        }

        return DockerCodeSandbox::parseLsOutput($result['stdout']);
    }

    public function deleteFile(string $path): void
    {
        $result = $this->exec('rm -rf '.DockerCodeSandbox::shellQuote($path));
        if ($result['exitCode'] !== 0) {
            throw new RuntimeException(sprintf('Failed to delete %s: %s', $path, $result['stderr']));
        }
    }

    public function getPreviewUrl(?int $port = null): string
    {
        return $this->provider->previewUrlForPort($port);
    }

    /**
     * @param  array{cpu?: float|int, memoryMB?: int, diskMB?: int, pidsLimit?: int}  $resources
     */
    public function setResources(array $resources): void
    {
        if (array_key_exists('diskMB', $resources)) {
            throw new RuntimeException(
                'The Docker sandbox provider cannot cap a container or volume size portably (it needs a specific storage driver, e.g. overlay2 on xfs with pquota, and errors on the common overlay2/ext4 host), so `diskMB` cannot be applied. Cap disk at the host or volume level instead.',
            );
        }

        $update = [];
        if (isset($resources['cpu'])) {
            $update['NanoCPUs'] = (int) round($resources['cpu'] * 1_000_000_000);
        }
        if (isset($resources['memoryMB'])) {
            $memoryBytes = $resources['memoryMB'] * 1024 * 1024;
            $update['Memory'] = $memoryBytes;
            $update['MemorySwap'] = $memoryBytes * 2;
        }
        if (isset($resources['pidsLimit'])) {
            $update['PidsLimit'] = $resources['pidsLimit'];
        }
        if ($update === []) {
            return;
        }
        $this->provider->dockerApi("/containers/{$this->id}/update", 'POST', $update);
    }

    public function exportFiles(string $path): string
    {
        return $this->provider->exportContainerFiles($this->id, $path);
    }

    public function importFiles(string $path, string $archiveBytes): void
    {
        $this->provider->importContainerFiles($this->id, $path, $archiveBytes);
    }

    /**
     * @return Closure(): void
     */
    public function onFileChange(callable $cb): Closure
    {
        unset($cb);

        return static function (): void {};
    }

    private static function isCheckpointUnsupported(string $message): bool
    {
        return preg_match('/\b501\b|not implemented|not supported|checkpoint.*disabled|experimental/i', $message) === 1;
    }
}
