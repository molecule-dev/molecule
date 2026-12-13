<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use InvalidArgumentException;
use RuntimeException;

final readonly class StabilityImageGeneration
{
    public const string DEFAULT_MODEL = 'sd3.5-large';

    public const string DEFAULT_BASE_URL = 'https://api.stability.ai';

    /** @var list<string> */
    private const array SD3_MODELS = ['sd3.5-large', 'sd3.5-large-turbo', 'sd3.5-medium', 'sd3-large', 'sd3-large-turbo', 'sd3-medium'];

    /** @var list<int> */
    private const array RETRYABLE = [429, 500, 502, 503, 529];

    public string $name;

    private string $apiKey;

    private string $defaultModel;

    private string $baseUrl;

    private int $maxRetries;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'stability';
        $key = $config['apiKey'] ?? (getenv('STABILITY_API_KEY') ?: null);
        if (! is_string($key) || $key === '') {
            throw new InvalidArgumentException('Stability AI API key is required. Set STABILITY_API_KEY or pass apiKey in config.');
        }
        $this->apiKey = $key;
        $this->defaultModel = (string) ($config['defaultModel'] ?? self::DEFAULT_MODEL);
        $this->baseUrl = rtrim((string) ($config['baseUrl'] ?? (getenv('STABILITY_BASE_URL') ?: self::DEFAULT_BASE_URL)), '/');
        $this->maxRetries = is_int($config['maxRetries'] ?? null) ? $config['maxRetries'] : 3;
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function generate(array $params): array
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $endpoint = $this->endpointFor($model);
        $outputFormat = (string) ($params['outputFormat'] ?? 'png');
        $count = (int) ($params['count'] ?? 1);
        $isSd3 = in_array($model, self::SD3_MODELS, true);
        $images = [];

        for ($i = 0; $i < $count; $i++) {
            $fields = [['name' => 'prompt', 'contents' => (string) $params['prompt']]];
            if (! empty($params['negativePrompt'])) {
                $fields[] = ['name' => 'negative_prompt', 'contents' => (string) $params['negativePrompt']];
            }
            if ($isSd3) {
                $fields[] = ['name' => 'model', 'contents' => $model];
            }
            if (! empty($params['aspectRatio'])) {
                $fields[] = ['name' => 'aspect_ratio', 'contents' => (string) $params['aspectRatio']];
            } elseif (! empty($params['width']) || ! empty($params['height'])) {
                if ($model === 'core' || $model === 'ultra') {
                    $fields[] = ['name' => 'aspect_ratio', 'contents' => self::dimensionsToAspectRatio((int) ($params['width'] ?? 1024), (int) ($params['height'] ?? 1024))];
                } else {
                    if (! empty($params['width'])) {
                        $fields[] = ['name' => 'width', 'contents' => (string) $params['width']];
                    }
                    if (! empty($params['height'])) {
                        $fields[] = ['name' => 'height', 'contents' => (string) $params['height']];
                    }
                }
            }
            if (isset($params['seed'])) {
                $fields[] = ['name' => 'seed', 'contents' => (string) ((int) $params['seed'] + $i)];
            }
            if (isset($params['guidanceScale'])) {
                $fields[] = ['name' => 'cfg_scale', 'contents' => (string) $params['guidanceScale']];
            }
            if (isset($params['steps']) && $isSd3) {
                $fields[] = ['name' => 'steps', 'contents' => (string) $params['steps']];
            }
            if (! empty($params['stylePreset']) && ! $isSd3) {
                $fields[] = ['name' => 'style_preset', 'contents' => (string) $params['stylePreset']];
            }
            $fields[] = ['name' => 'output_format', 'contents' => $outputFormat];

            $images[] = $this->sendAndParse($endpoint, $fields, $outputFormat);
        }

        return ['images' => $images, 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function imageToImage(array $params): array
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $endpoint = $this->baseUrl.'/v2beta/stable-image/generate/sd3';
        $outputFormat = (string) ($params['outputFormat'] ?? 'png');
        $count = (int) ($params['count'] ?? 1);
        $rawImg = self::decodeImage($params['image'] ?? '');
        $images = [];

        for ($i = 0; $i < $count; $i++) {
            $fields = [
                ['name' => 'prompt', 'contents' => (string) $params['prompt']],
                ['name' => 'mode', 'contents' => 'image-to-image'],
                ['name' => 'image', 'contents' => $rawImg, 'filename' => 'image.png'],
            ];
            if (in_array($model, self::SD3_MODELS, true)) {
                $fields[] = ['name' => 'model', 'contents' => $model];
            }
            if (isset($params['strength'])) {
                $fields[] = ['name' => 'strength', 'contents' => (string) $params['strength']];
            }
            if (! empty($params['negativePrompt'])) {
                $fields[] = ['name' => 'negative_prompt', 'contents' => (string) $params['negativePrompt']];
            }
            if (isset($params['seed'])) {
                $fields[] = ['name' => 'seed', 'contents' => (string) ((int) $params['seed'] + $i)];
            }
            $fields[] = ['name' => 'output_format', 'contents' => $outputFormat];
            $images[] = $this->sendAndParse($endpoint, $fields, $outputFormat);
        }

        return ['images' => $images, 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function upscale(array $params): array
    {
        $endpoint = $this->baseUrl.'/v2beta/stable-image/upscale/conservative';
        $outputFormat = (string) ($params['outputFormat'] ?? 'png');
        $fields = [
            ['name' => 'image', 'contents' => self::decodeImage($params['image'] ?? ''), 'filename' => 'image.png'],
        ];
        if (! empty($params['prompt'])) {
            $fields[] = ['name' => 'prompt', 'contents' => (string) $params['prompt']];
        }
        if (! empty($params['width'])) {
            $fields[] = ['name' => 'width', 'contents' => (string) $params['width']];
        }
        if (! empty($params['height'])) {
            $fields[] = ['name' => 'height', 'contents' => (string) $params['height']];
        }
        $fields[] = ['name' => 'output_format', 'contents' => $outputFormat];

        return ['images' => [$this->sendAndParse($endpoint, $fields, $outputFormat)], 'model' => 'upscale-conservative'];
    }

    public static function dimensionsToAspectRatio(int $width, int $height): string
    {
        $ratio = $width / $height;
        $supported = [
            ['1:1', 1.0], ['16:9', 16 / 9], ['9:16', 9 / 16],
            ['21:9', 21 / 9], ['9:21', 9 / 21], ['2:3', 2 / 3],
            ['3:2', 3 / 2], ['4:5', 4 / 5], ['5:4', 5 / 4],
        ];
        $closest = '1:1';
        $best = INF;
        foreach ($supported as [$name, $val]) {
            $diff = abs($ratio - $val);
            if ($diff < $best) {
                $best = $diff;
                $closest = $name;
            }
        }

        return $closest;
    }

    private function endpointFor(string $model): string
    {
        return match ($model) {
            'ultra' => $this->baseUrl.'/v2beta/stable-image/generate/ultra',
            'core' => $this->baseUrl.'/v2beta/stable-image/generate/core',
            default => $this->baseUrl.'/v2beta/stable-image/generate/sd3',
        };
    }

    /**
     * @param  list<array{name:string,contents:mixed,filename?:string}>  $multipart
     * @return array<string,mixed>
     */
    private function sendAndParse(string $endpoint, array $multipart, string $outputFormat): array
    {
        $retryAfter = '';
        for ($attempt = 0; $attempt <= $this->maxRetries; $attempt++) {
            if ($attempt > 0) {
                $delay = ($retryAfter !== '' && is_numeric($retryAfter))
                    ? (int) ((float) $retryAfter * 1000)
                    : min(1000 * (2 ** ($attempt - 1)), 30000);
                if ($this->sleepMs !== null) {
                    ($this->sleepMs)($delay);
                } else {
                    usleep($delay * 1000);
                }
            }
            $response = $this->http->request('POST', $endpoint, [
                'headers' => ['Authorization' => 'Bearer '.$this->apiKey, 'Accept' => 'application/json'],
                'multipart' => $multipart,
                'http_errors' => false,
            ]);
            $status = $response->getStatusCode();
            if ($status >= 200 && $status < 300) {
                $ct = $response->getHeaderLine('content-type');
                $mime = 'image/'.($outputFormat === 'jpeg' ? 'jpeg' : $outputFormat);
                $body = (string) $response->getBody();
                if (str_contains($ct, 'application/json')) {
                    $json = json_decode($body, true, flags: JSON_THROW_ON_ERROR);
                    if (! is_array($json) || ! is_string($json['image'] ?? null) || $json['image'] === '') {
                        throw new RuntimeException('Stability AI returned an unexpected response format.');
                    }
                    $out = ['data' => base64_decode($json['image'], true) ?: '', 'mimeType' => $mime, 'base64' => $json['image']];
                    if (isset($json['seed'])) {
                        $out['seed'] = (int) $json['seed'];
                    }

                    return $out;
                }
                $out = ['data' => $body, 'mimeType' => $mime];
                $seed = $response->getHeaderLine('x-seed');
                if ($seed !== '' && is_numeric($seed)) {
                    $out['seed'] = (int) $seed;
                }

                return $out;
            }
            if (! in_array($status, self::RETRYABLE, true) || $attempt === $this->maxRetries) {
                $raw = (string) $response->getBody();
                $parsed = json_decode($raw, true);
                $msg = is_array($parsed) && is_string($parsed['message'] ?? null)
                    ? $parsed['message']
                    : (is_array($parsed) && is_string($parsed['name'] ?? null) ? $parsed['name'] : $response->getReasonPhrase());
                throw new RuntimeException("Stability AI API error ({$status}): {$msg}", $status);
            }
            $retryAfter = $response->getHeaderLine('retry-after');
        }
        throw new RuntimeException('Stability AI API request failed after retries.');
    }

    private static function decodeImage(mixed $input): string
    {
        if (! is_string($input)) {
            return '';
        }
        $decoded = base64_decode($input, true);

        return $decoded !== false ? $decoded : $input;
    }
}
