<?php

declare(strict_types=1);

namespace Molecule\AITools;

use RuntimeException;
use Symfony\Component\Process\Exception\ProcessTimedOutException;
use Symfony\Component\Process\Process;

final readonly class LocalBackend implements ExecutionBackend
{
    public function __construct(private string $projectRoot) {}

    public function projectRoot(): string
    {
        return $this->projectRoot;
    }

    public function readFile(string $path): string
    {
        $content = @file_get_contents($path);
        if ($content === false) {
            throw new RuntimeException("Failed to read file: {$path}");
        }

        return $content;
    }

    public function writeFile(string $path, string $content): void
    {
        $dir = dirname($path);
        if (! is_dir($dir) && ! @mkdir($dir, 0777, true) && ! is_dir($dir)) {
            throw new RuntimeException("Failed to create directory: {$dir}");
        }
        if (@file_put_contents($path, $content) === false) {
            throw new RuntimeException("Failed to write file: {$path}");
        }
    }

    public function deleteFile(string $path): void
    {
        if (! @unlink($path)) {
            throw new RuntimeException("Failed to delete file: {$path}");
        }
    }

    public function readDir(string $path): array
    {
        $entries = @scandir($path);
        if ($entries === false) {
            throw new RuntimeException("Failed to read directory: {$path}");
        }
        $out = [];
        foreach ($entries as $entry) {
            if ($entry === '.' || $entry === '..') {
                continue;
            }
            $out[] = [
                'name' => $entry,
                'type' => is_dir($path.'/'.$entry) ? 'directory' : 'file',
            ];
        }

        return $out;
    }

    public function run(string $command, array $opts = []): array
    {
        $shell = is_executable('/bin/bash') ? '/bin/bash' : '/bin/sh';
        $timeoutMs = min($opts['timeout'] ?? 30000, $opts['budgetMs'] ?? PHP_INT_MAX);
        $process = new Process([$shell, '-c', $command], $opts['cwd'] ?? $this->projectRoot);
        $process->setTimeout(max(1.0, $timeoutMs / 1000.0));
        try {
            $process->run();

            return [
                'stdout' => $process->getOutput(),
                'stderr' => $process->getErrorOutput(),
                'exitCode' => $process->getExitCode() ?? 1,
            ];
        } catch (ProcessTimedOutException) {
            return [
                'stdout' => $process->getOutput(),
                'stderr' => $process->getErrorOutput(),
                'exitCode' => 124,
            ];
        }
    }
}
