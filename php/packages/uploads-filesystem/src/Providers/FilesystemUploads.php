<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Support\Str;
use Molecule\Core\Uploads;
use Molecule\Core\UploadStorage;
use RuntimeException;
use Throwable;

final readonly class FilesystemUploads implements UploadStorage
{
    public function __construct(private string $path)
    {
        if (! is_dir($path)) {
            if (@mkdir($path, 0700, true)) {
                file_put_contents($path.'/.gitignore', "*\n");
            } elseif (! is_dir($path)) {
                throw new RuntimeException('Could not create upload directory.');
            }
        }
    }

    public function ping(): void
    {
        if (! is_writable($this->path) || ! is_dir($this->path)) {
            throw new RuntimeException('Upload directory is not writable.');
        }
    }

    private function path(string $id): ?string
    {
        return preg_match('/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/D', $id) ? $this->path.'/'.$id : null;
    }

    public function upload(string $fieldname, $stream, array $info): array
    {
        Uploads::checkType($info['mimeType'], $info['allowActiveTypes'] ?? false);
        $id = (string) Str::uuid();
        $path = $this->path.'/'.$id;
        $out = fopen($path, 'xb');
        if (! $out) {
            throw new RuntimeException('Cannot open upload.');
        }
        try {
            $size = stream_copy_to_stream($stream, $out);
            // Copying a zero-byte regular file may finish before PHP marks EOF.
            if ($size === 0 && ! feof($stream) && fread($stream, 1) !== '') {
                throw new RuntimeException('Upload was aborted.');
            }
            if ($size === false || ! feof($stream) || ! fflush($out)) {
                throw new RuntimeException('Upload was aborted.');
            }
        } catch (Throwable $e) {
            unlink($path);
            throw $e;
        } finally {
            fclose($out);
        }

        return compact('fieldname', 'id', 'size') + ['uploaded' => true, 'mimetype' => Uploads::truncate($info['mimeType'], 255), 'encoding' => Uploads::truncate($info['encoding'], 1023), 'filename' => Uploads::truncate($info['filename'] ?? '', 1023)];
    }

    public function abortUpload(array $file): void
    {
        if ($this->getPath($file['id']) !== null) {
            $this->deleteFile($file['id']);
        }
    }

    private function getPath(string $id): ?string
    {
        $p = $this->path($id);
        if (! $p) {
            return null;
        }
        clearstatcache(true, $p);

        return ! is_link($p) && is_file($p) ? $p : null;
    }

    public function deleteFile(string $id): void
    {
        $p = $this->path($id);
        if (! $p || is_link($p) || is_dir($p)) {
            return;
        }
        if (! $this->getPath($id)) {
            if (file_exists($p)) {
                return;
            }
            throw new RuntimeException("ENOENT: no stored file has the id $id");
        }
        if (! unlink($p)) {
            throw new RuntimeException('Cannot delete upload.');
        }
    }

    public function getFile(string $id)
    {
        $p = $this->getPath($id);
        if (! $p) {
            return null;
        }
        $before = lstat($p);
        $f = fopen($p, 'rb');
        if (! $f) {
            throw new RuntimeException('Cannot read upload.');
        }
        $after = fstat($f);
        if (! $before || ! $after || ($before['mode'] & 0170000) !== 0100000 || $before['ino'] !== $after['ino'] || $before['dev'] !== $after['dev']) {
            fclose($f);

            return null;
        }

        return $f;
    }

    /** @return resource */
    public function getFileStream(string $id)
    {
        if (! $this->path($id)) {
            throw new RuntimeException('Invalid file ID');
        }

        return $this->getFile($id) ?? throw new RuntimeException("ENOENT: no stored file has the id $id");
    }
}
