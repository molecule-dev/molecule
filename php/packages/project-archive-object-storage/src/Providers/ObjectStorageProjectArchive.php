<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\ProjectArchive;
use Normalizer;
use RuntimeException;
use Throwable;

final class ObjectStorageProjectArchive
{
    public const string MANIFEST_ENTRY = 'manifest.json';

    public const string PART_PREFIX = 'parts/';

    public const int DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

    public const int DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

    private const int BLOCK_SIZE = 512;

    private const int NAME_SIZE = 100;

    private const int PREFIX_SIZE = 155;

    private const int CHECKSUM_OFFSET = 148;

    private const int CHECKSUM_SIZE = 8;

    private const int DEFAULT_FILE_MODE = 0o644;

    private const int DEFAULT_DIRECTORY_MODE = 0o755;

    private const int MODE_MASK = 0o777;

    private const int MIN_READABLE_FORMAT_VERSION = 3;

    private const int MAX_DESCRIBED_PATH_LENGTH = 120;

    private const string INDEX_DIGEST_MARKER = "\0manifest-entries\0";

    private const string HEADER_DIGEST_MARKER = "\0manifest-header\0";

    /** @var list<string> */
    private const array MANIFEST_KEYS = ['formatVersion', 'projectId', 'createdAt', 'parts', 'entries', 'metadata'];

    /** @var list<string> */
    private const array MANIFEST_PARTS_KEYS = ['count', 'bytes', 'sha256'];

    /** @var list<string> */
    private const array MANIFEST_ENTRY_KEYS = ['path', 'bytes', 'kind', 'meta'];

    private ?object $uploads;

    private bool $verifyOnArchive;

    private bool $allowEmpty;

    private int $maxArtifactBytes;

    private int $maxUncompressedBytes;

