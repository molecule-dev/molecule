<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Psr7\StreamWrapper;
use GuzzleHttp\Psr7\Utils;
use Molecule\Core\StreamEncryption;
use Molecule\Core\UploadStorage;
use RuntimeException;

final readonly class EncryptedUploads implements UploadStorage
{
    public function __construct(public UploadStorage $inner, private StreamEncryption $encryption, private ?Closure $context = null, private ?int $chunkBytes = null) {}

    public function ping(): void
    {
        $this->inner->ping();
    }

    public static function encodeEncryptedId(string $context, string $innerId): string
    {
        return 'enc1.'.rtrim(strtr(base64_encode($context), '+/', '-_'), '=').'.'.$innerId;
    }

    /** @return array{context:string,innerId:string}|null */
    public static function parseId(string $id): ?array
    {
        if (! preg_match('/^enc1\.([a-zA-Z0-9_-]+)\.(.+)$/sD', $id, $parts)) {
            return null;
        }

        return ['context' => mb_scrub(base64_decode(strtr($parts[1], '-_', '+/')), 'UTF-8'), 'innerId' => $parts[2]];
    }

    public static function isEncryptedId(string $id): bool
    {
        return self::parseId($id) !== null;
    }

    public function upload(string $fieldname, $stream, array $info): array
    {
        $filename = $info['filename'] ?? '';
        $context = $this->context ? ($this->context)(compact('fieldname', 'filename') + ['mimeType' => $info['mimeType']]) : $fieldname;
        if (! is_string($context) || $context === '') {
            throw new RuntimeException('The encryption context must be a non-empty string.');
        }
        $cipher = StreamWrapper::getResource(Utils::streamFor($this->encryption->encryptStream($stream, $context, $this->chunkBytes)));
        try {
            $file = $this->inner->upload($fieldname, $cipher, $info);
        } finally {
            if (is_resource($cipher)) {
                fclose($cipher);
            }
        }

        return ['id' => self::encodeEncryptedId($context, $file['id']), 'filename' => $filename, 'encoding' => $info['encoding'], 'mimetype' => $info['mimeType'], 'fieldname' => $fieldname, 'size' => $file['size'], 'uploaded' => $file['uploaded']];
    }

    public function abortUpload(array $file): void
    {
        $file['id'] = self::parseId($file['id'])['innerId'] ?? $file['id'];
        $this->inner->abortUpload($file);
    }

    public function deleteFile(string $id): void
    {
        $this->inner->deleteFile(self::parseId($id)['innerId'] ?? $id);
    }

    /** @param array{expectContext?:string} $options */
    public function getFile(string $id, array $options = [])
    {
        $parsed = self::parseId($id);
        if (! $parsed) {
            return $this->inner->getFile($id);
        }
        if (isset($options['expectContext']) && $options['expectContext'] !== $parsed['context']) {
            throw new RuntimeException('The file id carries a different encryption context than the one expected.');
        }
        $source = $this->inner->getFile($parsed['innerId']);
        if (! $source) {
            return null;
        }
        $chunks = (function () use ($source, $parsed) {
            try {
                yield from $this->encryption->decryptStream($source, $parsed['context']);
            } finally {
                fclose($source);
            }
        })();

        return StreamWrapper::getResource(Utils::streamFor($chunks));
    }
}
