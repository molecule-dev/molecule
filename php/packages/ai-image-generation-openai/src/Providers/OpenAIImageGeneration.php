<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;

final readonly class OpenAIImageGeneration
{
    public string $name;

    private string $apiKey;

    private string $defaultModel;

    private string $baseUrl;

    private string $defaultSize;

    private ?string $defaultQuality;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'openai';
        $this->apiKey = (string) ($config['apiKey'] ?? (getenv('OPENAI_API_KEY') ?: ''));
        $this->defaultModel = (string) ($config['defaultModel'] ?? 'gpt-image-1');
        $this->baseUrl = rtrim((string) ($config['baseUrl'] ?? (getenv('OPENAI_BASE_URL') ?: 'https://api.openai.com')), '/');
        $this->defaultSize = (string) ($config['defaultSize'] ?? '1024x1024');
        $this->defaultQuality = is_string($config['defaultQuality'] ?? null) ? $config['defaultQuality'] : null;
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function generate(array $params): array
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $body = [
            'model' => $model,
            'prompt' => (string) $params['prompt'],
            'n' => (int) ($params['n'] ?? 1),
            'size' => self::normalizeSize((string) ($params['size'] ?? $this->defaultSize), $model),
        ];
        if (str_starts_with($model, 'gpt-image')) {
            $body['output_format'] = 'png';
        } elseif (($params['responseFormat'] ?? null) === 'base64') {
            $body['response_format'] = 'b64_json';
        }
        $quality = $params['quality'] ?? $this->defaultQuality;
        if (is_string($quality) && $quality !== '') {
            $body['quality'] = $quality;
        }

        $data = $this->callWithRetry('/v1/images/generations', [
            'headers' => ['Content-Type' => 'application/json', 'Authorization' => 'Bearer '.$this->apiKey],
            'json' => $body,
        ]);

        return ['images' => self::mapImages($data['data'] ?? []), 'model' => $model];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function edit(array $params): array
    {
        $model = (string) ($params['model'] ?? $this->defaultModel);
        $multipart = [
            ['name' => 'model', 'contents' => $model],
            ['name' => 'prompt', 'contents' => (string) $params['prompt']],
        ];
        if (isset($params['n'])) {
            $multipart[] = ['name' => 'n', 'contents' => (string) $params['n']];
        }
        if (is_string($params['size'] ?? null) && $params['size'] !== '') {
            $multipart[] = ['name' => 'size', 'contents' => $params['size']];
        }
        $multipart[] = [
            'name' => 'image',
            'contents' => self::decodeImage($params['image'] ?? ''),
            'filename' => 'image.png',
            'headers' => ['Content-Type' => 'image/png'],
        ];
        if (isset($params['mask']) && $params['mask'] !== '') {
            $multipart[] = [
                'name' => 'mask',
                'contents' => self::decodeImage($params['mask']),
                'filename' => 'mask.png',
                'headers' => ['Content-Type' => 'image/png'],
            ];
        }

        $data = $this->callWithRetry('/v1/images/edits', [
            'headers' => ['Authorization' => 'Bearer '.$this->apiKey],
            'multipart' => $multipart,
        ]);

        return ['images' => self::mapImages($data['data'] ?? []), 'model' => $model];
    }

    public static function normalizeSize(string $size, string $model): string
    {
        if (str_starts_with($model, 'gpt-image')) {
            if (in_array($size, ['1024x1024', '1024x1536', '1536x1024', 'auto'], true)) {
                return $size;
            }
            $parts = explode('x', $size);
            $w = (int) $parts[0];
            $h = (int) ($parts[1] ?? 0);
            if ($w <= 0 || $h <= 0) {
                return '1024x1024';
            }

            return $w > $h ? '1536x1024' : ($h > $w ? '1024x1536' : '1024x1024');
        }
        if (str_starts_with($model, 'dall-e-3')) {
            if (in_array($size, ['1024x1024', '1024x1792', '1792x1024'], true)) {
                return $size;
            }
            $parts = explode('x', $size);
            $w = (int) $parts[0];
            $h = (int) ($parts[1] ?? 0);
            if ($w <= 0 || $h <= 0) {
                return '1024x1024';
            }

            return $w > $h ? '1792x1024' : ($h > $w ? '1024x1792' : '1024x1024');
        }

        return $size;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    private function callWithRetry(string $path, array $options): array
    {
        $options['http_errors'] = false;
        $response = null;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            $response = $this->http->request('POST', $this->baseUrl.$path, $options);
            $status = $response->getStatusCode();
            if (in_array($status, [429, 503, 529], true) && $attempt < 3) {
                $retryAfter = $response->getHeaderLine('retry-after');
                $delayMs = ($retryAfter !== '' && is_numeric($retryAfter))
                    ? min((int) $retryAfter * 1000, 60000)
                    : min(1000 * (2 ** $attempt), 30000);
                if ($this->sleepMs !== null) {
                    ($this->sleepMs)($delayMs);
                } else {
                    usleep($delayMs * 1000);
                }

                continue;
            }
            break;
        }
        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = "HTTP {$status}";
            $parsed = json_decode($raw, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $detail = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($raw) > 0 && strlen($raw) < 200) {
                $detail = $raw;
            }
            throw new RuntimeException("OpenAI Images API error: {$detail}", $status);
        }
        $decoded = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private static function decodeImage(mixed $input): string
    {
        if (! is_string($input)) {
            return '';
        }
        $decoded = base64_decode($input, true);

        return $decoded !== false ? $decoded : $input;
    }

    /**
     * @return list<array<string,mixed>>
     */
    private static function mapImages(mixed $items): array
    {
        $out = [];
        foreach (is_array($items) ? $items : [] as $item) {
            if (! is_array($item)) {
                continue;
            }
            $row = [];
            if (is_string($item['url'] ?? null) && $item['url'] !== '') {
                $row['url'] = $item['url'];
            }
            if (is_string($item['b64_json'] ?? null) && $item['b64_json'] !== '') {
                $row['base64'] = $item['b64_json'];
            }
            if (is_string($item['revised_prompt'] ?? null) && $item['revised_prompt'] !== '') {
                $row['revisedPrompt'] = $item['revised_prompt'];
            }
            $out[] = $row;
        }

        return $out;
    }
}
