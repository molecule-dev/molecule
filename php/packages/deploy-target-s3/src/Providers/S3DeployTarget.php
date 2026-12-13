<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\S3\Exception\S3Exception;
use Aws\S3\S3Client;
use DateTimeImmutable;
use DateTimeZone;
use RuntimeException;
use Throwable;

final class S3DeployTarget
{
    private const string ID_RE = '/^[A-Za-z0-9_-]{1,128}$/D';

    private const int MAX_PATH_LENGTH = 800;

    private const string IMMUTABLE = 'public, max-age=31536000, immutable';

    /** @var array<string,string> */
    private const array CONTENT_TYPES = [
        '.html' => 'text/html; charset=utf-8',
        '.htm' => 'text/html; charset=utf-8',
        '.js' => 'text/javascript; charset=utf-8',
        '.mjs' => 'text/javascript; charset=utf-8',
        '.cjs' => 'text/javascript; charset=utf-8',
        '.css' => 'text/css; charset=utf-8',
        '.json' => 'application/json; charset=utf-8',
        '.webmanifest' => 'application/manifest+json',
        '.map' => 'application/json',
        '.xml' => 'application/xml',
        '.rss' => 'application/rss+xml',
        '.atom' => 'application/atom+xml',
        '.txt' => 'text/plain; charset=utf-8',
        '.md' => 'text/markdown; charset=utf-8',
        '.csv' => 'text/csv; charset=utf-8',
        '.svg' => 'image/svg+xml',
        '.png' => 'image/png',
        '.jpg' => 'image/jpeg',
        '.jpeg' => 'image/jpeg',
        '.gif' => 'image/gif',
        '.webp' => 'image/webp',
        '.avif' => 'image/avif',
        '.ico' => 'image/x-icon',
        '.bmp' => 'image/bmp',
        '.woff' => 'font/woff',
        '.woff2' => 'font/woff2',
        '.ttf' => 'font/ttf',
        '.otf' => 'font/otf',
        '.eot' => 'application/vnd.ms-fontobject',
        '.wasm' => 'application/wasm',
        '.mp3' => 'audio/mpeg',
        '.wav' => 'audio/wav',
        '.ogg' => 'audio/ogg',
        '.mp4' => 'video/mp4',
        '.webm' => 'video/webm',
        '.pdf' => 'application/pdf',
        '.zip' => 'application/zip',
    ];

    public readonly string $name;

    public readonly string $hosts;

    /** @var array<string,mixed> */
    private array $config;

    private bool $lazyEnv;

