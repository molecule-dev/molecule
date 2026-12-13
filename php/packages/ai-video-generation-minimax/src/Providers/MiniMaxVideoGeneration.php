<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final readonly class MiniMaxVideoGeneration
{
    public const string DEFAULT_BASE_URL = 'https://api.minimax.io';

    public const string DEFAULT_MODEL = 'MiniMax-H3';

    public const int DEFAULT_DURATION_SECONDS = 5;

    public const string DEFAULT_RESOLUTION = '768P';

    public const string DEFAULT_RATIO = '16:9';

    public const int DEFAULT_TIMEOUT_MS = 120000;

    /** @var list<string> */
    public const array MODELS = ['MiniMax-H3', 'MiniMax-H3-Highspeed', 'MiniMax-H3-Lite', 'MiniMax-H3-Max'];

    /** @var list<string> */
    public const array RESOLUTIONS = ['480P', '768P', '2K'];

    /** @var list<string> */
    public const array RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'minimax';
    }

    public static function isPollableTaskId(string $taskId): bool
    {
        if ($taskId === '' || str_contains($taskId, '?') || str_contains($taskId, '#')) {
            return false;
        }
        foreach (explode('/', $taskId) as $seg) {
            if ($seg === '' || preg_match('/^(?:\.|%2e){1,2}$/i', $seg) === 1) {
                return false;
            }
        }

        return true;
    }

    public static function resolutionBucket(float|int $width, float|int $height): string
    {
        $shortEdge = min($width, $height);
        if ($shortEdge <= 624) {
            return '480P';
        }
        if ($shortEdge <= 1104) {
            return '768P';
        }

        return '2K';
    }

    public static function nearestRatio(float|int $width, float|int $height): string
    {
        $target = log($width / $height);
        $best = '16:9';
        $bestDist = INF;
        foreach (self::RATIOS as $ratio) {
            [$w, $h] = array_map('intval', explode(':', $ratio));
            $dist = abs(log($w / $h) - $target);
            if ($dist < $bestDist) {
                $bestDist = $dist;
                $best = $ratio;
            }
        }

        return $best;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{id:string,model:string}
     */
    public function generate(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        if (! in_array($model, self::MODELS, true)) {
            throw new RuntimeException('"model" must be one of: '.implode(', ', self::MODELS)." (got \"{$model}\").", 400);
        }
        if ($cfg['promptExpansionMode'] !== null && $model !== 'MiniMax-H3-Max') {
            throw new RuntimeException("promptExpansionMode maps to extra.prompt_expansion_mode, which only MiniMax-H3-Max accepts (model is \"{$model}\").", 400);
        }
        $content = [['type' => 'text', 'text' => (string) $params['prompt']]];
        if (array_key_exists('image', $params) && $params['image'] !== null) {
            $content[] = [
                'type' => 'image_url',
                'image_url' => ['url' => self::toImageUrl((string) $params['image'])],
                'role' => 'first_frame',
            ];
        }
        $body = [
            'model' => $model,
            'content' => $content,
            'duration' => self::resolveDuration($params, $model),
            'resolution' => self::resolveResolution($params, $model),
            'ratio' => self::resolveRatio($params, $model),
        ];
        if ($cfg['promptExpansionMode'] !== null) {
            $body['extra'] = ['prompt_expansion_mode' => $cfg['promptExpansionMode']];
        }
        $data = $this->callJson($cfg, '/v2/video_generation', 'POST', $body, true);
        $taskId = $data['task_id'] ?? null;
        if (! is_string($taskId) || $taskId === '') {
            $extra = is_string($data['base_resp']['status_msg'] ?? null) ? ' '.$data['base_resp']['status_msg'] : '';
            throw new RuntimeException("MiniMax API returned no task_id from POST /v2/video_generation.{$extra}", 502);
        }
        if (! self::isPollableTaskId($taskId)) {
            throw new RuntimeException("MiniMax API returned a task id from POST /v2/video_generation that this bond cannot poll back (\"{$taskId}\") — task ids must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".", 502);
        }

        return ['id' => $taskId, 'model' => $model];
    }

    /** @return array<string,mixed> */
    public function getStatus(string $jobId): array
    {
        $cfg = $this->resolveConfig();
        if (! self::isPollableTaskId($jobId)) {
            throw new RuntimeException("\"{$jobId}\" is not a valid MiniMax task id — pass the id exactly as generate() returned it (it must not contain dot segments, empty segments, \"?\" or \"#\").", 400);
        }
        $encoded = implode('/', array_map('rawurlencode', explode('/', $jobId)));
        $data = $this->callJson($cfg, '/v2/query/video_generation/'.$encoded, 'GET', null, false);
        $task = is_array($data['task'] ?? null) ? $data['task'] : null;
        if ($task === null || ! is_string($task['id'] ?? null) || $task['id'] === '') {
            throw new RuntimeException('MiniMax query endpoint returned no task object — the task id may be unknown, or older than the 7-day query window.', 502);
        }
        $rawStatus = (string) ($task['status'] ?? '');
        $state = match ($rawStatus) {
            'queued' => 'pending',
            'running' => 'processing',
            'succeeded' => 'completed',
            'failed', 'cancelled' => 'failed',
            default => throw new RuntimeException("MiniMax API reported an unrecognized task status \"{$rawStatus}\" — the API may have changed."),
        };
        $out = ['id' => $jobId, 'status' => $state];
        if (is_string($task['model'] ?? null) && $task['model'] !== '') {
            $out['model'] = $task['model'];
        }
        $created = self::isoFromUnix($task['created_at'] ?? null);
        if ($created !== null) {
            $out['createdAt'] = $created;
        }
        $completed = self::isoFromUnix($task['updated_at'] ?? null);
        if (($state === 'completed' || $state === 'failed') && $completed !== null) {
            $out['completedAt'] = $completed;
        }
        if ($state === 'completed') {
            $url = $task['content']['url'] ?? null;
            if (! is_string($url) || $url === '') {
                throw new RuntimeException('MiniMax API reported a succeeded task with no content.url.', 502);
            }
            $res = ['url' => $url, 'mimeType' => 'video/mp4'];
            if (is_int($task['duration'] ?? null) || is_float($task['duration'] ?? null)) {
                $res['durationSeconds'] = $task['duration'];
            }
            $out['result'] = $res;
        } elseif ($state === 'failed') {
            $code = isset($task['error']['code']) ? (string) $task['error']['code'] : ($rawStatus === 'cancelled' ? 'cancelled' : null);
            $err = [
                'message' => is_string($task['error']['message'] ?? null)
                    ? $task['error']['message']
                    : ($rawStatus === 'cancelled' ? 'The MiniMax video task was cancelled.' : 'MiniMax video generation failed.'),
            ];
            if ($code !== null) {
                $err['type'] = $code;
            }
            $out['error'] = $err;
        }

        return $out;
    }

    /** @param array<string,mixed> $params */
    private static function resolveDuration(array $params, string $model): int
    {
        $min = $model === 'MiniMax-H3-Max' ? 5 : 4;
        if (! array_key_exists('durationSeconds', $params) || $params['durationSeconds'] === null) {
            return self::DEFAULT_DURATION_SECONDS;
        }
        $dur = $params['durationSeconds'];
        if ((! is_int($dur) && ! is_float($dur)) || ! is_finite((float) $dur)) {
            throw new RuntimeException('"durationSeconds" must be a finite number of seconds.', 400);
        }
        $rounded = (int) round((float) $dur);
        if ($rounded < $min || $rounded > 15) {
            throw new RuntimeException("\"durationSeconds\" must be {$min}-15 for {$model} (got {$dur}).", 400);
        }

        return $rounded;
    }

    /** @param array<string,mixed> $params */
    private static function resolveResolution(array $params, string $model): string
    {
        $bucket = self::DEFAULT_RESOLUTION;
        if (array_key_exists('resolution', $params) && $params['resolution'] !== null) {
            $dims = self::parseDimensions((string) $params['resolution']);
            if ($dims === null) {
                throw new RuntimeException("\"resolution\" must be a \"WxH\" string like \"1920x1080\" (got \"{$params['resolution']}\").", 400);
            }
            $bucket = self::resolutionBucket($dims[0], $dims[1]);
        } elseif (isset($params['width'], $params['height'])) {
            if (! is_finite((float) $params['width']) || ! is_finite((float) $params['height'])) {
                throw new RuntimeException('"width"/"height" must be finite pixel counts.', 400);
            }
            $bucket = self::resolutionBucket((float) $params['width'], (float) $params['height']);
        }
        if ($bucket === '2K' && $model !== 'MiniMax-H3') {
            throw new RuntimeException("\"resolution\" 2K is only available on MiniMax-H3 (model is \"{$model}\").", 400);
        }
        if ($bucket === '480P' && $model === 'MiniMax-H3') {
            throw new RuntimeException('"resolution" 480P is not available on MiniMax-H3 (768P or 2K only).', 400);
        }

        return $bucket;
    }

    /** @param array<string,mixed> $params */
    private static function resolveRatio(array $params, string $model): string
    {
        if (array_key_exists('image', $params) && $params['image'] !== null) {
            if ($model === 'MiniMax-H3-Lite') {
                throw new RuntimeException('MiniMax-H3-Lite does not support the adaptive ratio, and image-to-video is always adaptive — this model cannot do image-to-video.', 400);
            }

            return 'adaptive';
        }
        $dims = isset($params['resolution'])
            ? self::parseDimensions((string) $params['resolution'])
            : (isset($params['width'], $params['height']) ? [(int) $params['width'], (int) $params['height']] : null);

        return $dims !== null ? self::nearestRatio($dims[0], $dims[1]) : self::DEFAULT_RATIO;
    }

    /** @return array{int,int}|null */
    private static function parseDimensions(string $raw): ?array
    {
        if (preg_match('/^(\d+)x(\d+)$/', trim($raw), $m) !== 1) {
            return null;
        }
        $w = (int) $m[1];
        $h = (int) $m[2];

        return ($w > 0 && $h > 0) ? [$w, $h] : null;
    }

    private static function isoFromUnix(mixed $seconds): ?string
    {
        if ((! is_int($seconds) && ! is_float($seconds)) || ! is_finite((float) $seconds) || $seconds < 0) {
            return null;
        }
        $dt = \DateTimeImmutable::createFromFormat('U.u', sprintf('%.6F', (float) $seconds), new \DateTimeZone('UTC'));

        return $dt !== false ? $dt->format('Y-m-d\TH:i:s.v\Z') : null;
    }

    private static function toImageUrl(string $input): string
    {
        $trimmed = trim($input);
        if (preg_match('/^(https?:\/\/|mm_file:|data:)/i', $trimmed) === 1) {
            return $trimmed;
        }
        $stripped = (string) preg_replace('/^data:[^;,]+;base64,/', '', $input);
        $raw = base64_decode($stripped, true);
        $buf = $raw !== false ? $raw : $input;
        $mime = 'image/png';
        if (strlen($buf) >= 3 && ord($buf[0]) === 0xFF && ord($buf[1]) === 0xD8 && ord($buf[2]) === 0xFF) {
            $mime = 'image/jpeg';
        } elseif (strlen($buf) >= 12 && substr($buf, 0, 4) === 'RIFF' && substr($buf, 8, 4) === 'WEBP') {
            $mime = 'image/webp';
        }

        return 'data:'.$mime.';base64,'.base64_encode($buf);
    }

    /** @return array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int,promptExpansionMode:?string} */
    private function resolveConfig(): array
    {
        $key = $this->config['apiKey'] ?? (getenv('MINIMAX_API_KEY') ?: null);
        if (! is_string($key) || trim($key) === '') {
            throw new RuntimeException('MINIMAX_API_KEY is not set — MiniMax video generation is disabled. MiniMax API key — Create an interface key in the MiniMax platform user center. Get it at https://platform.minimax.io/ and add it to api/.env.', 503);
        }
        $rawBase = (string) ($this->config['baseUrl'] ?? (getenv('MINIMAX_BASE_URL') ?: self::DEFAULT_BASE_URL));

        return [
            'baseUrl' => rtrim(trim($rawBase), '/'),
            'apiKey' => $key,
            'defaultModel' => (string) ($this->config['defaultModel'] ?? (getenv('MINIMAX_VIDEO_MODEL') ?: self::DEFAULT_MODEL)),
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
            'promptExpansionMode' => is_string($this->config['promptExpansionMode'] ?? null) ? $this->config['promptExpansionMode'] : null,
        ];
    }

    /**
     * @param  array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int,promptExpansionMode:?string}  $cfg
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
            throw new RuntimeException("MiniMax request to {$url} failed: ".$e->getMessage(), 0, $e);
        }
        $status = $res->getStatusCode();
        $text = (string) $res->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed)) {
                $msg = $parsed['error']['message'] ?? ($parsed['base_resp']['status_msg'] ?? ($parsed['message'] ?? null));
                if (is_string($msg) && $msg !== '') {
                    $detail = $msg;
                }
            } elseif (strlen($text) > 0 && strlen($text) < 300) {
                $detail = $text;
            }
            throw new RuntimeException("MiniMax API error ({$status}): {$detail}", $status);
        }
        try {
            $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException $e) {
            throw new RuntimeException("MiniMax API error (502): 2xx response with a non-JSON body (HTTP {$status}): ".$e->getMessage(), 502, $e);
        }

        return is_array($decoded) ? $decoded : [];
    }
}