    private ?Bonds $bonds;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ?Bonds $bonds = null)
    {
        $this->uploads = isset($config['uploads']) && is_object($config['uploads']) ? $config['uploads'] : null;
        $this->verifyOnArchive = array_key_exists('verifyOnArchive', $config) ? (bool) $config['verifyOnArchive'] : true;
        $this->allowEmpty = (bool) ($config['allowEmpty'] ?? false);
        $this->maxArtifactBytes = is_int($config['maxArtifactBytes'] ?? null) ? $config['maxArtifactBytes'] : self::DEFAULT_MAX_ARTIFACT_BYTES;
        $this->maxUncompressedBytes = is_int($config['maxUncompressedBytes'] ?? null) ? $config['maxUncompressedBytes'] : self::DEFAULT_MAX_UNCOMPRESSED_BYTES;
        $this->bonds = $bonds;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function archive(array $input): array
    {
        $uploads = $this->resolveUploads();
        $projectId = (string) ($input['projectId'] ?? '');
        $parts = $this->normalizeParts($input, $projectId);

        $header = [
            'formatVersion' => ProjectArchive::ARCHIVE_FORMAT_VERSION,
            'projectId' => $projectId,
            'createdAt' => (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z'),
            'count' => count($parts),
            'bytes' => self::totalBytes($parts),
        ];
        if (isset($input['metadata']) && is_array($input['metadata'])) {
            $meta = [];
            foreach ($input['metadata'] as $k => $v) {
                $meta[(string) $k] = (string) $v;
            }
            $header['metadata'] = $meta;
        }

        $manifest = [
            'formatVersion' => $header['formatVersion'],
            'projectId' => $header['projectId'],
            'createdAt' => $header['createdAt'],
            'parts' => [
                'count' => $header['count'],
                'bytes' => $header['bytes'],
                'sha256' => self::partsDigest($parts, $header),
            ],
            'entries' => self::entriesIndexOf($parts),
        ];
        if (isset($header['metadata'])) {
            $manifest['metadata'] = $header['metadata'];
        }

        $tarEntries = [[
            'path' => self::MANIFEST_ENTRY,
            'content' => json_encode($manifest, JSON_THROW_ON_ERROR | JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
        ]];
        foreach ($parts as $part) {
            $tarEntries[] = [
                'path' => self::PART_PREFIX.$part['path'],
                'content' => $part['content'],
                'mode' => $part['mode'],
            ];
        }

        $artifact = self::gzipBytes(self::createTar($tarEntries));
        if (strlen($artifact) > $this->maxArtifactBytes) {
            throw new RuntimeException(
                "Refusing to upload the project archive for \"{$projectId}\": the artifact is ".strlen($artifact)." bytes, over the maxArtifactBytes cap of {$this->maxArtifactBytes} bytes.",
            );
        }
        $artifactSha256 = hash('sha256', $artifact);
        $storageId = $this->uploadArtifact($uploads, $projectId, $artifact);

        $hasGetFile = method_exists($uploads, 'getFile');
        $verificationAttempted = $this->verifyOnArchive && $hasGetFile;

        if (! $this->verifyOnArchive) {
            $verification = self::unverified(
                'Verification was skipped (verifyOnArchive: false), so this archive is NOT verified. Do not release the live project on this result.',
            );
        } elseif (! $hasGetFile) {
            $verification = self::unverified(
                "The bonded uploads provider does not implement getFile(), so the archive at \"{$storageId}\" could not be read back and CANNOT be considered verified.",
            );
        } else {
            try {
                $downloaded = $this->downloadArtifact($uploads, $storageId);
                if ($downloaded === null) {
                    $verification = self::unverified(
                        "Storage returned no object at \"{$storageId}\" immediately after the upload \u{2014} the archive is missing.",
                    );
                } else {
                    $verification = self::verifyArtifactBytes([
                        'artifact' => $downloaded,
                        'sha256' => $artifactSha256,
                        'parts' => count($parts),
                        'storageId' => $storageId,
                        'maxArtifactBytes' => $this->maxArtifactBytes,
                        'maxUncompressedBytes' => $this->maxUncompressedBytes,
                    ]);
                }
            } catch (Throwable $error) {
                $verification = self::unverified("Verification of \"{$storageId}\" failed: ".$error->getMessage());
            }
        }

        $verified = $verification['downloaded']
            && $verification['checksumMatched']
            && $verification['manifestParsed']
            && $verification['entriesMatched']
            && $verification['digestMatched'];

        $orphanCleanup = ($verified || ! $verificationAttempted)
            ? ['attempted' => false, 'deleted' => false]
            : $this->deleteOrphanArtifact($uploads, $storageId, $projectId);

        return [
            'projectId' => $projectId,
            'storageId' => $storageId,
            'manifest' => $manifest,
            'bytes' => strlen($artifact),
            'verified' => $verified,
            'verification' => $verification,
            'orphanCleanup' => $orphanCleanup,
        ];
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function restore(array $input): array
    {
        $uploads = $this->resolveUploads();
        $projectId = (string) ($input['projectId'] ?? '');
        $storageId = is_string($input['storageId'] ?? null) ? $input['storageId'] : '';
        if ($storageId === '') {
            throw new RuntimeException(
                "restore() requires the storageId that archive() minted and returned (project \"{$projectId}\"). There is no id to derive from a project id \u{2014} persist the one archive() gave you.",
            );
        }

        $artifact = $this->downloadArtifact($uploads, $storageId);
        if ($artifact === null) {
            throw new RuntimeException("No project archive found at \"{$storageId}\" (restoring into project \"{$projectId}\").");
        }

        $validated = self::validateArtifact($artifact, $storageId, $this->maxArtifactBytes, $this->maxUncompressedBytes);
        $parts = [];
        foreach ($validated['parts'] as $part) {
            $restored = [
                'path' => $part['path'],
                'content' => $part['content'],
                'mode' => $part['mode'],
            ];
            if (isset($part['kind'])) {
                $restored['kind'] = $part['kind'];
            }
            if (isset($part['meta'])) {
                $restored['meta'] = $part['meta'];
            }
            $parts[] = $restored;
        }

        return [
            'projectId' => $projectId,
            'manifest' => $validated['manifest'],
            'parts' => $parts,
        ];
    }

    /** @return array<string,mixed>|null */
    public function status(string $storageId): ?array
    {
        $uploads = $this->resolveUploads();
        $artifact = $this->downloadArtifact($uploads, $storageId);
        if ($artifact === null) {
            return null;
        }
        $validated = self::validateArtifact($artifact, $storageId, $this->maxArtifactBytes, $this->maxUncompressedBytes);
        $manifest = $validated['manifest'];

        return [
            'projectId' => $manifest['projectId'],
            'storageId' => $storageId,
            'archivedAt' => $manifest['createdAt'],
            'bytes' => strlen($artifact),
            'manifest' => $manifest,
        ];
    }

    public function remove(string $storageId): void
    {
        if ($storageId === '') {
            throw new RuntimeException('remove() requires the storageId that archive() minted and returned. Refusing to call deleteFile() with an empty id.');
        }
        $uploads = $this->resolveUploads();
        if (! method_exists($uploads, 'deleteFile')) {
            throw new RuntimeException('The bonded uploads provider does not implement deleteFile().');
        }
        $uploads->deleteFile($storageId);
    }

    /**
     * @param  list<array{path:string,content:string,mode:int,kind?:string,meta?:array<string,string>}>  $parts
     * @param  array{formatVersion:int,projectId:string,createdAt:string,count:int,bytes:int,metadata?:array<string,string>}  $header
     */
    public static function partsDigest(array $parts, array $header): string
    {
        $sorted = self::sortByPath($parts);
        $ctx = hash_init('sha256');
        foreach ($sorted as $part) {
            hash_update($ctx, $part['path']);
            hash_update($ctx, "\0");
            hash_update($ctx, decoct($part['mode']));
            hash_update($ctx, "\0");
            hash_update($ctx, (string) strlen($part['content']));
            hash_update($ctx, "\0");
            hash_update($ctx, $part['content']);
            hash_update($ctx, "\0");
        }

        $entries = self::entriesIndexOf($sorted);
        $indexRows = [];
        foreach ($entries as $entry) {
            $metaPairs = null;
            if (isset($entry['meta'])) {
                $keys = array_keys($entry['meta']);
                sort($keys, SORT_STRING);
                $metaPairs = array_map(static fn (string $k): array => [$k, $entry['meta'][$k]], $keys);
            }
            $indexRows[] = [$entry['path'], $entry['bytes'], $entry['kind'] ?? null, $metaPairs];
        }
        $index = json_encode($indexRows, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        hash_update($ctx, self::INDEX_DIGEST_MARKER);
        hash_update($ctx, (string) strlen($index));
        hash_update($ctx, "\0");
        hash_update($ctx, $index);

        $metadataPairs = null;
        if (isset($header['metadata'])) {
            $keys = array_keys($header['metadata']);
            sort($keys, SORT_STRING);
            $metadataPairs = array_map(static fn (string $k): array => [$k, $header['metadata'][$k]], $keys);
        }
        $headerJson = json_encode([
            $header['formatVersion'],
            $header['projectId'],
            $header['createdAt'],
            $header['count'],
            $header['bytes'],
            $metadataPairs,
        ], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        hash_update($ctx, self::HEADER_DIGEST_MARKER);
        hash_update($ctx, (string) strlen($headerJson));
        hash_update($ctx, "\0");
        hash_update($ctx, $headerJson);

        return hash_final($ctx);
    }

    /**
     * @param  list<array{path:string,content:string,mode?:int,mtime?:int,type?:string}>  $entries
     */
    public static function createTar(array $entries): string
    {
        $seen = [];
        $blocks = [];
        foreach ($entries as $entry) {
            $type = $entry['type'] ?? 'file';
            $path = $type === 'directory' ? rtrim($entry['path'], '/') : $entry['path'];
            self::assertSafePath($path, 'tar entry path');

            $key = self::pathCollisionKey($path);
            if (isset($seen[$key])) {
                throw new RuntimeException(
                    'Duplicate tar entry path "'.self::describePath($path).'": it collides with "'.self::describePath($seen[$key]).'" after Unicode/case normalisation, so restoring both would overwrite one with the other.',
                );
            }
            $seen[$key] = $path;
            $blocks[] = self::buildHeader($entry, $path);
            if ($type === 'directory') {
                continue;
            }
            $content = $entry['content'];
            $len = strlen($content);
            if ($len > 0) {
                $blocks[] = $content;
                $rem = $len % self::BLOCK_SIZE;
                if ($rem !== 0) {
                    $blocks[] = str_repeat("\0", self::BLOCK_SIZE - $rem);
                }
            }
        }
        $blocks[] = str_repeat("\0", self::BLOCK_SIZE * 2);

        return implode('', $blocks);
    }

    /** @return list<array{path:string,content:string,mode:int,mtime:int,type:string}> */
    public static function parseTar(string $data, int $maxUncompressedBytes = self::DEFAULT_MAX_UNCOMPRESSED_BYTES): array
    {
        if ($maxUncompressedBytes <= 0) {
            throw new RuntimeException("Invalid maxUncompressedBytes: {$maxUncompressedBytes} (expected a positive number of bytes).");
        }
        $len = strlen($data);
        if ($len === 0) {
            throw new RuntimeException('Corrupt tar archive: the archive is empty (0 bytes).');
        }
        if ($len % self::BLOCK_SIZE !== 0) {
            throw new RuntimeException("Corrupt tar archive: length {$len} is not a multiple of ".self::BLOCK_SIZE.' bytes.');
        }
        if ($len > $maxUncompressedBytes) {
            throw new RuntimeException("Tar archive is too large: {$len} bytes exceeds the {$maxUncompressedBytes}-byte maxUncompressedBytes cap.");
        }

        $entries = [];
        $seen = [];
        $offset = 0;
        $totalContentBytes = 0;
        $sawEnd = false;

        while ($offset + self::BLOCK_SIZE <= $len) {
            $header = substr($data, $offset, self::BLOCK_SIZE);
            if ($header === str_repeat("\0", self::BLOCK_SIZE)) {
                $sawEnd = true;
                break;
            }

            $blockIndex = intdiv($offset, self::BLOCK_SIZE);
            $storedChecksum = self::readOctal($header, self::CHECKSUM_OFFSET, self::CHECKSUM_SIZE, 'chksum');
            ['unsigned' => $unsigned, 'signed' => $signed] = self::computeChecksums($header);
            if ($storedChecksum !== $unsigned && $storedChecksum !== $signed) {
                throw new RuntimeException("Corrupt tar archive: header checksum mismatch at block {$blockIndex} \u{2014} the archive has been truncated, corrupted, or tampered with.");
            }
            if (substr($header, 257, 5) !== 'ustar') {
                throw new RuntimeException("Unsupported tar archive at block {$blockIndex}: the \"ustar\" magic is missing.");
            }
            $typeByte = ord($header[156]);
            $typeflag = $typeByte === 0 ? '0' : chr($typeByte);
            if ($typeflag !== '0' && $typeflag !== '5') {
                throw new RuntimeException("Unsupported tar entry type at block {$blockIndex}: only regular files (\"0\") and directories (\"5\") are supported.");
            }

            $name = self::readString($header, 0, self::NAME_SIZE);
            $prefix = self::readString($header, 345, self::PREFIX_SIZE);
            $rawPath = $prefix === '' ? $name : "{$prefix}/{$name}";
            $path = $typeflag === '5' ? rtrim($rawPath, '/') : $rawPath;
            self::assertSafePath($path, 'tar entry path');

            $key = self::pathCollisionKey($path);
            if (isset($seen[$key])) {
                throw new RuntimeException(
                    'Duplicate tar entry path "'.self::describePath($path).'": it collides with "'.self::describePath($seen[$key]).'" after Unicode/case normalisation, so restoring both would overwrite one with the other.',
                );
            }
            $seen[$key] = $path;

            $mode = self::readOctal($header, 100, 8, 'mode') & self::MODE_MASK;
            $size = self::readOctal($header, 124, 12, 'size');
            $mtime = self::readOctal($header, 136, 12, 'mtime');
            $offset += self::BLOCK_SIZE;

            if ($typeflag === '5') {
                if ($size !== 0) {
                    throw new RuntimeException("Corrupt tar archive: directory entry at block {$blockIndex} has non-zero size.");
                }
                $entries[] = ['path' => $path, 'content' => '', 'mode' => $mode, 'mtime' => $mtime, 'type' => 'directory'];

                continue;
            }

            $totalContentBytes += $size;
            if ($totalContentBytes > $maxUncompressedBytes) {
                throw new RuntimeException("Tar archive content exceeds the {$maxUncompressedBytes}-byte maxUncompressedBytes cap.");
            }
            $padded = (int) (ceil($size / self::BLOCK_SIZE) * self::BLOCK_SIZE);
            if ($offset + $padded > $len) {
                throw new RuntimeException("Corrupt tar archive: truncated content for entry at block {$blockIndex}.");
            }
            $content = substr($data, $offset, $size);
            $offset += $padded;
            $entries[] = ['path' => $path, 'content' => $content, 'mode' => $mode, 'mtime' => $mtime, 'type' => 'file'];
        }

        if (! $sawEnd) {
            throw new RuntimeException('Corrupt tar archive: missing end-of-archive zero blocks.');
        }

        return $entries;
    }

    public static function gzipBytes(string $data): string
    {
        $out = gzencode($data);
        if ($out === false) {
            throw new RuntimeException('Failed to gzip archive bytes.');
        }

        return $out;
    }

    public static function gunzipBytes(string $data, int $maxUncompressedBytes = self::DEFAULT_MAX_UNCOMPRESSED_BYTES): string
    {
        $ctx = inflate_init(ZLIB_ENCODING_GZIP);
        if ($ctx === false) {
            throw new RuntimeException('Failed to initialize gzip decoder.');
        }
        $chunks = [];
        $total = 0;
        $len = strlen($data);
        for ($pos = 0; $pos < $len; $pos += 65536) {
            $slice = substr($data, $pos, 65536);
            $out = @inflate_add($ctx, $slice, ($pos + 65536 >= $len) ? ZLIB_FINISH : ZLIB_NO_FLUSH);
            if ($out === false) {
                throw new RuntimeException('Corrupt gzip archive: failed to decompress.');
            }
            $total += strlen($out);
            if ($total > $maxUncompressedBytes) {
                throw new RuntimeException("Gzip archive exceeds the {$maxUncompressedBytes}-byte maxUncompressedBytes cap.");
            }
            $chunks[] = $out;
        }
        if (inflate_get_status($ctx) !== ZLIB_STREAM_END) {
            throw new RuntimeException('Corrupt gzip archive: truncated stream.');
        }

        return implode('', $chunks);
    }

    /**
     * @param  array{artifact:string,sha256:string,parts:int,storageId:string,maxArtifactBytes?:int,maxUncompressedBytes?:int}  $input
     * @return array{downloaded:bool,checksumMatched:bool,manifestParsed:bool,entriesMatched:bool,digestMatched:bool,error?:string}
     */
    public static function verifyArtifactBytes(array $input): array
    {
        $artifact = $input['artifact'];
        $sha256 = $input['sha256'];
        $expectedParts = $input['parts'];
        $storageId = $input['storageId'];
        $maxArtifactBytes = $input['maxArtifactBytes'] ?? self::DEFAULT_MAX_ARTIFACT_BYTES;
        $maxUncompressedBytes = $input['maxUncompressedBytes'] ?? self::DEFAULT_MAX_UNCOMPRESSED_BYTES;

        $verification = [
            'downloaded' => true,
            'checksumMatched' => false,
            'manifestParsed' => false,
            'entriesMatched' => false,
            'digestMatched' => false,
        ];

        try {
            $downloadedSha256 = hash('sha256', $artifact);
            if ($downloadedSha256 !== $sha256) {
                $verification['error'] = "Checksum mismatch reading back \"{$storageId}\": uploaded sha256 {$sha256}, storage returned {$downloadedSha256} (".strlen($artifact).' bytes). The stored artifact is corrupt.';

                return $verification;
            }
            $verification['checksumMatched'] = true;

            $tarEntries = self::unpackArtifact($artifact, $storageId, $maxArtifactBytes, $maxUncompressedBytes);
            $manifest = self::manifestFrom($tarEntries, $storageId);
            $verification['manifestParsed'] = true;

            $parts = self::collectParts($tarEntries, $storageId);
            if (count($parts) !== $manifest['parts']['count'] || count($parts) !== $expectedParts) {
                $verification['error'] = "Part count mismatch in \"{$storageId}\": archived {$expectedParts}, manifest declares {$manifest['parts']['count']}, artifact contains ".count($parts).'.';

                return $verification;
            }
            $verification['entriesMatched'] = true;

            $actualBytes = self::totalBytes($parts);
            if ($actualBytes !== $manifest['parts']['bytes']) {
                $verification['error'] = "Part byte total mismatch in \"{$storageId}\": manifest declares {$manifest['parts']['bytes']} bytes, the unpacked artifact holds {$actualBytes}. The artifact does not contain what it claims to.";

                return $verification;
            }

            $labelled = self::reconcileParts($parts, $manifest, $storageId);
            $actualDigest = self::partsDigest($labelled, self::headerOf($manifest));
            if ($actualDigest !== $manifest['parts']['sha256']) {
                $verification['error'] = "Parts digest mismatch in \"{$storageId}\": manifest declares {$manifest['parts']['sha256']}, the unpacked artifact digests to {$actualDigest}. Either the parts were re-packed or corrupted, or the manifest RELABELLED one (its kind/meta/bytes) \u{2014} the digest covers the part bytes AND the index the caller routes on, so this artifact is NOT the project as archived.";

                return $verification;
            }
            $verification['digestMatched'] = true;
        } catch (Throwable $error) {
            $verification['error'] = "Verification of \"{$storageId}\" failed: ".$error->getMessage();
        }

        return $verification;
    }

    /**
     * @return array{manifest:array{formatVersion:int,projectId:string,createdAt:string,parts:array{count:int,bytes:int,sha256:string},entries:list<array{path:string,bytes:int,kind?:string,meta?:array<string,string>}>,metadata?:array<string,string>},parts:list<array{path:string,content:string,mode:int,kind?:string,meta?:array<string,string>}>}
     */
    public static function validateArtifact(string $artifact, string $storageId, int $maxArtifactBytes, int $maxUncompressedBytes): array
    {
        $tarEntries = self::unpackArtifact($artifact, $storageId, $maxArtifactBytes, $maxUncompressedBytes);
        $manifest = self::manifestFrom($tarEntries, $storageId);
        $parts = self::collectParts($tarEntries, $storageId);

        if (count($parts) !== $manifest['parts']['count']) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" is incomplete: its manifest declares {$manifest['parts']['count']} part(s), the artifact holds ".count($parts).'. Refusing to restore half a project.',
            );
        }
        $restoredBytes = self::totalBytes($parts);
        if ($restoredBytes !== $manifest['parts']['bytes']) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" is truncated or tampered: its manifest declares {$manifest['parts']['bytes']} part byte(s), the artifact holds {$restoredBytes}.",
            );
        }

        $reconciled = self::reconcileParts($parts, $manifest, $storageId);
        $restoredDigest = self::partsDigest($reconciled, self::headerOf($manifest));
        if ($restoredDigest !== $manifest['parts']['sha256']) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" failed its parts digest check: the manifest declares {$manifest['parts']['sha256']}, the unpacked parts digest to {$restoredDigest}. Either the artifact was re-packed or corrupted, or its manifest RELABELLED a part (kind/meta/bytes) or re-wrote its header (projectId/createdAt/metadata) \u{2014} refusing to trust it either way.",
            );
        }

        return ['manifest' => $manifest, 'parts' => $reconciled];
    }

    /** @return list<string> */
    public static function segmentsOf(string $path): array
    {
        $parts = preg_split('/[\/\\\\]/', $path);

        return $parts === false ? [$path] : $parts;
    }

    /** @return array{path:string,segments:list<string>,changed:bool,rawSegments:list<string>} */
    public static function normalizePartPath(string $path): array
    {
        $rawSegments = self::segmentsOf($path);
        $segments = [];
        foreach ($rawSegments as $segment) {
            $trimmed = trim($segment);
            if ($trimmed !== '') {
                $segments[] = $trimmed;
            }
        }
        $normalized = implode('/', $segments);

        return [
            'path' => $normalized,
            'segments' => $segments,
            'changed' => $normalized !== $path,
            'rawSegments' => $rawSegments,
        ];
    }

    public static function pathCollisionKey(string $path): string
    {
        $norm = self::normalizePartPath($path)['path'];
        $nfc = Normalizer::normalize($norm, Normalizer::FORM_C);

        return mb_strtolower(is_string($nfc) ? $nfc : $norm, 'UTF-8');
    }

    public static function describePath(string $path): string
    {
        $escaped = '';
        $truncated = false;
        $chars = preg_split('//u', $path, -1, PREG_SPLIT_NO_EMPTY);
        if ($chars === false) {
            $chars = str_split($path);
        }
        foreach ($chars as $ch) {
            $code = mb_ord($ch, 'UTF-8');
            $rendered = ($code < 0x20 || $code === 0x7F)
                ? '\\x'.str_pad(dechex($code), 2, '0', STR_PAD_LEFT)
                : $ch;
            if (strlen($escaped) + strlen($rendered) > self::MAX_DESCRIBED_PATH_LENGTH) {
                $truncated = true;
                break;
            }
            $escaped .= $rendered;
        }

        return $truncated ? "{$escaped}..." : $escaped;
    }

    public static function assertSafePartPath(string $path): void
    {
        self::assertSafePath($path, 'part path');
    }

    private static function assertSafePath(string $path, string $label): void
    {
        if ($path === '') {
            throw new RuntimeException("Invalid {$label}: the path is empty.");
        }
        if (str_contains($path, "\0")) {
            throw new RuntimeException("Invalid {$label} \"".self::describePath($path).'": paths must not contain NUL bytes.');
        }
        if (str_starts_with($path, '/') || str_starts_with($path, '\\')) {
            throw new RuntimeException("Unsafe {$label} \"".self::describePath($path).'": absolute paths are rejected.');
        }
        if (preg_match('/^[a-zA-Z]:[\/\\\\]?/', $path) === 1) {
            throw new RuntimeException("Unsafe {$label} \"".self::describePath($path).'": drive-qualified paths are rejected.');
        }

        $model = self::normalizePartPath($path);
        $segments = $model['rawSegments'];
        $allDotOrEmpty = true;
        foreach ($segments as $s) {
            if ($s !== '.' && $s !== '') {
                $allDotOrEmpty = false;
                break;
            }
        }
        if ($allDotOrEmpty) {
            throw new RuntimeException("Invalid {$label} \"".self::describePath($path).'": the path names no file (it is "." or empty).');
        }
        foreach ($segments as $segment) {
            if ($segment === '..') {
                throw new RuntimeException("Unsafe {$label} \"".self::describePath($path).'": paths containing a ".." segment are rejected (path traversal).');
            }
        }
        foreach ($segments as $segment) {
            if ($segment === '.') {
                throw new RuntimeException("Unsafe {$label} \"".self::describePath($path).'": paths containing a "." segment are rejected (ambiguous on restore).');
            }
            if ($segment === '') {
                throw new RuntimeException("Unsafe {$label} \"".self::describePath($path).'": paths containing an empty segment are rejected (ambiguous on restore).');
            }
        }
        foreach ($segments as $segment) {
            if ($segment !== trim($segment)) {
                throw new RuntimeException(
                    "Unsafe {$label} \"".self::describePath($path).'": the segment "'.self::describePath($segment).'" is padded with whitespace, which is rejected. Windows and macOS strip a trailing space, so ".env " IS ".env" there — a padded segment is a different string to a matching rule and the same file to the filesystem.',
                );
            }
        }
        if (str_contains($path, '\\')) {
            throw new RuntimeException(
                "Unsafe {$label} \"".self::describePath($path).'": paths must use "/" as their separator, and this one contains a backslash. It is REJECTED rather than folded to "'.self::describePath($model['path']).'", because the path you send and the path the manifest records must be identical. (A "\\" that some rules read as a separator and others as an ordinary character is how "config\\.env" was archived past the secrets refusal.)',
            );
        }
        if ($model['changed']) {
            throw new RuntimeException(
                "Unsafe {$label} \"".self::describePath($path).'": it is not canonical — it normalises to "'.self::describePath($model['path']).'". A path is REJECTED rather than rewritten, so the caller\'s path and the stored path are always the same string.',
            );
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @return list<array{path:string,content:string,mode:int,kind?:string,meta?:array<string,string>}>
     */
    private function normalizeParts(array $input, string $projectId): array
    {
        /** @var list<array<string,mixed>> $rawParts */
        $rawParts = is_array($input['parts'] ?? null) ? array_values(array_filter($input['parts'], 'is_array')) : [];
        $parts = self::sortByPath($rawParts);
        $minParts = array_key_exists('minParts', $input) ? $input['minParts'] : ($this->allowEmpty ? 0 : 1);

        if (! is_int($minParts) || $minParts < 0) {
            throw new RuntimeException("Refusing to archive project \"{$projectId}\": minParts must be a non-negative integer, received ".(is_scalar($minParts) ? (string) $minParts : gettype($minParts)).'.');
        }
        if ($minParts === 0 && ! $this->allowEmpty) {
            throw new RuntimeException("Refusing to archive project \"{$projectId}\": minParts: 0 asks for an archive of nothing, which requires createProjectArchiveProvider({ allowEmpty: true }).");
        }
        if ($parts === [] && ! $this->allowEmpty) {
            throw new RuntimeException(
                "Refusing to archive project \"{$projectId}\": the part set is EMPTY. An empty archive round-trips and verifies perfectly while proving nothing, so a workspace walk that silently returned [] would look like a good backup. Fix the walk, or configure the provider with allowEmpty: true if an empty project is expected.",
            );
        }
        if (count($parts) < $minParts) {
            throw new RuntimeException(
                "Refusing to archive project \"{$projectId}\": the part set holds ".count($parts)." part(s), fewer than the required minimum of {$minParts}. A partial workspace walk is not an archive.",
            );
        }

        $normalized = [];
        $seen = [];
        foreach ($parts as $part) {
            $path = (string) ($part['path'] ?? '');
            try {
                self::assertSafePartPath($path);
            } catch (Throwable $error) {
                throw new RuntimeException("Refusing to archive project \"{$projectId}\": unsafe part path \u{2014} ".$error->getMessage(), 0, $error);
            }
            $key = self::pathCollisionKey($path);
            if (isset($seen[$key])) {
                throw new RuntimeException(
                    "Refusing to archive project \"{$projectId}\": part paths \"{$seen[$key]}\" and \"{$path}\" collide \u{2014} they normalise to the same file and one would overwrite the other on restore.",
                );
            }
            $seen[$key] = $path;
            $mode = (is_int($part['mode'] ?? null) ? $part['mode'] : self::DEFAULT_FILE_MODE) & self::MODE_MASK;
            $entry = [
                'path' => $path,
                'content' => (string) ($part['content'] ?? ''),
                'mode' => $mode,
            ];
            if (is_string($part['kind'] ?? null)) {
                $entry['kind'] = $part['kind'];
            }
            if (is_array($part['meta'] ?? null)) {
                $meta = [];
                foreach ($part['meta'] as $k => $v) {
                    $meta[(string) $k] = (string) $v;
                }
                $entry['meta'] = $meta;
            }
            $normalized[] = $entry;
        }

        $present = array_fill_keys(array_map(static fn (array $p): string => $p['path'], $normalized), true);
        $required = is_array($input['requiredPaths'] ?? null) ? $input['requiredPaths'] : [];
        $missing = [];
        foreach ($required as $reqPath) {
            $rp = (string) $reqPath;
            if (! isset($present[$rp])) {
                $missing[] = $rp;
            }
        }
        if ($missing !== []) {
            throw new RuntimeException("Refusing to archive project \"{$projectId}\": required path(s) missing from the part set: ".implode(', ', $missing).'. A project without them is not restorable.');
        }

        $partBytes = self::totalBytes($normalized);
        if ($partBytes > $this->maxUncompressedBytes) {
            throw new RuntimeException(
                "Refusing to archive project \"{$projectId}\": {$partBytes} bytes of parts exceed the maxUncompressedBytes cap of {$this->maxUncompressedBytes} bytes. Archive fewer parts (git already knows which files are disposable) or raise the cap.",
            );
        }

        return $normalized;
    }

    private function resolveUploads(): object
    {
        if ($this->uploads !== null) {
            return $this->uploads;
        }
        $bonded = $this->bonds?->get('uploads');
        if (is_object($bonded)) {
            return $bonded;
        }
        throw new RuntimeException('No uploads provider bonded.');
    }

    private function uploadArtifact(object $uploads, string $projectId, string $artifact): string
    {
        if (! method_exists($uploads, 'upload')) {
            throw new RuntimeException('The bonded uploads provider does not implement upload().');
        }
        $stream = fopen('php://temp', 'r+b');
        if ($stream === false) {
            throw new RuntimeException('Could not allocate memory stream for archive upload.');
        }
        try {
            fwrite($stream, $artifact);
            rewind($stream);
            $file = $uploads->upload('archive', $stream, [
                'filename' => "{$projectId}.tar.gz",
                'encoding' => 'binary',
                'mimeType' => 'application/gzip',
            ]);
        } catch (Throwable $error) {
            throw new RuntimeException("Failed to upload the project archive for \"{$projectId}\": ".$error->getMessage(), 0, $error);
        } finally {
            fclose($stream);
        }

        $id = is_array($file) && is_string($file['id'] ?? null) ? $file['id'] : '';
        if ($id === '') {
            throw new RuntimeException(
                "The bonded uploads provider returned no id for the project archive of \"{$projectId}\", so the artifact cannot be located, verified, restored, or deleted.",
            );
        }

        return $id;
    }

    private function downloadArtifact(object $uploads, string $storageId): ?string
    {
        if (! method_exists($uploads, 'getFile')) {
            throw new RuntimeException(
                "The bonded uploads provider does not implement getFile(), so project archive \"{$storageId}\" cannot be read back. Bond an uploads provider that supports reads (e.g. @molecule/api-uploads-s3 or @molecule/api-uploads-filesystem).",
            );
        }
        $stream = $uploads->getFile($storageId);
        if ($stream === null) {
            return null;
        }
        if (is_string($stream)) {
            if (strlen($stream) > $this->maxArtifactBytes) {
                throw new RuntimeException("Project archive \"{$storageId}\" exceeds the maxArtifactBytes cap of {$this->maxArtifactBytes} bytes.");
            }

            return $stream;
        }
        if (is_resource($stream)) {
            $chunks = [];
            $size = 0;
            try {
                while (! feof($stream)) {
                    $chunk = fread($stream, 65536);
                    if ($chunk === false || $chunk === '') {
                        break;
                    }
                    $len = strlen($chunk);
                    if ($size + $len > $this->maxArtifactBytes) {
                        throw new RuntimeException(
                            "Project archive \"{$storageId}\" exceeds the maxArtifactBytes cap of {$this->maxArtifactBytes} bytes: the read was ABORTED after {$size} byte(s), when the next chunk of {$len} byte(s) would have crossed the cap, so the artifact was never fully buffered. Raise maxArtifactBytes if this artifact is legitimately that large.",
                        );
                    }
                    $size += $len;
                    $chunks[] = $chunk;
                }
            } finally {
                fclose($stream);
            }

            return implode('', $chunks);
        }

        return null;
    }

    /** @return array{attempted:bool,deleted:bool,error?:string} */
    private function deleteOrphanArtifact(object $uploads, string $storageId, string $projectId): array
    {
        try {
            if (! method_exists($uploads, 'deleteFile')) {
                throw new RuntimeException('Uploads provider does not implement deleteFile().');
            }
            $uploads->deleteFile($storageId);
            $this->bonds?->getLogger()->debug(
                'project-archive: deleted the unverified archive artifact rather than leaving it orphaned',
                ['projectId' => $projectId, 'storageId' => $storageId],
            );

            return ['attempted' => true, 'deleted' => true];
        } catch (Throwable $error) {
            $this->bonds?->getLogger()->warn(
                "project-archive: could not delete the unverified archive artifact \u{2014} it is now an orphan in the bucket and must be removed by its storage id",
                ['projectId' => $projectId, 'storageId' => $storageId, 'error' => $error->getMessage()],
            );

            return ['attempted' => true, 'deleted' => false, 'error' => $error->getMessage()];
        }
    }

    /**
     * @param  list<array{path:string,content:string,mode:int,kind?:string,meta?:array<string,string>}>  $parts
     * @return list<array{path:string,bytes:int,kind?:string,meta?:array<string,string>}>
     */
    private static function entriesIndexOf(array $parts): array
    {
        $entries = [];
        foreach (self::sortByPath($parts) as $part) {
            $entry = ['path' => $part['path'], 'bytes' => strlen($part['content'])];
            if (isset($part['kind'])) {
                $entry['kind'] = $part['kind'];
            }
            if (isset($part['meta'])) {
                $entry['meta'] = $part['meta'];
            }
            $entries[] = $entry;
        }

        return $entries;
    }

    /**
     * @param  array{formatVersion:int,projectId:string,createdAt:string,parts:array{count:int,bytes:int,sha256:string},metadata?:array<string,string>}  $manifest
     * @return array{formatVersion:int,projectId:string,createdAt:string,count:int,bytes:int,metadata?:array<string,string>}
     */
    private static function headerOf(array $manifest): array
    {
        $header = [
            'formatVersion' => $manifest['formatVersion'],
            'projectId' => $manifest['projectId'],
            'createdAt' => $manifest['createdAt'],
            'count' => $manifest['parts']['count'],
            'bytes' => $manifest['parts']['bytes'],
        ];
        if (isset($manifest['metadata'])) {
            $header['metadata'] = $manifest['metadata'];
        }

        return $header;
    }

    /**
     * @template T of array<string,mixed>
     *
     * @param  list<T>  $items
     * @return list<T>
     */
    private static function sortByPath(array $items): array
    {
        usort($items, static fn (array $a, array $b): int => strcmp((string) ($a['path'] ?? ''), (string) ($b['path'] ?? '')));

        return $items;
    }

    /** @param list<array{content:string}> $parts */
    private static function totalBytes(array $parts): int
    {
        $total = 0;
        foreach ($parts as $p) {
            $total += strlen($p['content']);
        }

        return $total;
    }

    /** @return array{downloaded:bool,checksumMatched:bool,manifestParsed:bool,entriesMatched:bool,digestMatched:bool,error:string} */
    private static function unverified(string $error): array
    {
        return [
            'downloaded' => false,
            'checksumMatched' => false,
            'manifestParsed' => false,
            'entriesMatched' => false,
            'digestMatched' => false,
            'error' => $error,
        ];
    }

    /** @return list<array{path:string,content:string,mode:int,mtime:int,type:string}> */
    private static function unpackArtifact(string $artifact, string $storageId, int $maxArtifactBytes, int $maxUncompressedBytes): array
    {
        if (strlen($artifact) > $maxArtifactBytes) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" is ".strlen($artifact)." bytes, over the maxArtifactBytes cap of {$maxArtifactBytes} bytes. It was NOT decompressed.",
            );
        }
        $inflated = self::gunzipBytes($artifact, $maxUncompressedBytes);
        if (strlen($inflated) > $maxUncompressedBytes) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" decompresses to ".strlen($inflated)." bytes, over the maxUncompressedBytes cap of {$maxUncompressedBytes} bytes.",
            );
        }
        $entries = self::parseTar($inflated, $maxUncompressedBytes);
        foreach ($entries as $entry) {
            if ($entry['type'] === 'directory') {
                throw new RuntimeException(
                    "Project archive \"{$storageId}\" contains the DIRECTORY member \"".self::describePath($entry['path'])."\". This provider writes no directory members at all, so one is evidence the artifact was re-packed elsewhere \u{2014} and nothing counts, digests, verifies or restores it, while an extractor still creates it. It is REFUSED rather than silently ignored, wherever it sits, \"".self::PART_PREFIX.'" included.',
                );
            }
            if ($entry['path'] !== self::MANIFEST_ENTRY && ! str_starts_with($entry['path'], self::PART_PREFIX)) {
                throw new RuntimeException(
                    "Project archive \"{$storageId}\" contains the member \"".self::describePath($entry['path']).'", which is outside the only two namespaces an artifact may use ("'.self::MANIFEST_ENTRY.'" and "'.self::PART_PREFIX."\"). Nothing counts, digests, verifies, or restores such a member, so it is REFUSED rather than silently ignored \u{2014} this artifact was written or re-packed by something other than this provider.",
                );
            }
        }

        return $entries;
    }

    /**
     * @param  list<array{path:string,content:string,mode:int,mtime:int,type:string}>  $entries
     * @return array{formatVersion:int,projectId:string,createdAt:string,parts:array{count:int,bytes:int,sha256:string},entries:list<array{path:string,bytes:int,kind?:string,meta?:array<string,string>}>,metadata?:array<string,string>}
     */
    private static function manifestFrom(array $entries, string $storageId): array
    {
        foreach ($entries as $entry) {
            if ($entry['path'] === self::MANIFEST_ENTRY) {
                return self::parseManifest($entry['content'], $storageId);
            }
        }
        throw new RuntimeException("Project archive \"{$storageId}\" is missing its ".self::MANIFEST_ENTRY.' entry.');
    }

    /**
     * @return array{formatVersion:int,projectId:string,createdAt:string,parts:array{count:int,bytes:int,sha256:string},entries:list<array{path:string,bytes:int,kind?:string,meta?:array<string,string>}>,metadata?:array<string,string>}
     */
    private static function parseManifest(string $content, string $storageId): array
    {
        try {
            $parsed = json_decode($content, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new RuntimeException("Project archive \"{$storageId}\" has an unreadable ".self::MANIFEST_ENTRY.': it is not valid JSON.');
        }

        if (
            ! is_array($parsed) || array_is_list($parsed)
            || ! is_int($parsed['formatVersion'] ?? null)
            || ! is_string($parsed['projectId'] ?? null)
            || ! is_string($parsed['createdAt'] ?? null)
            || ! is_array($parsed['parts'] ?? null) || array_is_list($parsed['parts'])
            || ! is_int($parsed['parts']['count'] ?? null)
            || ! is_int($parsed['parts']['bytes'] ?? null)
            || ! is_string($parsed['parts']['sha256'] ?? null)
            || ! is_array($parsed['entries'] ?? null) || ! array_is_list($parsed['entries'])
        ) {
            throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.'.');
        }

        if (array_key_exists('metadata', $parsed)) {
            if (! is_array($parsed['metadata']) || ($parsed['metadata'] !== [] && array_is_list($parsed['metadata']))) {
                throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.'.');
            }
            foreach ($parsed['metadata'] as $v) {
                if (! is_string($v)) {
                    throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.'.');
                }
            }
        }

        self::assertNoUndeclaredKeys($parsed, self::MANIFEST_KEYS, self::MANIFEST_ENTRY, $storageId);
        self::assertNoUndeclaredKeys($parsed['parts'], self::MANIFEST_PARTS_KEYS, self::MANIFEST_ENTRY.' "parts"', $storageId);

        $entries = [];
        foreach ($parsed['entries'] as $rowIdx => $row) {
            if (
                ! is_array($row) || array_is_list($row)
                || ! is_string($row['path'] ?? null)
                || ! is_int($row['bytes'] ?? null)
                || (array_key_exists('kind', $row) && ! is_string($row['kind']))
            ) {
                throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.": index row {$rowIdx} is not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
            }
            if (array_key_exists('meta', $row)) {
                if (! is_array($row['meta']) || ($row['meta'] !== [] && array_is_list($row['meta']))) {
                    throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.": index row {$rowIdx} is not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
                }
                foreach ($row['meta'] as $mv) {
                    if (! is_string($mv)) {
                        throw new RuntimeException("Project archive \"{$storageId}\" has a malformed ".self::MANIFEST_ENTRY.": index row {$rowIdx} is not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.");
                    }
                }
            }
            self::assertNoUndeclaredKeys($row, self::MANIFEST_ENTRY_KEYS, self::MANIFEST_ENTRY." index row {$rowIdx}", $storageId);
            $cleanRow = ['path' => $row['path'], 'bytes' => $row['bytes']];
            if (isset($row['kind'])) {
                $cleanRow['kind'] = $row['kind'];
            }
            if (isset($row['meta'])) {
                /** @var array<string,string> $metaMap */
                $metaMap = $row['meta'];
                $cleanRow['meta'] = $metaMap;
            }
            $entries[] = $cleanRow;
        }

        if ($parsed['formatVersion'] > ProjectArchive::ARCHIVE_FORMAT_VERSION) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" uses format version {$parsed['formatVersion']}, but this provider understands at most version ".ProjectArchive::ARCHIVE_FORMAT_VERSION.'. Upgrade @molecule/api-project-archive-object-storage.',
            );
        }
        if ($parsed['formatVersion'] < self::MIN_READABLE_FORMAT_VERSION) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" uses format version {$parsed['formatVersion']}, which this provider cannot read (the oldest readable layout is version ".self::MIN_READABLE_FORMAT_VERSION.').',
            );
        }

        $out = [
            'formatVersion' => $parsed['formatVersion'],
            'projectId' => $parsed['projectId'],
            'createdAt' => $parsed['createdAt'],
            'parts' => [
                'count' => $parsed['parts']['count'],
                'bytes' => $parsed['parts']['bytes'],
                'sha256' => $parsed['parts']['sha256'],
            ],
            'entries' => $entries,
        ];
        if (isset($parsed['metadata'])) {
            /** @var array<string,string> $metadataMap */
            $metadataMap = $parsed['metadata'];
            $out['metadata'] = $metadataMap;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $value
     * @param  list<string>  $allowed
     */
    private static function assertNoUndeclaredKeys(array $value, array $allowed, string $what, string $storageId): void
    {
        $undeclared = array_values(array_diff(array_keys($value), $allowed));
        if ($undeclared === []) {
            return;
        }
        $bad = implode(', ', array_map(static fn (string $k): string => '"'.self::describePath($k).'"', $undeclared));
        $ok = implode(', ', array_map(static fn (string $k): string => "\"{$k}\"", $allowed));
        throw new RuntimeException(
            "Project archive \"{$storageId}\" has a malformed {$what}: it carries the undeclared key(s) {$bad}. A manifest carries exactly {$ok} \u{2014} anything else sits OUTSIDE manifest.parts.sha256 (which digests a fixed field list) yet still reaches the caller on RestoreResult.manifest, which makes it an unauthenticated instruction to the restore path.",
        );
    }

    /**
     * @param  list<array{path:string,content:string,mode:int,mtime:int,type:string}>  $entries
     * @return list<array{path:string,content:string,mode:int}>
     */
    private static function collectParts(array $entries, string $storageId): array
    {
        $parts = [];
        $seen = [];
        foreach ($entries as $entry) {
            if ($entry['type'] === 'directory' || ! str_starts_with($entry['path'], self::PART_PREFIX)) {
                continue;
            }
            $path = substr($entry['path'], strlen(self::PART_PREFIX));
            try {
                self::assertSafePartPath($path);
            } catch (Throwable $error) {
                throw new RuntimeException("Project archive \"{$storageId}\" contains an unsafe part path: ".$error->getMessage(), 0, $error);
            }
            $key = self::pathCollisionKey($path);
            if (isset($seen[$key])) {
                throw new RuntimeException(
                    "Project archive \"{$storageId}\" contains colliding part paths \"".self::describePath($seen[$key]).'" and "'.self::describePath($path).'": they normalise to the same file and would overwrite each other on restore.',
                );
            }
            $seen[$key] = $path;
            $parts[] = ['path' => $path, 'content' => $entry['content'], 'mode' => $entry['mode'] & self::MODE_MASK];
        }

        return self::sortByPath($parts);
    }

    /**
     * @param  list<array{path:string,content:string,mode:int}>  $parts
     * @param  array{parts:array{count:int,bytes:int,sha256:string},entries:list<array{path:string,bytes:int,kind?:string,meta?:array<string,string>}>}  $manifest
     * @return list<array{path:string,content:string,mode:int,kind?:string,meta?:array<string,string>}>
     */
    private static function reconcileParts(array $parts, array $manifest, string $storageId): array
    {
        if (count($manifest['entries']) !== $manifest['parts']['count']) {
            throw new RuntimeException(
                "Project archive \"{$storageId}\" has an inconsistent ".self::MANIFEST_ENTRY.": it declares {$manifest['parts']['count']} part(s) but indexes ".count($manifest['entries']).'.',
            );
        }
        $index = [];
        foreach ($manifest['entries'] as $entry) {
            if (isset($index[$entry['path']])) {
                throw new RuntimeException("Project archive \"{$storageId}\" indexes the part path \"".self::describePath($entry['path']).'" twice in its '.self::MANIFEST_ENTRY.'.');
            }
            $index[$entry['path']] = $entry;
        }
        $out = [];
        foreach ($parts as $part) {
            if (! isset($index[$part['path']])) {
                throw new RuntimeException("Project archive \"{$storageId}\" contains a part at \"".self::describePath($part['path']).'" that its '.self::MANIFEST_ENTRY.' does not index, so nothing records what it is.');
            }
            $entry = $index[$part['path']];
            if ($entry['bytes'] !== strlen($part['content'])) {
                throw new RuntimeException("Project archive \"{$storageId}\" declares {$entry['bytes']} byte(s) for the part at \"".self::describePath($part['path']).'", the artifact holds '.strlen($part['content']).'.');
            }
            $reconciled = $part;
            if (isset($entry['kind'])) {
                $reconciled['kind'] = $entry['kind'];
            }
            if (isset($entry['meta'])) {
                $reconciled['meta'] = $entry['meta'];
            }
            $out[] = $reconciled;
        }

        return $out;
    }

    /** @param array{path:string,content:string,mode?:int,mtime?:int,type?:string} $entry */
    private static function buildHeader(array $entry, string $path): string
    {
        $isDir = ($entry['type'] ?? 'file') === 'directory';
        $headerPath = $isDir ? "{$path}/" : $path;
        ['name' => $name, 'prefix' => $prefix] = self::splitTarPath($headerPath);
        $header = str_repeat("\0", self::BLOCK_SIZE);

        self::writeString($header, $name, 0, self::NAME_SIZE);
        $mode = ($entry['mode'] ?? ($isDir ? self::DEFAULT_DIRECTORY_MODE : self::DEFAULT_FILE_MODE)) & self::MODE_MASK;
        self::writeOctal($header, $mode, 100, 8);
        self::writeOctal($header, 0, 108, 8);
        self::writeOctal($header, 0, 116, 8);
        self::writeOctal($header, $isDir ? 0 : strlen($entry['content']), 124, 12);
        self::writeOctal($header, $entry['mtime'] ?? 0, 136, 12);
        self::writeString($header, $isDir ? '5' : '0', 156, 1);
        self::writeString($header, "ustar\0", 257, 6);
        self::writeString($header, '00', 263, 2);
        self::writeOctal($header, 0, 329, 8);
        self::writeOctal($header, 0, 337, 8);
        self::writeString($header, $prefix, 345, self::PREFIX_SIZE);

        $header = substr_replace($header, str_repeat(' ', self::CHECKSUM_SIZE), self::CHECKSUM_OFFSET, self::CHECKSUM_SIZE);
        $unsigned = self::computeChecksums($header)['unsigned'];
        $chk = str_pad(decoct($unsigned), 6, '0', STR_PAD_LEFT)."\0 ";
        self::writeString($header, $chk, self::CHECKSUM_OFFSET, self::CHECKSUM_SIZE);

        return $header;
    }

    /** @return array{name:string,prefix:string} */
    private static function splitTarPath(string $path): array
    {
        if (strlen($path) <= self::NAME_SIZE) {
            return ['name' => $path, 'prefix' => ''];
        }
        $parts = self::segmentsOf($path);
        for ($i = 1; $i < count($parts); $i++) {
            $prefix = implode('/', array_slice($parts, 0, $i));
            $name = implode('/', array_slice($parts, $i));
            if (strlen($prefix) <= self::PREFIX_SIZE && strlen($name) <= self::NAME_SIZE) {
                return ['name' => $name, 'prefix' => $prefix];
            }
        }
        throw new RuntimeException(
            'Path "'.self::describePath($path).'" ('.strlen($path).' bytes) cannot be represented in the ustar format: it needs a "/" split with at most '.self::PREFIX_SIZE.' bytes of prefix and '.self::NAME_SIZE.' bytes of name.',
        );
    }

    private static function writeString(string &$header, string $value, int $offset, int $size): void
    {
        if (strlen($value) > $size) {
            throw new RuntimeException('Value "'.self::describePath($value)."\" does not fit in a {$size}-byte tar header field.");
        }
        $header = substr_replace($header, $value, $offset, strlen($value));
    }

    private static function writeOctal(string &$header, int $value, int $offset, int $size): void
    {
        if ($value < 0) {
            throw new RuntimeException("Cannot encode {$value} as a tar octal field.");
        }
        $digits = $size - 1;
        $octal = decoct($value);
        if (strlen($octal) > $digits) {
            throw new RuntimeException("Value {$value} does not fit in a {$digits}-digit octal tar header field.");
        }
        self::writeString($header, str_pad($octal, $digits, '0', STR_PAD_LEFT), $offset, $digits);
    }

    private static function readOctal(string $header, int $offset, int $size, string $field): int
    {
        $raw = substr($header, $offset, $size);
        $trimmed = trim(str_replace("\0", ' ', $raw));
        if ($trimmed === '') {
            return 0;
        }
        if (preg_match('/^[0-7]+$/D', $trimmed) !== 1) {
            throw new RuntimeException("Corrupt tar header: the \"{$field}\" field is not a valid octal numeric field.");
        }

        return (int) octdec($trimmed);
    }

    private static function readString(string $header, int $offset, int $size): string
    {
        $field = substr($header, $offset, $size);
        $end = strpos($field, "\0");

        return $end === false ? $field : substr($field, 0, $end);
    }

    /** @return array{unsigned:int,signed:int} */
    private static function computeChecksums(string $header): array
    {
        $unsigned = 0;
        $signed = 0;
        for ($i = 0; $i < self::BLOCK_SIZE; $i++) {
            $blank = $i >= self::CHECKSUM_OFFSET && $i < self::CHECKSUM_OFFSET + self::CHECKSUM_SIZE;
            $byte = $blank ? 0x20 : ord($header[$i]);
            $unsigned += $byte;
            $signed += $byte > 0x7F ? $byte - 0x100 : $byte;
        }

        return ['unsigned' => $unsigned, 'signed' => $signed];
    }
}