    private ?object $client = null;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [])
    {
        $this->hosts = 'static-files';
        $this->lazyEnv = $config === [];
        if (! $this->lazyEnv) {
            if (! is_string($config['bucket'] ?? null) || $config['bucket'] === '') {
                throw new RuntimeException('createS3DeployTarget: `bucket` is required');
            }
            if (! is_string($config['publicBaseUrl'] ?? null) || $config['publicBaseUrl'] === '') {
                throw new RuntimeException('createS3DeployTarget: `publicBaseUrl` is required');
            }
        }
        $this->config = $config;
        $this->name = is_string($config['name'] ?? null) && $config['name'] !== '' ? $config['name'] : 's3';
        if (isset($config['client']) && is_object($config['client'])) {
            $this->client = $config['client'];
        }
    }

    /** @param array<string,mixed> $config */
    public static function create(array $config): self
    {
        if (! is_string($config['bucket'] ?? null) || $config['bucket'] === '') {
            throw new RuntimeException('createS3DeployTarget: `bucket` is required');
        }
        if (! is_string($config['publicBaseUrl'] ?? null) || $config['publicBaseUrl'] === '') {
            throw new RuntimeException('createS3DeployTarget: `publicBaseUrl` is required');
        }

        return new self($config);
    }

    public static function fromEnv(): self
    {
        return new self;
    }

    public static function contentTypeFor(string $path, ?string $given = null): string
    {
        if ($given !== null && trim($given) !== '') {
            return trim($given);
        }
        $slash = strrpos($path, '/');
        $name = $slash === false ? $path : substr($path, $slash + 1);
        $dot = strrpos($name, '.');
        if ($dot === false || $dot <= 0) {
            return 'application/octet-stream';
        }
        $ext = strtolower(substr($name, $dot));

        return self::CONTENT_TYPES[$ext] ?? 'application/octet-stream';
    }

    public static function invalidSitePath(string $path): ?string
    {
        if (! str_starts_with($path, '/')) {
            return 'must start with "/"';
        }
        if (strlen($path) > self::MAX_PATH_LENGTH) {
            return 'is longer than '.self::MAX_PATH_LENGTH.' characters';
        }
        if (str_ends_with($path, '/')) {
            return 'names a directory, not a file';
        }
        if (str_contains($path, '\\')) {
            return 'contains a backslash';
        }
        if (preg_match('/[\x00-\x1f\x7f]/', $path) === 1) {
            return 'contains a control character';
        }
        foreach (explode('/', substr($path, 1)) as $segment) {
            if ($segment === '' || $segment === '.' || $segment === '..') {
                return 'contains an empty, "." or ".." segment';
            }
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $request
     * @return array<string,mixed>
     */
    public function deploy(array $request): array
    {
        $cfg = $this->resolvedConfig();
        $siteId = is_string($request['siteId'] ?? null) ? $request['siteId'] : '';
        $releaseId = is_string($request['releaseId'] ?? null) ? $request['releaseId'] : '';
        if (preg_match(self::ID_RE, $siteId) !== 1) {
            throw new S3DeployTargetError("Invalid siteId \"{$siteId}\"", 'invalid-request');
        }
        if (preg_match(self::ID_RE, $releaseId) !== 1) {
            throw new S3DeployTargetError("Invalid releaseId \"{$releaseId}\"", 'invalid-request');
        }

        $files = is_array($request['files'] ?? null) ? array_values($request['files']) : [];
        if ($files === []) {
            throw new S3DeployTargetError('A static deploy needs the build output, and none was given', 'invalid-request');
        }

        $seen = [];
        foreach ($files as $file) {
            $path = is_array($file) && is_string($file['path'] ?? null) ? $file['path'] : '';
            $problem = self::invalidSitePath($path);
            if ($problem !== null) {
                throw new S3DeployTargetError("Invalid file path \"{$path}\": {$problem}", 'invalid-request');
            }
            if (isset($seen[$path])) {
                throw new S3DeployTargetError("File \"{$path}\" is listed twice", 'invalid-request');
            }
            $seen[$path] = true;
        }
        if (! isset($seen['/index.html'])) {
            throw new S3DeployTargetError(
                "The build output has no /index.html, so the site would have no page to serve \u{2014} check that the build wrote its output where the deploy reads it",
                'invalid-request',
            );
        }

        $reqRouting = is_array($request['routing'] ?? null) ? $request['routing'] : [];
        $routing = [
            'basePath' => self::normalizeBase(is_string($reqRouting['basePath'] ?? null) ? $reqRouting['basePath'] : null),
            'unmatchedPaths' => (string) ($reqRouting['unmatchedPaths'] ?? 'spa'),
        ];

        $log = static function (string $line) use ($request): void {
            if (! is_callable($request['log'] ?? null)) {
                return;
            }
            try {
                ($request['log'])($line);
            } catch (Throwable) {
                // Never fail deploy due to logger.
            }
        };
        $cancelled = static fn (): bool => is_callable($request['isCancelled'] ?? null) && (bool) ($request['isCancelled'])();

        $root = $cfg['keyPrefix'].$siteId.'/'.$releaseId.'/';
        $manifestKey = $root.'manifest.json';
        $manifestFiles = [];
        $bytes = 0;

        foreach ($files as $file) {
            $path = (string) $file['path'];
            $body = (string) ($file['body'] ?? '');
            if (strlen($root.'files'.$path) > 1024) {
                throw new S3DeployTargetError('The file path exceeds the S3 key length limit', 'invalid-request');
            }
            $ct = self::contentTypeFor($path, is_string($file['contentType'] ?? null) ? $file['contentType'] : null);
            $len = strlen($body);
            $manifestFiles[$path] = [
                'contentType' => $ct,
                'size' => $len,
                'etag' => substr(hash('sha256', $body), 0, 32),
            ];
            $bytes += $len;
        }

        try {
            $this->sendS3('HeadObject', ['Bucket' => $cfg['bucket'], 'Key' => $manifestKey]);
            throw new S3DeployTargetError('The static release already exists', 'release-exists');
        } catch (Throwable $error) {
            if (self::storageStatus($error) !== 404) {
                throw $error;
            }
        }

        if (is_callable($request['onPhase'] ?? null)) {
            try {
                ($request['onPhase'])('publishing');
            } catch (Throwable) {
                // Phase reporting is non-fatal.
            }
        }
        $mb = number_format($bytes / 1024 / 1024, 2, '.', '');
        $log("[deploy-target:{$this->name}] Uploading ".count($files)." files ({$mb} MB) to {$cfg['bucket']}/{$root}");

        /** @var list<string> $written */
        $written = [];
        $put = function (string $key, string $body, string $contentType) use ($cfg, &$written): void {
            try {
                $this->sendS3('PutObject', [
                    'Bucket' => $cfg['bucket'],
                    'Key' => $key,
                    'Body' => $body,
                    'ContentType' => $contentType,
                    'CacheControl' => self::IMMUTABLE,
                    'IfNoneMatch' => '*',
                ]);
                $written[] = $key;
            } catch (Throwable $error) {
                if (self::storageStatus($error) === 412) {
                    throw new S3DeployTargetError('An immutable release object already exists', 'release-exists');
                }
                throw $error;
            }
        };

        try {
            $uploaded = 0;
            foreach ($files as $file) {
                if ($uploaded % 32 === 0 && $cancelled()) {
                    throw new S3DeployTargetError('Deployment cancelled', 'cancelled');
                }
                $path = (string) $file['path'];
                $put($root.'files'.$path, (string) ($file['body'] ?? ''), $manifestFiles[$path]['contentType']);
                $uploaded++;
            }
            if ($cancelled()) {
                throw new S3DeployTargetError('Deployment cancelled', 'cancelled');
            }

            $manifest = [
                'format' => 'molecule-static-site/1',
                'siteId' => $siteId,
                'releaseId' => $releaseId,
                'publishedAt' => (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z'),
                'routing' => $routing,
                'files' => $manifestFiles,
            ];
            $put($manifestKey, json_encode($manifest, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES), 'application/json; charset=utf-8');
        } catch (Throwable $error) {
            try {
                $this->deleteKeys($cfg['bucket'], $written);
            } catch (Throwable $cleanupError) {
                $log("[deploy-target:{$this->name}] Could not remove the partial release {$root}: ".$cleanupError->getMessage());
            }
            throw $error;
        }

        return [
            'target' => $this->name,
            'siteId' => $siteId,
            'releaseId' => $releaseId,
            'origin' => [
                'kind' => 'static-files',
                'filesBaseUrl' => self::publicUrl($cfg['publicBase'], $root.'files').'/',
                'manifestUrl' => self::publicUrl($cfg['publicBase'], $manifestKey),
            ],
            'url' => null,
            'routing' => $routing,
            'fileCount' => count($files),
            'bytes' => $bytes,
        ];
    }

    /** @param array{keepReleaseIds?:list<string>} $options */
    public function remove(string $siteId, array $options = []): void
    {
        if (preg_match(self::ID_RE, $siteId) !== 1) {
            throw new S3DeployTargetError("Invalid siteId \"{$siteId}\"", 'invalid-request');
        }
        $cfg = $this->resolvedConfig();
        $keep = array_fill_keys($options['keepReleaseIds'] ?? [], true);
        $root = $cfg['keyPrefix'].$siteId.'/';
        $keys = array_values(array_filter(
            $this->listKeys($cfg['bucket'], $root),
            static function (string $key) use ($root, $keep): bool {
                $rest = substr($key, strlen($root));
                $releaseId = explode('/', $rest, 2)[0];

                return ! isset($keep[$releaseId]);
            },
        ));
        $this->deleteKeys($cfg['bucket'], $keys);
    }

    /** @return list<string> */
    private function listKeys(string $bucket, string $prefix): array
    {
        $keys = [];
        $token = null;
        do {
            $input = ['Bucket' => $bucket, 'Prefix' => $prefix];
            if ($token !== null) {
                $input['ContinuationToken'] = $token;
            }
            $page = $this->sendS3('ListObjectsV2', $input);
            $contents = is_array($page['Contents'] ?? null) ? $page['Contents'] : [];
            foreach ($contents as $item) {
                if (is_array($item) && is_string($item['Key'] ?? null) && $item['Key'] !== '') {
                    $keys[] = $item['Key'];
                }
            }
            $token = ! empty($page['IsTruncated']) && is_string($page['NextContinuationToken'] ?? null)
                ? $page['NextContinuationToken']
                : null;
        } while ($token !== null);

        return $keys;
    }

    /** @param list<string> $keys */
    private function deleteKeys(string $bucket, array $keys): void
    {
        for ($i = 0; $i < count($keys); $i += 1000) {
            $batch = array_slice($keys, $i, 1000);
            $result = $this->sendS3('DeleteObjects', [
                'Bucket' => $bucket,
                'Delete' => [
                    'Objects' => array_map(static fn (string $key): array => ['Key' => $key], $batch),
                    'Quiet' => true,
                ],
            ]);
            $errors = is_array($result['Errors'] ?? null) ? $result['Errors'] : [];
            if ($errors !== []) {
                $first = is_array($errors[0] ?? null) ? $errors[0] : [];
                $firstKey = (string) ($first['Key'] ?? '');
                $firstCode = (string) ($first['Code'] ?? '');
                $firstMsg = (string) ($first['Message'] ?? '');
                throw new RuntimeException(
                    'Could not delete '.count($errors).' of '.count($batch)." objects (first: {$firstKey} \u{2014} {$firstCode} {$firstMsg})",
                );
            }
        }
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    private function sendS3(string $command, array $input): array
    {
        $client = $this->s3();
        if ($client instanceof S3Client) {
            $method = lcfirst($command);
            $res = $client->{$method}($input);

            return is_object($res) && method_exists($res, 'toArray') ? $res->toArray() : (array) $res;
        }
        if (method_exists($client, 'send')) {
            $res = $client->send($command, $input);

            return is_array($res) ? $res : [];
        }
        throw new RuntimeException('Invalid S3 client');
    }

    private function s3(): object
    {
        if ($this->client !== null) {
            return $this->client;
        }
        $cfg = $this->resolvedConfig();
        $sdkConfig = [
            'version' => 'latest',
            'region' => $cfg['region'],
            'use_path_style_endpoint' => $cfg['forcePathStyle'],
            'retries' => 2,
            'http' => [
                'connect_timeout' => $cfg['connectionTimeoutMs'] / 1000.0,
                'timeout' => $cfg['socketTimeoutMs'] / 1000.0,
            ],
        ];
        if ($cfg['endpoint'] !== null) {
            $sdkConfig['endpoint'] = $cfg['endpoint'];
        }
        if ($cfg['accessKeyId'] !== null && $cfg['secretAccessKey'] !== null) {
            $sdkConfig['credentials'] = [
                'key' => $cfg['accessKeyId'],
                'secret' => $cfg['secretAccessKey'],
            ];
        }
        $this->client = new S3Client($sdkConfig);

        return $this->client;
    }

    /** @return array{bucket:string,publicBase:string,keyPrefix:string,region:string,endpoint:?string,forcePathStyle:bool,accessKeyId:?string,secretAccessKey:?string,connectionTimeoutMs:int,socketTimeoutMs:int} */
    private function resolvedConfig(): array
    {
        if ($this->lazyEnv) {
            $bucket = self::envString('DEPLOY_TARGET_S3_BUCKET');
            $publicBaseUrl = self::envString('DEPLOY_TARGET_S3_PUBLIC_URL');
            if ($bucket === null || $publicBaseUrl === null) {
                throw new RuntimeException(
                    'The S3 deploy target is not configured: set DEPLOY_TARGET_S3_BUCKET and DEPLOY_TARGET_S3_PUBLIC_URL (plus DEPLOY_TARGET_S3_ENDPOINT and credentials for an S3-compatible store).',
                );
            }
            $endpoint = self::envString('DEPLOY_TARGET_S3_ENDPOINT');
            $region = self::envString('DEPLOY_TARGET_S3_REGION') ?? 'auto';
            $accessKeyId = self::envString('DEPLOY_TARGET_S3_ACCESS_KEY_ID');
            $secretAccessKey = self::envString('DEPLOY_TARGET_S3_SECRET_ACCESS_KEY');
            $forcePathStyle = self::envString('DEPLOY_TARGET_S3_FORCE_PATH_STYLE') === 'true';
            $rawPrefix = 'sites/';
        } else {
            $bucket = (string) $this->config['bucket'];
            $publicBaseUrl = (string) $this->config['publicBaseUrl'];
            $endpoint = is_string($this->config['endpoint'] ?? null) && $this->config['endpoint'] !== '' ? $this->config['endpoint'] : null;
            $region = is_string($this->config['region'] ?? null) && $this->config['region'] !== '' ? $this->config['region'] : 'auto';
            $accessKeyId = is_string($this->config['accessKeyId'] ?? null) && $this->config['accessKeyId'] !== '' ? $this->config['accessKeyId'] : null;
            $secretAccessKey = is_string($this->config['secretAccessKey'] ?? null) && $this->config['secretAccessKey'] !== '' ? $this->config['secretAccessKey'] : null;
            $forcePathStyle = ! empty($this->config['forcePathStyle']);
            $rawPrefix = is_string($this->config['keyPrefix'] ?? null) ? $this->config['keyPrefix'] : 'sites/';
        }

        $trimmedPrefix = trim($rawPrefix, '/');

        return [
            'bucket' => $bucket,
            'publicBase' => rtrim($publicBaseUrl, '/'),
            'keyPrefix' => $trimmedPrefix !== '' ? $trimmedPrefix.'/' : '',
            'region' => $region,
            'endpoint' => $endpoint,
            'forcePathStyle' => $forcePathStyle,
            'accessKeyId' => $accessKeyId,
            'secretAccessKey' => $secretAccessKey,
            'connectionTimeoutMs' => is_numeric($this->config['connectionTimeoutMs'] ?? null) ? (int) $this->config['connectionTimeoutMs'] : 10_000,
            'socketTimeoutMs' => is_numeric($this->config['socketTimeoutMs'] ?? null) ? (int) $this->config['socketTimeoutMs'] : 60_000,
        ];
    }

    private static function normalizeBase(?string $basePath): ?string
    {
        if ($basePath === null) {
            return null;
        }
        $trimmed = rtrim(trim($basePath), '/');
        if ($trimmed === '') {
            return null;
        }
        if (! str_starts_with($trimmed, '/') || self::invalidSitePath($trimmed) !== null) {
            throw new S3DeployTargetError("Invalid basePath \"{$basePath}\"", 'invalid-request');
        }

        return $trimmed;
    }

    private static function publicUrl(string $publicBase, string $key): string
    {
        $encoded = implode('/', array_map('rawurlencode', explode('/', $key)));

        return "{$publicBase}/{$encoded}";
    }

    private static function storageStatus(Throwable $error): ?int
    {
        if ($error instanceof S3Exception) {
            return $error->getStatusCode();
        }
        if (property_exists($error, 'statusCode') && is_int($error->statusCode)) {
            return $error->statusCode;
        }
        $code = $error->getCode();

        return is_int($code) && $code >= 100 && $code < 600 ? $code : null;
    }

    private static function envString(string $key): ?string
    {
        $v = $_ENV[$key] ?? getenv($key);

        return is_string($v) && $v !== '' ? $v : null;
    }
}
