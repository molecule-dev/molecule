<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Generator;
use Molecule\Core\Encryption;
use Molecule\Core\EncryptionStreamError;
use Molecule\Core\Gcm;
use Molecule\Core\StreamEncryption;
use SensitiveParameter;

final class Aes extends Gcm implements StreamEncryption
{
    private const MAGIC = 'MOLAEAD2';

    /** @param list<array{key:string,version:int}> $priorKeys */
    public function __construct(#[SensitiveParameter] string $key, int $keyVersion = 1, #[SensitiveParameter] array $priorKeys = [], private readonly int $streamChunkBytes = 1048576)
    {
        $this->initialize($key, $keyVersion, $priorKeys);
    }

    protected function web(): bool
    {
        return false;
    }

    /** @param list<int> $keep
     * @return list<int> */
    public function pruneKeyVersions(array $keep = []): array
    {
        $removed = [];
        foreach (array_keys($this->keys) as $v) {
            if ($v !== $this->version && ! in_array($v, $keep, true)) {
                unset($this->keys[$v]);
                $removed[] = $v;
            }
        }

        return $removed;
    }

    private static function kid(#[SensitiveParameter] string $key): string
    {
        return substr(hash_hmac('sha256', Encryption::ENCRYPTED_STREAM_FORMAT.'/kid', $key, true), 0, 8);
    }

    /** @return array{string,string} */
    private static function material(#[SensitiveParameter] string $key, string $salt): array
    {
        $okm = hash_hkdf('sha256', $key, 40, Encryption::ENCRYPTED_STREAM_FORMAT, $salt);

        return [substr($okm, 0, 32), substr($okm, 32)];
    }

    /** @param resource $input */
    private static function read($input, int $size): string
    {
        $data = '';
        while (($remaining = $size - strlen($data)) > 0 && ! feof($input)) {
            $chunk = fread($input, $remaining);
            if ($chunk === false || ($chunk === '' && ! feof($input))) {
                throw new EncryptionStreamError('internal', 'Stream read failed.');
            }
            $data .= $chunk;
        }

        return $data;
    }

    /** @param resource $input
     * @return Generator<int,string> */
    public function encryptStream($input, string $context = '', ?int $chunkBytes = null): Generator
    {
        $size = $chunkBytes ?? $this->streamChunkBytes;
        if ($size < 4096 || $size > 16777216) {
            throw new EncryptionStreamError('internal', "Stream chunk size must be a whole number of bytes between 4096 and 16777216; got $size.");
        }
        $master = $this->keys[$this->version];
        $salt = random_bytes(32);
        $header = self::MAGIC.pack('nN', $this->version, $size).$salt.self::kid($master);
        [$key,$prefix] = self::material($master, $salt);
        yield $header;
        $counter = 0;
        do {
            if ($counter > 0xFFFFFFFF) {
                throw new EncryptionStreamError('overflow', 'The stream is too long to encrypt: it would need more than 2^32 chunks. Use a larger chunk size.');
            }
            $body = self::read($input, $size);
            $last = strlen($body) < $size;
            $seq = pack('N', $counter++);
            $cipher = openssl_encrypt($body, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $prefix.$seq, $tag, $header.$context.$seq.chr((int) $last), 16);
            if ($cipher === false || strlen($tag) !== 16) {
                throw new EncryptionStreamError('internal', 'Stream encryption failed.');
            }
            yield $cipher.$tag;
        } while (! $last);
    }

    /** @param resource $input
     * @return Generator<int,string> */
    public function decryptStream($input, string $context = ''): Generator
    {
        $header = self::read($input, 54);
        if (strlen($header) < 54) {
            throw new EncryptionStreamError('bad-header', 'The encrypted stream ended before its 54-byte header was complete ('.strlen($header).' byte(s)).');
        }
        if (! str_starts_with($header, self::MAGIC)) {
            throw new EncryptionStreamError('bad-header', 'This is not an encrypted stream (its header does not start with MOLAEAD2).');
        }
        $fields = unpack('nversion/Nsize', $header, 8);
        if (! $fields) {
            throw new EncryptionStreamError('bad-header', 'Invalid header.');
        }
        $size = $fields['size'];
        $version = $fields['version'];
        if ($size < 4096 || $size > 16777216) {
            throw new EncryptionStreamError('bad-header', "The encrypted stream's header names an invalid chunk size ($size bytes).");
        }
        $master = $this->keys[$version] ?? throw new EncryptionStreamError('unknown-key-version', $this->missingKey($version));
        if (! hash_equals(self::kid($master), substr($header, 46))) {
            throw new EncryptionStreamError('unknown-key', "The encrypted stream was written under a different key for key version $version than the one configured (key id mismatch). Check the encryption key configuration.");
        }
        [$key,$prefix] = self::material($master, substr($header, 14, 32));
        $counter = 0;
        do {
            $record = self::read($input, $size + 16);
            if (strlen($record) < 16) {
                throw new EncryptionStreamError('truncated', "The encrypted stream was truncated: it ended after $counter chunk(s) without its final chunk.");
            }
            if ($counter > 0xFFFFFFFF) {
                throw new EncryptionStreamError('overflow', 'The encrypted stream has more than 2^32 chunks.');
            }
            $last = strlen($record) < $size + 16;
            $seq = pack('N', $counter);
            $body = openssl_decrypt(substr($record, 0, -16), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $prefix.$seq, substr($record, -16), $header.$context.$seq.chr((int) $last));
            if ($body === false) {
                throw new EncryptionStreamError('auth', "Chunk $counter of the encrypted stream failed authentication: the data or header was altered, chunks were reordered or cut, or the context does not match.");
            }
            yield $body;
            $counter++;
        } while (! $last);
    }
}
