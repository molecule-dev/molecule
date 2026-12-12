<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use RuntimeException;

final readonly class MiniMaxImageGeneration
{
    public const string DEFAULT_BASE_URL = 'https://api.minimax.io';

    public const string DEFAULT_MODEL = 'MiniMax-H3-Image';

    /** @var list<string> */
    public const array MODELS = ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'];

    public const int MAX_REFERENCE_IMAGES = 16;

    public const int DEFAULT_TIMEOUT_MS = 610000;

    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'minimax';
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function generate(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = self::resolveModel((string) ($params['model'] ?? $cfg['defaultModel']));
        $body = [
            'model' => $model,
            'prompt' => (string) $params['prompt'],
            'n' => self::resolveCount($params['n'] ?? null),
        ];
        $size = self::resolveSize(is_string($params['size'] ?? null) ? $params['size'] : null);
        if ($size !== null) {
            $body['size'] = $size;
        }
        if (($params['responseFormat'] ?? null) === 'base64') {
            $body['response_format'] = 'b64_json';
        }
        if ($cfg['disablePromptEnhanced']) {
            $body['disable_prompt_enhanced'] = true;
        }
        $data = $this->callJson($cfg, '/v1/images/generations', $body);

        return self::collectImages($data, $model);
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    public function edit(array $params): array
    {
        $cfg = $this->resolveConfig();
        $model = self::resolveModel((string) ($params['model'] ?? $cfg['defaultModel']));
        if (array_key_exists('mask', $params) && $params['mask'] !== null) {
            throw new RuntimeException('MiniMax H3-Image has no masked editing — the edits API rejects a mask with HTTP 400. Describe the edit in the prompt instead.', 400);
        }
        $refs = [$params['image']];
        foreach (is_array($params['images'] ?? null) ? $params['images'] : [] as $extra) {
            $refs[] = $extra;
        }
        if (count($refs) > self::MAX_REFERENCE_IMAGES) {
            throw new RuntimeException('MiniMax H3-Image accepts at most '.self::MAX_REFERENCE_IMAGES.' reference images per edit; got '.count($refs).' (image + images).', 400);
        }
        $body = [
            'model' => $model,
            'prompt' => (string) $params['prompt'],
            'n' => self::resolveCount($params['n'] ?? null),
            'images' => array_map(static fn (mixed $r): array => ['image_url' => self::toImageUrl((string) $r)], $refs),
        ];
        $size = self::resolveSize(is_string($params['size'] ?? null) ? $params['size'] : null);
        if ($size !== null) {
            $body['size'] = $size;
        }
        if (($params['responseFormat'] ?? null) === 'base64') {
            $body['response_format'] = 'b64_json';
        }
        if ($cfg['disablePromptEnhanced']) {
            $body['disable_prompt_enhanced'] = true;
        }
        $data = $this->callJson($cfg, '/v1/images/edits', $body);

        return self::collectImages($data, $model);
    }

    public static function toImageUrl(string $input): string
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

    /**
     * @param  array<string,mixed>  $data
     * @return array{images:list<array<string,mixed>>,model:string}
     */
    private static function collectImages(array $data, string $model): array
    {
        $images = [];
        $failures = [];
        foreach (is_array($data['data'] ?? null) ? $data['data'] : [] as $item) {
            if (! is_array($item)) {
                continue;
            }
            if (! empty($item['error'])) {
                $err = is_array($item['error']) ? $item['error'] : [];
                $code = isset($err['code']) ? (string) $err['code'] : 'no code';
                $msg = is_string($err['message'] ?? null) ? $err['message'] : 'no message';
                $failures[] = "[{$code}] {$msg}";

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
            $images[] = $row;
        }
        if ($images === []) {
            $detail = $failures !== [] ? implode('; ', $failures) : 'data[] was empty';
            throw new RuntimeException('MiniMax Images API returned '.count($failures)." failed image(s) and no successes: {$detail}.", 502);
        }

        return ['images' => $images, 'model' => $model];
    }

    private static function resolveModel(string $model): string
    {
        if (! in_array($model, self::MODELS, true)) {
            throw new RuntimeException('"model" must be one of: '.implode(', ', self::MODELS)." (got \"{$model}\").", 400);
        }

        return $model;
    }

    private static function resolveCount(mixed $n): int
    {
        if ($n === null) {
            return 1;
        }
        if (! is_int($n) || $n < 1 || $n > 10) {
            throw new RuntimeException('"n" must be an integer between 1 and 10 (got '.(is_scalar($n) ? (string) $n : 'invalid').').', 400);
        }

        return $n;
    }

    private static function resolveSize(?string $size): ?string
    {
        if ($size === null || $size === 'auto') {
            return null;
        }
        $trimmed = trim($size);
        if (preg_match('/^\d+x\d+$/', $trimmed) !== 1) {
            throw new RuntimeException("\"size\" must be a \"WIDTHxHEIGHT\" string or \"auto\" (got \"{$size}\").", 400);
        }

        return $trimmed;
    }

    /** @return array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int,disablePromptEnhanced:bool} */
    private function resolveConfig(): array
    {
        $key = $this->config['apiKey'] ?? (getenv('MINIMAX_API_KEY') ?: null);
        if (! is_string($key) || trim($key) === '') {
            throw new RuntimeException('MINIMAX_API_KEY is not set — MiniMax image generation is disabled. MiniMax API key — Create an interface key in the MiniMax platform user center. Get it at https://platform.minimax.io/ and add it to api/.env.', 503);
        }
        $rawBase = (string) ($this->config['baseUrl'] ?? (getenv('MINIMAX_BASE_URL') ?: self::DEFAULT_BASE_URL));
        $baseUrl = (string) preg_replace('/\/v1$/', '', rtrim(trim($rawBase), '/'));

        return [
            'baseUrl' => $baseUrl,
            'apiKey' => $key,
            'defaultModel' => (string) ($this->config['defaultModel'] ?? (getenv('MINIMAX_IMAGE_MODEL') ?: self::DEFAULT_MODEL)),
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
            'disablePromptEnhanced' => ($this->config['disablePromptEnhanced'] ?? false) === true,
        ];
    }

    /**
     * @param  array{baseUrl:string,apiKey:string,defaultModel:string,timeoutMs:int,disablePromptEnhanced:bool}  $cfg
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    private function callJson(array $cfg, string $path, array $body): array
    {
        $url = $cfg['baseUrl'].$path;
        try {
            $response = $this->http->request('POST', $url, [
                'headers' => ['Content-Type' => 'application/json', 'Authorization' => 'Bearer '.$cfg['apiKey']],
                'json' => $body,
                'timeout' => $cfg['timeoutMs'] / 1000.0,
                'http_errors' => false,
            ]);
        } catch (GuzzleException $e) {
            throw new RuntimeException("MiniMax request to {$url} failed: ".$e->getMessage(), 0, $e);
        }
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $detail = "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $detail = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($text) > 0 && strlen($text) < 300) {
                $detail = $text;
            }
            throw new RuntimeException("MiniMax Images API error ({$status}): {$detail}", $status);
        }
        try {
            $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);
        } catch (\JsonException $e) {
            throw new RuntimeException("MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP {$status}): ".$e->getMessage(), 502, $e);
        }

        return is_array($decoded) ? $decoded : [];
    }
}
