<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;

final class KandinskyVideoGeneration
{
    public const string DEFAULT_MODEL = 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers';

    public const string DEFAULT_SIZE = '864x480';

    public const int FPS = 24;

    public const int DISTILL_STEPS = 10;

    public const float DISTILL_GUIDANCE_SCALE = 1.0;

    public const int DIMENSION_MULTIPLE = 16;

    public const int DEFAULT_TIMEOUT_MS = 300000;

    private const int CONTENT_CACHE_MAX = 8;

    public string $name = 'kandinsky';

    /** @var array<string,string> */
    private array $contentCache = [];

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client) {}

    public static function isDistilled(string $model): bool
    {
        return preg_match('/-distill/i', $model) === 1;
    }

    public static function dimension(float|int $value): int
    {
        return max(self::DIMENSION_MULTIPLE, (int) (round($value / self::DIMENSION_MULTIPLE) * self::DIMENSION_MULTIPLE));
    }

    public static function framesForDuration(float|int $durationSeconds, float|int $fps): int
    {
        $rate = $fps > 0 ? $fps : self::FPS;
        $product = $durationSeconds * $rate;
        if (! is_finite((float) $product)) {
            throw new RuntimeException("Kandinsky clips need a finite frame count — {$durationSeconds} s at {$rate} fps overflows it.");
        }
        $target = max(1, (int) round($product));
        $k = max(0, (int) round(($target - 1) / 4));

        return 1 + 4 * $k;
    }

    public static function isPollableJobId(mixed $jobId): bool
    {
        if (! is_string($jobId) || $jobId === '' || str_contains($jobId, '?') || str_contains($jobId, '#')) {
            return false;
        }
        foreach (explode('/', $jobId) as $seg) {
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
        foreach (['durationSeconds', 'fps', 'seed', 'steps', 'guidanceScale', 'width', 'height'] as $field) {
            if (array_key_exists($field, $params) && $params[$field] !== null) {
                $val = $params[$field];
                if ((! is_int($val) && ! is_float($val)) || ! is_finite((float) $val)) {
                    $shown = match (true) {
                        is_float($val) && is_nan($val) => 'NaN',
                        is_float($val) && $val === INF => 'Infinity',
                        is_float($val) && $val === -INF => '-Infinity',
                        is_scalar($val) => (string) $val,
                        default => get_debug_type($val),
                    };
                    throw new RuntimeException("\"{$field}\" must be a finite number (got {$shown}).", 400);
                }
            }
        }
        $distilled = self::isDistilled($model);
        if ($distilled && array_key_exists('guidanceScale', $params) && $params['guidanceScale'] !== null && (float) $params['guidanceScale'] !== 1.0) {
            throw new RuntimeException('Kandinsky distilled models require guidanceScale 1.', 400);
        }
        $fps = isset($params['fps']) ? (float) $params['fps'] : self::FPS;
        $multipart = [
            ['name' => 'model', 'contents' => $model],
            ['name' => 'prompt', 'contents' => (string) $params['prompt']],
            ['name' => 'size', 'contents' => self::resolveSize($params)],
        ];
        if (! empty($params['negativePrompt'])) {
            $multipart[] = ['name' => 'negative_prompt', 'contents' => (string) $params['negativePrompt']];
        }
        if (isset($params['fps'])) {
            $multipart[] = ['name' => 'fps', 'contents' => (string) $params['fps']];
        }
        if (isset($params['durationSeconds'])) {
            $multipart[] = ['name' => 'num_frames', 'contents' => (string) self::framesForDuration((float) $params['durationSeconds'], $fps)];
        }
        $steps = $params['steps'] ?? ($distilled ? self::DISTILL_STEPS : null);
        if ($steps !== null) {
            $multipart[] = ['name' => 'num_inference_steps', 'contents' => (string) $steps];
        }
        $guidance = $params['guidanceScale'] ?? ($distilled ? self::DISTILL_GUIDANCE_SCALE : null);
        if ($guidance !== null) {
            $multipart[] = ['name' => 'guidance_scale', 'contents' => (string) $guidance];
        }
        if (isset($params['seed'])) {
            $multipart[] = ['name' => 'seed', 'contents' => (string) $params['seed']];
        }
        if (array_key_exists('generateAudio', $params) && $params['generateAudio'] !== null) {
            $multipart[] = ['name' => 'sample_audio', 'contents' => $params['generateAudio'] ? 'true' : 'false'];
        }
        if (isset($params['image'])) {
            [$bytes, $mime, $ext] = self::decodeImage((string) $params['image']);
            $multipart[] = ['name' => 'input_reference', 'contents' => $bytes, 'filename' => "first-frame.{$ext}", 'headers' => ['Content-Type' => $mime]];
        }
        $data = $this->callJson($cfg, '/v1/videos', 'POST', $multipart);
        $id = $data['id'] ?? null;
        if (! is_string($id) || $id === '') {
            throw new RuntimeException('Kandinsky server returned no job id from POST /v1/videos.', 502);
        }
        if (! self::isPollableJobId($id)) {
            throw new RuntimeException('Kandinsky server returned an invalid job id from POST /v1/videos.', 502);
        }
        $out = ['id' => $id, 'model' => $model];
        $created = self::toIso($data['created_at'] ?? null);
        if ($created !== null) {
            $out['createdAt'] = $created;
        }

        return $out;
    }

    /** @return array<string,mixed> */
    public function getStatus(string $jobId): array
    {
        if (! self::isPollableJobId($jobId)) {
            throw new RuntimeException('Invalid Kandinsky job id.', 400);
        }
        $cfg = $this->resolveConfig();
        $data = $this->callJson($cfg, '/v1/videos/'.rawurlencode($jobId), 'GET', null);
        $status = match ($data['status'] ?? '') {
            'queued', 'pending' => 'pending',
            'in_progress', 'processing' => 'processing',
            'completed' => 'completed',
            'failed' => 'failed',
            default => throw new RuntimeException('Kandinsky returned an unrecognized job status.', 502),
        };
        $out = [
            'id' => is_string($data['id'] ?? null) ? $data['id'] : $jobId,
            'status' => $status,
        ];
        if (is_string($data['model'] ?? null)) {
            $out['model'] = $data['model'];
        }
        $created = self::toIso($data['created_at'] ?? null);
        if ($created !== null) {
            $out['createdAt'] = $created;
        }
        $completed = self::toIso($data['completed_at'] ?? null);
        if ($completed !== null) {
            $out['completedAt'] = $completed;
        }
        if ($status === 'completed') {
            $result = [
                'mimeType' => is_string($data['media_type'] ?? null) ? $data['media_type'] : 'video/mp4',
            ];
            if ($cfg['apiKey'] !== null) {
                $result['data'] = $this->downloadContentOnce($cfg, $jobId);
            } else {
                $result['url'] = $cfg['baseUrl'].'/v1/videos/'.rawurlencode($jobId).'/content';
            }
            $expires = self::toIso($data['expires_at'] ?? null);
            if ($expires !== null) {
                $result['expiresAt'] = $expires;
            }
            if (is_int($data['duration_s'] ?? null) || is_float($data['duration_s'] ?? null)) {
                $result['durationSeconds'] = $data['duration_s'];
            }
            $out['result'] = $result;
        } elseif ($status === 'failed') {
            $err = ['message' => 'Kandinsky video generation failed.'];
            $code = self::safeCode($data['error']['code'] ?? null, $cfg['apiKey']);
            if ($code !== null) {
                $err['type'] = $code;
            }
            $out['error'] = $err;
        }

        return $out;
    }

    /** @param array<string,mixed> $params */
    private static function resolveSize(array $params): string
    {
        if (is_string($params['resolution'] ?? null) && $params['resolution'] !== '') {
            return $params['resolution'];
        }
        if (isset($params['width']) || isset($params['height'])) {
            return self::dimension((float) ($params['width'] ?? 864)).'x'.self::dimension((float) ($params['height'] ?? 480));
        }

        return self::DEFAULT_SIZE;
    }

    private static function toIso(mixed $value): ?string
    {
        if (is_int($value) || is_float($value)) {
            if (! is_finite((float) $value) || abs((float) $value) > 8640000000000) {
                return null;
            }
            $dt = \DateTimeImmutable::createFromFormat('U.u', sprintf('%.6F', (float) $value), new \DateTimeZone('UTC'));

            return $dt !== false ? $dt->format('Y-m-d\TH:i:s.v\Z') : null;
        }
        if (is_string($value) && trim($value) !== '') {
            return $value;
        }

        return null;
    }

    private static function safeCode(mixed $val, ?string $key): ?string
    {
        if (! is_string($val) && ! is_int($val)) {
            return null;
        }
        $code = (string) $val;
        if ($code !== trim($code) || preg_match('/^[a-zA-Z0-9_.:-]{1,50}$/', $code) !== 1) {
            return null;
        }
        if ($key !== null && $key !== '' && str_contains($code, $key)) {
            return null;
        }

        return $code;
    }

    /** @return array{string,string,string} */
    private static function decodeImage(string $input): array
    {
        $stripped = (string) preg_replace('/^data:[^;,]+;base64,/', '', $input);
        $raw = base64_decode($stripped, true);
        $buf = $raw !== false ? $raw : $input;
        $mime = 'image/png';
        $ext = 'png';
        if (strlen($buf) >= 3 && ord($buf[0]) === 0xFF && ord($buf[1]) === 0xD8 && ord($buf[2]) === 0xFF) {
            $mime = 'image/jpeg';
            $ext = 'jpg';
        } elseif (strlen($buf) >= 12 && substr($buf, 0, 4) === 'RIFF' && substr($buf, 8, 4) === 'WEBP') {
            $mime = 'image/webp';
            $ext = 'webp';
        }

        return [$buf, $mime, $ext];
    }

    /** @return array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int} */
    private function resolveConfig(): array
    {
        $rawBase = $this->config['baseUrl'] ?? (getenv('KANDINSKY_BASE_URL') ?: null);
        if (! is_string($rawBase) || trim($rawBase) === '') {
            throw new RuntimeException('KANDINSKY_BASE_URL is not set — Kandinsky video generation is disabled. Kandinsky server URL — The base URL of your own vLLM-Omni server serving Kandinsky 6.0 (started with `vllm serve kandinskylab/Kandinsky-6.0-… --omni --port <port>`), without the /v1 path. Get it at https://github.com/kandinskylab/kandinsky-6 and add it to api/.env.', 503);
        }
        $key = $this->config['apiKey'] ?? (getenv('KANDINSKY_API_KEY') ?: null);

        return [
            'baseUrl' => (string) preg_replace('/\/v1$/', '', rtrim(trim($rawBase), '/')),
            'apiKey' => is_string($key) && $key !== '' ? $key : null,
            'defaultModel' => (string) ($this->config['defaultModel'] ?? (getenv('KANDINSKY_MODEL') ?: self::DEFAULT_MODEL)),
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
        ];
    }

    /** @param array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int} $cfg */
    private function downloadContentOnce(array $cfg, string $jobId): string
    {
        $key = hash('sha256', $cfg['baseUrl'].'|'.$jobId.'|'.($cfg['apiKey'] ?? ''));
        if (isset($this->contentCache[$key])) {
            return $this->contentCache[$key];
        }
        $res = $this->send($cfg, '/v1/videos/'.rawurlencode($jobId).'/content', 'GET', null);
        $bytes = (string) $res->getBody();
        if (count($this->contentCache) >= self::CONTENT_CACHE_MAX) {
            array_shift($this->contentCache);
        }
        $this->contentCache[$key] = $bytes;

        return $bytes;
    }

    /**
     * @param  array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int}  $cfg
     * @param  list<array{name:string,contents:mixed,filename?:string,headers?:array<string,string>}>|null  $multipart
     * @return array<string,mixed>
     */
    private function callJson(array $cfg, string $path, string $method, ?array $multipart): array
    {
        $res = $this->send($cfg, $path, $method, $multipart);
        $raw = (string) $res->getBody();
        $decoded = json_decode($raw, true);
        if (! is_array($decoded) || array_is_list($decoded)) {
            throw new RuntimeException('Kandinsky returned an invalid response body (HTTP '.$res->getStatusCode().').', 502);
        }

        return $decoded;
    }

    /**
     * @param  array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int}  $cfg
     * @param  list<array{name:string,contents:mixed,filename?:string,headers?:array<string,string>}>|null  $multipart
     */
    private function send(array $cfg, string $path, string $method, ?array $multipart): ResponseInterface
    {
        $headers = $cfg['apiKey'] !== null ? ['Authorization' => 'Bearer '.$cfg['apiKey']] : [];
        $options = [
            'headers' => $headers,
            'allow_redirects' => false,
            'timeout' => $cfg['timeoutMs'] / 1000.0,
            'http_errors' => false,
        ];
        if ($multipart !== null) {
            $options['multipart'] = $multipart;
        }
        try {
            $res = $this->http->request($method, $cfg['baseUrl'].$path, $options);
        } catch (GuzzleException) {
            throw new RuntimeException('Kandinsky request failed.', 0);
        }
        $status = $res->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("Kandinsky returned HTTP {$status}.", $status);
        }

        return $res;
    }
}
