<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\S3\Exception\S3Exception;
use Aws\S3\S3Client;
use GuzzleHttp\Psr7\Utils;
use Illuminate\Support\Str;
use InvalidArgumentException;
use Molecule\Core\Uploads;
use Molecule\Core\UploadStorage;
use RuntimeException;

final readonly class S3Uploads implements UploadStorage
{
    /** @param array{mode:string,retainDays:float}|null $objectLock */
    public function __construct(public S3Client $client, public string $bucket, private string $keyPrefix = '', private ?array $objectLock = null, private ?string $checksumAlgorithm = null, private ?string $storageClass = null, private ?int $partSizeBytes = null)
    {
        if (strlen($keyPrefix) > 988) {
            throw new InvalidArgumentException('S3 key exceeds 1024 bytes.');
        }
        if ($objectLock) {
            $mode = $objectLock['mode'];
            $days = $objectLock['retainDays'];
            if (! in_array($mode, ['COMPLIANCE', 'GOVERNANCE'], true)) {
                throw new InvalidArgumentException("objectLock.mode must be 'COMPLIANCE' or 'GOVERNANCE' (got $mode).");
            }
            if (! is_finite($days) || $days <= 0) {
                throw new InvalidArgumentException("objectLock.retainDays must be a positive number (got $days).");
            }
            if ($checksumAlgorithm === 'none') {
                throw new InvalidArgumentException("checksumAlgorithm 'none' cannot be combined with objectLock: S3 rejects an Object Lock upload without a checksum.");
            }
        }
    }

    public static function fromEnv(): self
    {
        $host = env('AWS_S3_ENDPOINT', env('AWS_ENDPOINT_URL_S3'));
        $config = ['version' => 'latest', 'region' => env('AWS_S3_REGION', env('AWS_REGION', 'us-east-1')), 'use_path_style_endpoint' => filter_var(env('AWS_S3_FORCE_PATH_STYLE', false), FILTER_VALIDATE_BOOLEAN), 'retries' => 2, 'http' => ['connect_timeout' => ((int) env('AWS_S3_CONNECTION_TIMEOUT_MS', 10000) ?: 10000) / 1000, 'timeout' => ((int) env('AWS_S3_SOCKET_TIMEOUT_MS', 60000) ?: 60000) / 1000]];
        if ($host) {
            $config['endpoint'] = $host;
        }

        return new self(new S3Client($config), env('AWS_S3_BUCKET', env('BUCKET_NAME', '')));
    }

    private function valid(string $id): bool
    {
        return str_starts_with($id, $this->keyPrefix) && preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/D', substr($id, strlen($this->keyPrefix))) === 1;
    }

    public function ping(): void
    {
        $this->client->headBucket(['Bucket' => $this->bucket]);
    }

    /** @return array{id:string,fieldname:string,filename:string,encoding:string,mimetype:string,size:int,uploaded:bool,location:?string} */
    public function upload(string $fieldname, $stream, array $info): array
    {
        Uploads::checkType($info['mimeType'], $info['allowActiveTypes'] ?? false);
        if ($this->bucket === '') {
            throw new RuntimeException('S3 bucket is not set — pass `bucket` to createProvider() (@molecule/api-uploads-s3).');
        }
        $id = $this->keyPrefix.Str::uuid();
        $mimetype = Uploads::truncate($info['mimeType'], 255);
        $params = ['ContentType' => $mimetype, 'ContentDisposition' => 'attachment'];
        if ($this->storageClass) {
            $params['StorageClass'] = $this->storageClass;
        }
        if ($this->checksumAlgorithm && $this->checksumAlgorithm !== 'none') {
            $params['ChecksumAlgorithm'] = $this->checksumAlgorithm;
        }
        if ($this->objectLock) {
            $params['ChecksumAlgorithm'] ??= 'CRC32';
            $params['ObjectLockMode'] = $this->objectLock['mode'];
            $params['ObjectLockRetainUntilDate'] = time() + (int) ceil($this->objectLock['retainDays'] * 86400);
        }
        $options = ['params' => $params];
        if ($this->partSizeBytes) {
            $options['part_size'] = $this->partSizeBytes;
        }
        $body = Utils::streamFor($stream);
        try {
            $result = $this->client->upload($this->bucket, $id, $body, 'private', $options);
            $size = $body->getSize() ?? $body->tell();
        } finally {
            $body->detach();
        }

        return compact('fieldname', 'id', 'size', 'mimetype') + ['uploaded' => true, 'location' => $result['Location'] ?? $result['ObjectURL'] ?? null, 'encoding' => Uploads::truncate($info['encoding'], 1023), 'filename' => Uploads::truncate($info['filename'] ?? '', 1023)];
    }

    public function abortUpload(array $file): void
    {
        $this->deleteFile($file['id']);
    }

    public function deleteFile(string $id): void
    {
        if ($this->valid($id)) {
            $this->client->deleteObject(['Bucket' => $this->bucket, 'Key' => $id]);
        }
    }

    public function getFile(string $id)
    {
        if (! $this->valid($id)) {
            return null;
        }
        try {
            return $this->client->getObject(['Bucket' => $this->bucket, 'Key' => $id])['Body']->detach();
        } catch (S3Exception $e) {
            if ($e->getAwsErrorCode() === 'NoSuchKey') {
                return null;
            }throw $e;
        }
    }

    /** @return array<string,mixed>|null */
    public function headFile(string $id): ?array
    {
        if (! $this->valid($id)) {
            return null;
        }
        try {
            $r = $this->client->headObject(['Bucket' => $this->bucket, 'Key' => $id]);

            return array_filter(['bytes' => $r['ContentLength'] ?? 0, 'etag' => $r['ETag'] ?? null, 'lastModified' => $r['LastModified'] ?? null], static fn ($v) => $v !== null);
        } catch (S3Exception $e) {
            if ($e->getStatusCode() !== 404) {
                throw $e;
            }
            $this->ping();

            return null;
        }
    }

    /** @return array<string,mixed> */
    public function describeBucketProtection(): array
    {
        $bucket = ['Bucket' => $this->bucket];
        $versioning = $this->client->getBucketVersioning($bucket)['Status'] ?? 'off';
        try {
            $c = $this->client->getObjectLockConfiguration($bucket)['ObjectLockConfiguration'];
            $d = $c['Rule']['DefaultRetention'] ?? [];
            $objectLock = array_filter(['enabled' => ($c['ObjectLockEnabled'] ?? null) === 'Enabled', 'mode' => $d['Mode'] ?? null, 'days' => $d['Days'] ?? null, 'years' => $d['Years'] ?? null], static fn ($v) => $v !== null);
        } catch (S3Exception $e) {
            if ($e->getAwsErrorCode() === 'NoSuchBucket' || ($e->getStatusCode() !== 404 && $e->getAwsErrorCode() !== 'ObjectLockConfigurationNotFoundError')) {
                throw $e;
            }
            $objectLock = ['enabled' => false];
        }

        return compact('versioning', 'objectLock') + ['checkedAt' => (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z')];
    }

    /** @param array<string,mixed> $protection
     * @param array{mode:string,minDays:int} $want
     * @return array{ok:bool,reasons:list<string>} */
    public static function bucketProtectionMeets(array $protection, array $want): array
    {
        $reasons = [];
        $version = $protection['versioning'];
        if ($version !== 'Enabled') {
            $reasons[] = "versioning is $version, not Enabled";
        }
        $lock = $protection['objectLock'];
        if (! $lock['enabled']) {
            $reasons[] = 'object lock is not enabled on the bucket';
        } else {
            $mode = $lock['mode'] ?? null;
            if (! $mode) {
                $reasons[] = 'the bucket has no default retention rule';
            } elseif ($want['mode'] === 'COMPLIANCE' && $mode !== 'COMPLIANCE') {
                $reasons[] = "default retention mode is $mode, COMPLIANCE is required";
            }
            $days = ($lock['days'] ?? 0) + 365 * ($lock['years'] ?? 0);
            if ($mode && $days < $want['minDays']) {
                $reasons[] = "default retention is $days days, at least ".$want['minDays'].' are required';
            }
        }

        return ['ok' => ! $reasons, 'reasons' => $reasons];
    }
}
