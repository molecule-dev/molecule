<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final readonly class LtxVideoGeneration
{
    public const string DEFAULT_BASE_URL = 'https://api.ltx.io';

    public const string DEFAULT_MODEL = 'ltx-2-5-fast';

    public const string DEFAULT_RESOLUTION = '1280x720';

    public const int DEFAULT_TIMEOUT_MS = 120000;

    /** @var list<string> */
    public const array MODELS = ['ltx-2-3-fast', 'ltx-2-3-pro', 'ltx-2-5-fast', 'ltx-2-5-pro'];

    /** @var list<string> */
    public const array CAMERA_MOTIONS = [
        'dolly_in', 'dolly_out', 'dolly_left', 'dolly_right',
        'jib_up', 'jib_down', 'static', 'focus_shift',
    ];

    /** @var list<string> */
    private const array SUBMIT_ENDPOINTS = ['text-to-video', 'image-to-video'];

    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'ltx';
    }

    public static function isPollableJobId(string $apiId): bool
    {
        if ($apiId === '' || str_contains($apiId, '?') || str_contains($apiId, '#')) {
            return false;
        }
        foreach (explode('/', $apiId) as $seg) {
            if ($seg === '' || preg_match('/^(?:\.|%2e){1,2}$/i', $seg) === 1) {
                return false;
            }
        }

        return true;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function generate(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        if (! in_array($model, self::MODELS, true)) {
            throw new RuntimeException('"model" must be one of: '.implode(', ', self::MODELS)." (got \"{$model}\").", 400);
        }
        $endpoint = array_key_exists('image', $params) && $params['image'] !== null ? 'image-to-video' : 'text-to-video';
        $body = [
            'prompt' => (string) $params['prompt'],
            'model' => $model,
            'duration' => self::resolveDuration($params, $model),
            'resolution' => self::resolveResolution($params),
        ];
        if (array_key_exists('fps', $params) && $params['fps'] !== null) {
            if ((! is_int($params['fps']) && ! is_float($params['fps'])) || ! is_finite((float) $params['fps'])) {
                throw new RuntimeException('"fps" must be a finite number.', 400);
            }
            $body['fps'] = (int) round((float) $params['fps']);
        }
        if (array_key_exists('generateAudio', $params) && $params['generateAudio'] !== null) {
            $body['generate_audio'] = (bool) $params['generateAudio'];
        }
        if (array_key_exists('cameraMotion', $params) && $params['cameraMotion'] !== null) {
            $cm = (string) $params['cameraMotion'];
            if (! in_array($cm, self::CAMERA_MOTIONS, true)) {
                throw new RuntimeException('"cameraMotion" must be one of: '.implode(', ', self::CAMERA_MOTIONS)." (got \"{$cm}\").", 400);
            }
            $body['camera_motion'] = $cm;
        }
        if (array_key_exists('image', $params) && $params['image'] !== null) {
            $body['image_uri'] = $this->resolveImageUri((string) $params['image'], $cfg);
        }
        $data = $this->callJson($cfg, '/v2/'.$endpoint, 'POST', $body, true);
        $id = $data['id'] ?? null;
        if (! is_string($id) || $id === '') {
            throw new RuntimeException("LTX API returned no job id from POST /v2/{$endpoint}.", 502);
        }
        if (! self::isPollableJobId($id)) {
            throw new RuntimeException("LTX API returned a job id from POST /v2/{$endpoint} that this bond cannot poll back (\"{$id}\") — job ids must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".", 502);
        }
        $out = ['id' => "ltx/{$endpoint}/{$model}/{$id}", 'model' => $model];
        if (is_string($data['created_at'] ?? null) && $data['created_at'] !== '') {
            $out['createdAt'] = $data['created_at'];
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public function getStatus(string $jobId): array
    {
        $cfg = $this->resolveConfig();
        [$endpoint, $model, $apiId] = self::parseJobId($jobId);
        $encoded = implode('/', array_map('rawurlencode', explode('/', $apiId)));
        $data = $this->callJson($cfg, "/v2/{$endpoint}/{$encoded}", 'GET', null, false);
        $rawStatus = (string) ($data['status'] ?? '');
        $out = ['id' => $jobId, 'status' => $rawStatus, 'model' => $model];
        if (is_string($data['created_at'] ?? null) && $data['created_at'] !== '') {
            $out['createdAt'] = $data['created_at'];
        }
        if (is_string($data['completed_at'] ?? null) && $data['completed_at'] !== '') {
            $out['completedAt'] = $data['completed_at'];
        }
        if ($rawStatus === 'completed') {
            $url = $data['result']['video_url'] ?? null;
            if (! is_string($url) || $url === '') {
                throw new RuntimeException('LTX API reported a completed job with no result.video_url.', 502);
            }
            $out['result'] = ['url' => $url, 'mimeType' => 'video/mp4'];
        } elseif ($rawStatus === 'failed') {
            $err = ['message' => is_string($data['error']['message'] ?? null) ? $data['error']['message'] : 'LTX video generation failed.'];
            if (is_string($data['error']['type'] ?? null) && $data['error']['type'] !== '') {
                $err['type'] = $data['error']['type'];
            }
            $out['error'] = $err;
        } elseif ($rawStatus !== 'pending' && $rawStatus !== 'processing') {
            throw new RuntimeException("LTX API reported an unrecognized job status \"{$rawStatus}\" — the API may have changed.");
        }

        return $out;
    }

    /** @param array<string,mixed> $params */
    private static function resolveDuration(array $params, string $model): ?int
    {
        if (array_key_exists('durationSeconds', $params) && $params['durationSeconds'] !== null) {
            $dur = $params['durationSeconds'];
            if ((! is_int($dur) && ! is_float($dur)) || ! is_finite((float) $dur)) {
                throw new RuntimeException('"durationSeconds" must be a finite number of seconds.', 400);
            }

            return max(1, (int) round((float) $dur));
        }
        if (str_starts_with($model, 'ltx-2-5')) {
            return null;
        }
        throw new RuntimeException("\"durationSeconds\" is required for {$model} — only the ltx-2-5 tiers support automatic duration (duration: null).", 400);
    }

    /** @param array<string,mixed> $params */
    private static function resolveResolution(array $params): string
    {
        $raw = is_string($params['resolution'] ?? null)
            ? $params['resolution']
            : (isset($params['width'], $params['height']) ? $params['width'].'x'.$params['height'] : self::DEFAULT_RESOLUTION);
        if (preg_match('/^\d+x\d+$/', $raw) !== 1) {
            throw new RuntimeException("\"resolution\" must be a \"WxH\" string like \"1920x1080\" (got \"{$raw}\").", 400);
        }

        return $raw;
    }

    /** @return array{string,string,string} */
    private static function parseJobId(string $jobId): array
    {
        $parts = explode('/', $jobId);
        $prefix = $parts[0];
        $endpoint = $parts[1] ?? '';
        $model = $parts[2] ?? '';
        $apiId = implode('/', array_slice($parts, 3));
        if ($prefix !== 'ltx' || ! in_array($endpoint, self::SUBMIT_ENDPOINTS, true) || ! in_array($model, self::MODELS, true) || $apiId === '') {
            throw new RuntimeException("\"{$jobId}\" is not an LTX job id — pass the id exactly as generate() returned it.", 400);
        }
        if (! self::isPollableJobId($apiId)) {
            throw new RuntimeException("\"{$jobId}\" is not a valid LTX job id — the id tail must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".", 400);
        }

        return [$endpoint, $model, $apiId];
    }

    /** @param array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int} $cfg */
    private function resolveImageUri(string $image, array $cfg): string
    {
        $trimmed = trim($image);
        if (preg_match('/^(https?:\/\/|ltx:)/i', $trimmed) === 1) {
            return $trimmed;
        }
        $stripped = (string) preg_replace('/^data:[^;,]+;base64,/', '', $image);
        $raw = base64_decode($stripped, true);
        $bytes = $raw !== false ? $raw : $image;
        $mime = 'image/png';
        if (strlen($bytes) >= 3 && ord($bytes[0]) === 0xFF && ord($bytes[1]) === 0xD8 && ord($bytes[2]) === 0xFF) {
            $mime = 'image/jpeg';
        } elseif (strlen($bytes) >= 12 && substr($bytes, 0, 4) === 'RIFF' && substr($bytes, 8, 4) === 'WEBP') {
            $mime = 'image/webp';
        }
        $upload = $this->callJson($cfg, '/v1/upload', 'POST', null, false);
        $uploadUrl = $upload['upload_url'] ?? null;
        $storageUri = $upload['storage_uri'] ?? null;
        if (! is_string($uploadUrl) || $uploadUrl === '' || ! is_string($storageUri) || $storageUri === '') {
            throw new RuntimeException('LTX upload endpoint returned no upload_url/storage_uri.', 502);
        }
        $headers = is_array($upload['required_headers'] ?? null) ? $upload['required_headers'] : [];
        $headers['Content-Type'] = $mime;
        try {
            $res = $this->http->request('PUT', $uploadUrl, [
                'headers' => $headers,
                'body' => $bytes,
                'timeout' => $cfg['timeoutMs'] / 1000.0,
                'http_errors' => false,
            ]);
        } catch (GuzzleException $e) {
            throw new RuntimeException("LTX file upload to {$uploadUrl} failed: ".$e->getMessage(), 0, $e);
        }
        $status = $res->getStatusCode();
        if ($status < 200 || $status >= 300) {
            $text = (string) $res->getBody();
            throw new RuntimeException("LTX file upload failed ({$status}): ".(strlen($text) < 300 ? $text : "HTTP {$status}"), $status);
        }

        return $storageUri;
    }

    /** @return array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int} */
    private function resolveConfig(): array
    {
        $key = $this->config['apiKey'] ?? (getenv('LTXV_API_KEY') ?: null);
        if (! is_string($key) || trim($key) === '') {
            throw new RuntimeException('LTXV_API_KEY is not set — LTX video generation is disabled. LTX API key — Create one in the LTX developer console (console.ltx.video); sent as a Bearer token on every request. This is the env-var name the LTX docs themselves use. Get it at https://console.ltx.video and add it to api/.env.', 503);
        }
        $rawBase = (string) ($this->config['baseUrl'] ?? (getenv('LTX_BASE_URL') ?: self::DEFAULT_BASE_URL));

        return [
            'baseUrl' => rtrim(trim($rawBase), '/'),
            'apiKey' => $key,
            'defaultModel' => (string) ($this->config['defaultModel'] ?? (getenv('LTX_MODEL') ?: self::DEFAULT_MODEL)),
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
        ];
    }

    /**
     * @param  array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int}  $cfg
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function callJson(array $cfg, string $path, string $method, ?array $body, bool $hasBody): array
    {
        $url = $cfg['baseUrl'].$path;
        $headers = ['Authorization' => 'Bearer '.$cfg['apiKey']];
        if ($hasBody) {
            $headers['Content-Type'] = 'application/json';
        }
        $options = ['headers' => $headers, 'timeout' => $cfg['timeoutMs'] / 1000.0, 'http_errors' => false];
        if ($body !== null) {
            $options['json'] = $body;
        }
        try {
            $res = $this->http->request($method, $url, $options);
        } catch (GuzzleException $e) {
            throw new RuntimeException("LTX request to {$url} failed: ".$e->getMessage(), 0, $e);
        }
        $status = $res->getStatusCode();
        $text = (string) $res->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed)) {
                $msg = $parsed['error']['message'] ?? ($parsed['message'] ?? null);
                if (is_string($msg) && $msg !== '') {
                    $detail = $msg;
                }
            } elseif (strlen($text) > 0 && strlen($text) < 300) {
                $detail = $text;
            }
            throw new RuntimeException("LTX API error ({$status}): {$detail}", $status);
        }
        try {
            $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException $e) {
            throw new RuntimeException("LTX API error (502): 2xx response with a non-JSON body (HTTP {$status}): ".$e->getMessage(), 502, $e);
        }

        return is_array($decoded) ? $decoded : [];
    }
}
