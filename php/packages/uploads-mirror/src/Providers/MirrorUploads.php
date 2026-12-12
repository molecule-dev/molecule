<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use Molecule\Core\UploadStorage;
use RuntimeException;
use Throwable;

final readonly class MirrorUploads implements UploadStorage
{
    /** @var list<array{name:string,required:bool}> */
    public array $targets;

    /** @var array<string,UploadStorage> */
    private array $providers;

    /** @var array<string,bool> */
    private array $required;

    /** @param list<array{name:string,provider:UploadStorage,required?:bool}> $targets */
    public function __construct(array $targets, private ?Closure $onTargetFailure = null)
    {
        if (! $targets) {
            throw new RuntimeException('uploads-mirror: `targets` must list at least one upload provider');
        }
        $providers = $required = $names = [];
        foreach ($targets as $target) {
            $name = $target['name'];
            if (! self::valid($name)) {
                throw new RuntimeException('uploads-mirror: target name '.json_encode($name, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES).' must match [A-Za-z0-9_-]{1,32}');
            }
            if (isset($providers[$name])) {
                throw new RuntimeException('uploads-mirror: duplicate target name "'.$name.'"');
            }
            $providers[$name] = $target['provider'];
            $required[$name] = $target['required'] ?? true;
            $names[] = ['name' => $name, 'required' => $required[$name]];
        }
        $this->targets = $names;
        $this->providers = $providers;
        $this->required = $required;
    }

    private static function valid(string $name): bool
    {
        return preg_match('/^[A-Za-z0-9_-]{1,32}$/D', $name) === 1;
    }

    private function provider(string $name): UploadStorage
    {
        return $this->providers[$name] ?? throw new RuntimeException('uploads-mirror: the id names target "'.$name.'", which is not configured');
    }

    private function report(string $target, string $operation, Throwable $error): void
    {
        try {
            if ($this->onTargetFailure) {
                ($this->onTargetFailure)(compact('target', 'operation', 'error'));
            }
        } catch (Throwable) {
        }
    }

    /** @param list<array{target:string,id:string}> $copies */
    public static function encodeMirrorId(array $copies): string
    {
        $json = json_encode(array_map(fn ($c) => [$c['target'], $c['id']], $copies), JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS);

        return 'mir1.'.rtrim(strtr(base64_encode($json), '+/', '-_'), '=');
    }

    /** @return list<array{target:string,id:string}>|null */
    public static function parseId(string $id): ?array
    {
        if (! preg_match('/^mir1\.([a-zA-Z0-9_-]+)$/D', $id, $parts)) {
            return null;
        }
        $items = json_decode(base64_decode(strtr($parts[1], '-_', '+/')));
        if (! is_array($items) || ! $items) {
            return null;
        }
        $result = $seen = [];
        foreach ($items as $item) {
            if (! is_array($item) || count($item) !== 2 || ! is_string($item[0]) || ! self::valid($item[0]) || isset($seen[$item[0]]) || ! is_string($item[1]) || $item[1] === '') {
                return null;
            }
            $seen[$item[0]] = true;
            $result[] = ['target' => $item[0], 'id' => $item[1]];
        }

        return $result;
    }

    public static function isMirrorId(string $id): bool
    {
        return self::parseId($id) !== null;
    }

    /** @return list<array{target:string,id:string}> */
    private function copies(string $id): array
    {
        $copies = self::parseId($id);
        if (! $copies) {
            return array_map(fn ($t) => ['target' => $t['name'], 'id' => $id], $this->targets);
        }
        $order = array_flip(array_column($this->targets, 'name'));
        usort($copies, fn ($a, $b) => ($order[$a['target']] ?? PHP_INT_MAX) <=> ($order[$b['target']] ?? PHP_INT_MAX));

        return $copies;
    }

    public function ping(): void
    {
        foreach ($this->targets as $t) {
            if ($t['required']) {
                $this->provider($t['name'])->ping();
            }
        }
    }

    public function upload(string $fieldname, $stream, array $info): array
    {
        $buffer = fopen('php://temp', 'w+b');
        if (! $buffer) {
            throw new RuntimeException('Cannot buffer upload.');
        }
        try {
            $size = stream_copy_to_stream($stream, $buffer);
            if ($size === false || ! feof($stream)) {
                throw new RuntimeException('Upload was aborted.');
            }
            $copies = [];
            $failure = $first = null;
            foreach ($this->targets as $t) {
                $name = $t['name'];
                try {
                    if (! rewind($buffer)) {
                        throw new RuntimeException('Cannot replay upload.');
                    }
                    $file = $this->provider($name)->upload($fieldname, $buffer, $info);
                    $copies[] = ['target' => $name, 'id' => $file['id']];
                    $size = max($size, $file['size']);
                } catch (Throwable $e) {
                    $this->report($name, 'upload', $e);
                    $first ??= $e;
                    if ($t['required']) {
                        $failure ??= $e;
                    }
                }
            }
            if ($failure || ! $copies) {
                foreach ($copies as $copy) {
                    try {
                        $this->provider($copy['target'])->deleteFile($copy['id']);
                    } catch (Throwable $e) {
                        $this->report($copy['target'], 'delete', $e);
                    }
                }
                throw $failure ?? $first ?? new RuntimeException('No copies stored.');
            }

            return compact('fieldname', 'size') + ['id' => self::encodeMirrorId($copies), 'filename' => $info['filename'] ?? '', 'encoding' => $info['encoding'], 'mimetype' => $info['mimeType'], 'uploaded' => true];
        } finally {
            fclose($buffer);
        }
    }

    public function getFile(string $id)
    {
        $first = null;
        foreach ($this->copies($id) as $copy) {
            try {
                $stream = $this->provider($copy['target'])->getFile($copy['id']);
                if ($stream) {
                    return $stream;
                }
            } catch (Throwable $e) {
                $this->report($copy['target'], 'get', $e);
                $first ??= $e;
            }
        }
        if ($first) {
            throw $first;
        }

        return null;
    }

    public function abortUpload(array $file): void
    {
        $this->remove($file['id'], 'abort');
    }

    public function deleteFile(string $id): void
    {
        $this->remove($id, 'delete');
    }

    private function remove(string $id, string $operation): void
    {
        $failure = null;
        foreach ($this->copies($id) as $copy) {
            $name = $copy['target'];
            try {
                $p = $this->provider($name);
                if ($operation === 'abort') {
                    $p->abortUpload(['id' => $copy['id']]);
                } else {
                    $p->deleteFile($copy['id']);
                }
            } catch (Throwable $e) {
                $this->report($name, $operation, $e);
                if ($this->required[$name] ?? true) {
                    $failure ??= $e;
                }
            }
        }
        if ($failure) {
            throw $failure;
        }
    }

    /** @return list<array{target:string,id:string,present:bool|'unknown'}> */
    public function locate(string $id): array
    {
        $result = [];
        foreach ($this->copies($id) as $copy) {
            $p = $this->providers[$copy['target']] ?? null;
            $present = 'unknown';
            try {
                if ($p && is_callable([$p, 'headFile'])) {
                    $present = $p->headFile($copy['id']) !== null;
                }
            } catch (Throwable) {
            }
            $result[] = $copy + compact('present');
        }

        return $result;
    }
}
