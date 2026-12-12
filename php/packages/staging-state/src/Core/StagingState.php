<?php

declare(strict_types=1);

namespace Molecule\Core;

use RuntimeException;

final class StagingState
{
    public function statePath(string $projectPath): string
    {
        $base = rtrim($projectPath, '/');

        return ($projectPath === '.' || $projectPath === '' ? '' : $base.'/').'.molecule/staging.json';
    }

    /** @return array<string,mixed> */
    public function loadState(string $projectPath): array
    {
        $file = $this->statePath($projectPath);
        $data = is_readable($file) ? json_decode((string) file_get_contents($file), true) : null;

        return is_array($data) ? $data : ['version' => 1, 'environments' => []];
    }

    /** @param array<string,mixed> $state */
    public function saveState(string $projectPath, array $state): void
    {
        $file = $this->statePath($projectPath);
        $dir = dirname($file);
        if (! is_dir($dir) && ! mkdir($dir, 0700, true) && ! is_dir($dir)) {
            throw new RuntimeException("Cannot create $dir");
        }
        $state['environments'] = (object) $state['environments'];
        $json = json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $text = preg_replace_callback('/^ +/m', static fn (array $m) => str_repeat(' ', intdiv(strlen($m[0]), 2)), $json)."\n";
        if (file_put_contents($file, $text, LOCK_EX) !== strlen($text)) {
            throw new RuntimeException("Cannot save $file");
        }
    }

    /** @param array<string,mixed> $record */
    public function addEnvironment(string $projectPath, array $record): void
    {
        $state = $this->loadState($projectPath);
        $state['environments'][$record['slug']] = $record;
        $this->saveState($projectPath, $state);
    }

    public function removeEnvironment(string $projectPath, string $slug): void
    {
        $state = $this->loadState($projectPath);
        unset($state['environments'][$slug]);
        $this->saveState($projectPath, $state);
    }

    /** @return array<string,mixed>|null */
    public function getEnvironment(string $projectPath, string $slug): ?array
    {
        return $this->loadState($projectPath)['environments'][$slug] ?? null;
    }

    /** @return list<array<string,mixed>> */
    public function listEnvironments(string $projectPath): array
    {
        return array_values($this->loadState($projectPath)['environments']);
    }

    /** @param array{start:int,end:int} $portRange
     * @return array{api:int,app:int,db:int} */
    public function allocatePort(string $projectPath, array $portRange): array
    {
        $used = [];
        foreach ($this->listEnvironments($projectPath) as $env) {
            foreach (['api', 'app', 'db'] as $kind) {
                if (! empty($env['ports'][$kind])) {
                    $used[$env['ports'][$kind]] = true;
                }
            }
        }
        $ports = [];
        for ($i = $portRange['start']; $i <= $portRange['end'] && count($ports) < 3; $i++) {
            if (! isset($used[$i])) {
                $ports[] = $i;
            }
        }
        if (count($ports) < 3) {
            throw new RuntimeException(sprintf("No free ports available in range %d-%d. Tear down unused staging environments with 'mlcl stage down'.", $portRange['start'], $portRange['end']));
        }

        return ['api' => $ports[0], 'app' => $ports[1], 'db' => $ports[2]];
    }
}
