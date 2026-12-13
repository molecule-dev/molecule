<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final readonly class VllmOmniImageGeneration
{
    public const int DEFAULT_TIMEOUT_MS = 300000;

    public const string QWEN_IMAGE_2_1_MODEL = 'Qwen/Qwen-Image-2.1';

    public const string MINIMAX_H3_IMAGE_MODEL = 'MiniMaxAI/MiniMax-H3-Image';

    public const int QWEN_MAX_REFS = 10;

    public const int MINIMAX_MAX_REFS = 16;

    public const int MINIMAX_STEPS = 6;

    public const int MINIMAX_GUIDANCE = 1;

    public const string MINIMAX_DEFAULT_SIZE = '4096x4096';

    /** @var array<string,string> */
    public const array QWEN_SIZES = [
        '1:1' => '2048x2048', '4:3' => '2400x1792', '3:4' => '1792x2400',
        '3:2' => '2528x1696', '2:3' => '1696x2528', '16:9' => '2752x1536', '9:16' => '1536x2752',
    ];

    /** @var array<string,string> */
    public const array MINIMAX_SIZES = [
        '1:1' => '4096x4096', '4:3' => '4736x3552', '3:4' => '3552x4736',
        '3:2' => '5024x3360', '2:3' => '3360x5024', '16:9' => '5472x3072',
        '9:16' => '3072x5472', '21:9' => '6272x2688',
    ];

    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'vllm-omni';
    }

    public static function isQwenImage21(string $model): bool
    {
        return preg_match('/qwen-image-2\.1$/i', $model) === 1;
    }

    public static function isMinimaxH3Image(string $model): bool
    {
        return preg_match('/minimax-h3-image/i', $model) === 1;
    }

    public static function nearestQwenImage21Size(string $size): string
    {
        return self::nearestSize($size, self::QWEN_SIZES);
    }

    public static function nearestMinimaxH3ImageSize(string $size): string
    {
        return self::nearestSize($size, self::MINIMAX_SIZES);
    }

    public static function transparentPrompt(string $description): string
    {
        $trimmed = rtrim(trim($description), '.');

        return "This is an RGBA image with transparency. {$trimmed}. The image has alpha channel and the background is transparent.";
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function generate(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        $body = [
            'model' => $model,
            'prompt' => (string) $params['prompt'],
            'n' => (int) ($params['n'] ?? 1),
            'response_format' => 'b64_json',
        ];
        $size = self::resolveSize(is_string($params['size'] ?? null) ? $params['size'] : null, $model) ?? self::defaultSizeFor($model);
        if ($size !== null) {
            $body['size'] = $size;
        }
        $data = $this->call($cfg, '/v1/images/generations', ['json' => $body]);

        return ['images' => self::mapImages($data['data'] ?? [], 'image/png'), 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function generateImage(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        $isH3 = self::isMinimaxH3Image($model);
        if ($isH3) {
            self::assertH3Controls($params, $model);
        }
        $body = [
            'model' => $model,
            'prompt' => (string) $params['prompt'],
            'n' => (int) ($params['count'] ?? 1),
            'response_format' => 'b64_json',
        ];
        $size = self::sizeFromDimensions($params, $model) ?? self::defaultSizeFor($model);
        if ($size !== null) {
            $body['size'] = $size;
        }
        if (! $isH3) {
            if (! empty($params['negativePrompt'])) {
                $body['negative_prompt'] = $params['negativePrompt'];
            }
            if (isset($params['steps'])) {
                $body['num_inference_steps'] = $params['steps'];
            }
            if (isset($params['guidanceScale'])) {
                $body['true_cfg_scale'] = $params['guidanceScale'];
            }
        }
        if (isset($params['seed'])) {
            $body['seed'] = $params['seed'];
        }
        $data = $this->call($cfg, '/v1/images/generations', ['json' => $body]);

        return ['images' => self::mapImages($data['data'] ?? [], 'image/png', isset($params['seed']) ? (int) $params['seed'] : null), 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function edit(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        if (self::isMinimaxH3Image($model) && array_key_exists('mask', $params) && $params['mask'] !== null) {
            throw new RuntimeException("{$model} has no masked editing — its edits API has no mask field. Describe the edit in the prompt and pass reference images instead.");
        }
        $refs = [$params['image']];
        foreach (is_array($params['images'] ?? null) ? $params['images'] : [] as $extra) {
            $refs[] = $extra;
        }
        $cap = self::isQwenImage21($model) ? self::QWEN_MAX_REFS : (self::isMinimaxH3Image($model) ? self::MINIMAX_MAX_REFS : null);
        if ($cap !== null && count($refs) > $cap) {
            throw new RuntimeException("{$model} accepts at most {$cap} reference images per edit; got ".count($refs).' (image + images).');
        }

        $multipart = [
            ['name' => 'model', 'contents' => $model],
            ['name' => 'prompt', 'contents' => (string) $params['prompt']],
            ['name' => 'response_format', 'contents' => 'b64_json'],
        ];
        if (isset($params['n'])) {
            $multipart[] = ['name' => 'n', 'contents' => (string) $params['n']];
        }
        $size = self::resolveSize(is_string($params['size'] ?? null) ? $params['size'] : null, $model) ?? self::defaultSizeFor($model);
        if ($size !== null) {
            $multipart[] = ['name' => 'size', 'contents' => $size];
        }
        foreach ($refs as $i => $ref) {
            [$bytes, $mime, $ext] = self::decodeImage((string) $ref);
            $multipart[] = ['name' => 'image', 'contents' => $bytes, 'filename' => "image-{$i}.{$ext}", 'headers' => ['Content-Type' => $mime]];
        }
        if (! empty($params['mask'])) {
            [$bytes, $mime, $ext] = self::decodeImage((string) $params['mask']);
            $multipart[] = ['name' => 'mask_image', 'contents' => $bytes, 'filename' => "mask.{$ext}", 'headers' => ['Content-Type' => $mime]];
        }

        $data = $this->call($cfg, '/v1/images/edits', ['multipart' => $multipart]);

        return ['images' => self::mapImages($data['data'] ?? [], 'image/png'), 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function imageToImage(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = (string) ($params['model'] ?? $cfg['defaultModel']);
        $isH3 = self::isMinimaxH3Image($model);
        if ($isH3) {
            self::assertH3Controls($params, $model);
            if (isset($params['outputFormat']) && $params['outputFormat'] !== 'png') {
                throw new RuntimeException("{$model} always returns PNG — output_format is not supported.");
            }
        }
        $multipart = [
            ['name' => 'model', 'contents' => $model],
            ['name' => 'prompt', 'contents' => (string) $params['prompt']],
            ['name' => 'response_format', 'contents' => 'b64_json'],
        ];
        if (isset($params['count'])) {
            $multipart[] = ['name' => 'n', 'contents' => (string) $params['count']];
        }
        $size = self::sizeFromDimensions($params, $model) ?? self::defaultSizeFor($model);
        if ($size !== null) {
            $multipart[] = ['name' => 'size', 'contents' => $size];
        }
        if (! $isH3) {
            if (! empty($params['outputFormat'])) {
                $multipart[] = ['name' => 'output_format', 'contents' => (string) $params['outputFormat']];
            }
            if (! empty($params['negativePrompt'])) {
                $multipart[] = ['name' => 'negative_prompt', 'contents' => (string) $params['negativePrompt']];
            }
            if (isset($params['steps'])) {
                $multipart[] = ['name' => 'num_inference_steps', 'contents' => (string) $params['steps']];
            }
            if (isset($params['guidanceScale'])) {
                $multipart[] = ['name' => 'guidance_scale', 'contents' => (string) $params['guidanceScale']];
            }
        }
        if (isset($params['seed'])) {
            $multipart[] = ['name' => 'seed', 'contents' => (string) $params['seed']];
        }
        [$bytes, $mime, $ext] = self::decodeImage((string) ($params['image'] ?? ''));
        $multipart[] = ['name' => 'image', 'contents' => $bytes, 'filename' => "image.{$ext}", 'headers' => ['Content-Type' => $mime]];

        $data = $this->call($cfg, '/v1/images/edits', ['multipart' => $multipart]);
        $outMime = match ($params['outputFormat'] ?? null) {
            'jpeg' => 'image/jpeg',
            'webp' => 'image/webp',
            default => 'image/png',
        };

        return ['images' => self::mapImages($data['data'] ?? [], $outMime, isset($params['seed']) ? (int) $params['seed'] : null), 'model' => $model];
    }

    /** @param array<string,string> $table */
    private static function nearestSize(string $size, array $table): string
    {
        if (preg_match('/^(\d+)x(\d+)$/', trim($size), $m) !== 1) {
            return $size;
        }
        $w = (int) $m[1];
        $h = (int) $m[2];
        if ($w <= 0 || $h <= 0) {
            return $size;
        }
        $target = log($w / $h);
        $best = $table['1:1'];
        $bestDist = INF;
        foreach ($table as $native) {
            [$nw, $nh] = array_map('intval', explode('x', $native));
            $dist = abs(log($nw / $nh) - $target);
            if ($dist < $bestDist) {
                $bestDist = $dist;
                $best = $native;
            }
        }

        return $best;
    }

    private static function resolveSize(?string $size, string $model): ?string
    {
        if ($size === null || $size === '') {
            return null;
        }
        if (self::isQwenImage21($model)) {
            return self::nearestQwenImage21Size($size);
        }
        if (self::isMinimaxH3Image($model)) {
            return self::nearestMinimaxH3ImageSize($size);
        }

        return $size;
    }

    /** @param array<string,mixed> $params */
    private static function sizeFromDimensions(array $params, string $model): ?string
    {
        if (! empty($params['width']) && ! empty($params['height'])) {
            return self::resolveSize($params['width'].'x'.$params['height'], $model);
        }
        if (! empty($params['aspectRatio']) && (self::isQwenImage21($model) || self::isMinimaxH3Image($model))) {
            $table = self::isQwenImage21($model) ? self::QWEN_SIZES : self::MINIMAX_SIZES;
            $ar = trim((string) $params['aspectRatio']);
            if (isset($table[$ar])) {
                return $table[$ar];
            }
            $parts = explode(':', $ar);
            $w = (int) $parts[0];
            $h = (int) ($parts[1] ?? 0);
            if ($w > 0 && $h > 0) {
                return self::nearestSize("{$w}x{$h}", $table);
            }
        }

        return null;
    }

    private static function defaultSizeFor(string $model): ?string
    {
        return self::isMinimaxH3Image($model) ? self::MINIMAX_DEFAULT_SIZE : null;
    }

    /** @param array<string,mixed> $params */
    private static function assertH3Controls(array $params, string $model): void
    {
        if (array_key_exists('steps', $params) && $params['steps'] !== null && $params['steps'] !== self::MINIMAX_STEPS) {
            throw new RuntimeException("{$model} accepts ".self::MINIMAX_STEPS.' inference steps or none (it is distilled to 6 NFEs) — got '.$params['steps'].'.');
        }
        if (array_key_exists('guidanceScale', $params) && $params['guidanceScale'] !== null && $params['guidanceScale'] !== self::MINIMAX_GUIDANCE) {
            throw new RuntimeException("{$model} accepts a guidance scale of ".self::MINIMAX_GUIDANCE.' or none (no classifier-free guidance) — got '.$params['guidanceScale'].'.');
        }
        if (array_key_exists('negativePrompt', $params) && $params['negativePrompt'] !== null) {
            throw new RuntimeException("{$model} has no negative-prompt support — the server rejects the field.");
        }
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

    /** @return list<array<string,mixed>> */
    private static function mapImages(mixed $items, string $mimeType, ?int $seed = null): array
    {
        $out = [];
        foreach (is_array($items) ? $items : [] as $item) {
            if (! is_array($item)) {
                continue;
            }
            $row = ['mimeType' => $mimeType];
            if (is_string($item['b64_json'] ?? null) && $item['b64_json'] !== '') {
                $row['base64'] = $item['b64_json'];
            }
            if (is_string($item['url'] ?? null) && $item['url'] !== '') {
                $row['url'] = $item['url'];
            }
            if (is_string($item['revised_prompt'] ?? null) && $item['revised_prompt'] !== '') {
                $row['revisedPrompt'] = $item['revised_prompt'];
            }
            if ($seed !== null) {
                $row['seed'] = $seed;
            }
            $out[] = $row;
        }

        return $out;
    }

    /** @return array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int} */
    private function resolveConfig(): array
    {
        $rawBase = $this->config['baseUrl'] ?? (getenv('VLLM_OMNI_BASE_URL') ?: null);
        if (! is_string($rawBase) || trim($rawBase) === '') {
            throw new RuntimeException('VLLM_OMNI_BASE_URL is not set — vLLM-Omni image generation is disabled. vLLM-Omni server URL — The base URL of your own vLLM-Omni server (started with `vllm serve <model> --omni --port <port>`), without the /v1 path. Get it at https://github.com/vllm-project/vllm-omni and add it to api/.env.', 503);
        }
        $key = $this->config['apiKey'] ?? (getenv('VLLM_OMNI_API_KEY') ?: null);

        return [
            'baseUrl' => (string) preg_replace('/\/v1$/', '', rtrim(trim($rawBase), '/')),
            'apiKey' => is_string($key) && $key !== '' ? $key : null,
            'defaultModel' => (string) ($this->config['defaultModel'] ?? (getenv('VLLM_OMNI_MODEL') ?: self::QWEN_IMAGE_2_1_MODEL)),
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
        ];
    }

    /**
     * @param  array{baseUrl:string,apiKey:?string,defaultModel:string,timeoutMs:int}  $cfg
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    private function call(array $cfg, string $path, array $options): array
    {
        $url = $cfg['baseUrl'].$path;
        $headers = [];
        if ($cfg['apiKey'] !== null) {
            $headers['Authorization'] = 'Bearer '.$cfg['apiKey'];
        }
        $options['headers'] = $headers;
        $options['timeout'] = $cfg['timeoutMs'] / 1000.0;
        $options['http_errors'] = false;
        try {
            $response = $this->http->request('POST', $url, $options);
        } catch (GuzzleException $e) {
            throw new RuntimeException("vLLM-Omni request to {$url} failed: ".$e->getMessage(), 0, $e);
        }
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed)) {
                $msg = $parsed['error']['message'] ?? ($parsed['message'] ?? (is_string($parsed['detail'] ?? null) ? $parsed['detail'] : null));
                if (is_string($msg) && $msg !== '') {
                    $detail = $msg;
                }
            } elseif (strlen($text) > 0 && strlen($text) < 300) {
                $detail = $text;
            }
            throw new RuntimeException("vLLM-Omni Images API error ({$status}): {$detail}", $status);
        }
        $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }
}
