<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;

final readonly class OpenAISpeech
{
    /** @var array<string,string> */
    private const array FORMAT_CONTENT_TYPES = [
        'mp3' => 'audio/mpeg', 'opus' => 'audio/opus', 'aac' => 'audio/aac',
        'flac' => 'audio/flac', 'wav' => 'audio/wav', 'pcm' => 'audio/pcm',
    ];

    /** @var list<int> */
    private const array RETRYABLE = [429, 503, 529];

    public string $name;

    private string $apiKey;

    private string $baseUrl;

    private string $defaultTTSModel;

    private string $defaultSTTModel;

    private string $defaultVoice;

    private string $defaultResponseFormat;

    private float $defaultSpeed;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'openai';
        $this->apiKey = (string) ($config['apiKey'] ?? (getenv('OPENAI_API_KEY') ?: ''));
        $this->baseUrl = rtrim((string) ($config['baseUrl'] ?? (getenv('OPENAI_BASE_URL') ?: 'https://api.openai.com')), '/');
        $this->defaultTTSModel = (string) ($config['defaultTTSModel'] ?? 'tts-1');
        $this->defaultSTTModel = (string) ($config['defaultSTTModel'] ?? 'whisper-1');
        $this->defaultVoice = (string) ($config['defaultVoice'] ?? 'alloy');
        $this->defaultResponseFormat = (string) ($config['defaultResponseFormat'] ?? 'mp3');
        $this->defaultSpeed = (float) ($config['defaultSpeed'] ?? 1.0);
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{audio:string,contentType:string}
     */
    public function synthesize(array $params): array
    {
        $format = (string) ($params['responseFormat'] ?? $this->defaultResponseFormat);
        $body = [
            'model' => (string) ($params['model'] ?? $this->defaultTTSModel),
            'input' => (string) $params['input'],
            'voice' => (string) ($params['voice'] ?? $this->defaultVoice),
            'response_format' => $format,
            'speed' => (float) ($params['speed'] ?? $this->defaultSpeed),
        ];
        if (isset($params['instructions'])) {
            $body['instructions'] = (string) $params['instructions'];
        }
        $res = $this->requestWithRetry($this->baseUrl.'/v1/audio/speech', [
            'headers' => ['Content-Type' => 'application/json', 'Authorization' => 'Bearer '.$this->apiKey],
            'json' => $body,
        ]);
        $ct = self::FORMAT_CONTENT_TYPES[$format] ?? ($res->getHeaderLine('content-type') ?: 'application/octet-stream');

        return ['audio' => (string) $res->getBody(), 'contentType' => $ct];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function transcribe(array $params): array
    {
        $format = (string) ($params['responseFormat'] ?? 'verbose_json');
        $multipart = [
            ['name' => 'file', 'contents' => (string) ($params['audio'] ?? ''), 'filename' => (string) ($params['filename'] ?? 'audio.wav')],
            ['name' => 'model', 'contents' => (string) ($params['model'] ?? $this->defaultSTTModel)],
            ['name' => 'response_format', 'contents' => $format],
        ];
        if (isset($params['language'])) {
            $multipart[] = ['name' => 'language', 'contents' => (string) $params['language']];
        }
        if (isset($params['prompt'])) {
            $multipart[] = ['name' => 'prompt', 'contents' => (string) $params['prompt']];
        }
        if (isset($params['temperature'])) {
            $multipart[] = ['name' => 'temperature', 'contents' => (string) $params['temperature']];
        }
        $gran = $params['timestampGranularity'] ?? null;
        if ($gran === 'word' || $gran === 'both') {
            $multipart[] = ['name' => 'timestamp_granularities[]', 'contents' => 'word'];
        }
        if ($gran === 'segment' || $gran === 'both') {
            $multipart[] = ['name' => 'timestamp_granularities[]', 'contents' => 'segment'];
        }
        $res = $this->requestWithRetry($this->baseUrl.'/v1/audio/transcriptions', [
            'headers' => ['Authorization' => 'Bearer '.$this->apiKey],
            'multipart' => $multipart,
        ]);
        $raw = (string) $res->getBody();
        if (in_array($format, ['text', 'srt', 'vtt'], true)) {
            return ['text' => $raw];
        }
        $data = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

        return self::mapTranscription(is_array($data) ? $data : [], true);
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function translate(array $params): array
    {
        $format = (string) ($params['responseFormat'] ?? 'verbose_json');
        $multipart = [
            ['name' => 'file', 'contents' => (string) ($params['audio'] ?? ''), 'filename' => (string) ($params['filename'] ?? 'audio.wav')],
            ['name' => 'model', 'contents' => (string) ($params['model'] ?? $this->defaultSTTModel)],
            ['name' => 'response_format', 'contents' => $format],
        ];
        if (isset($params['prompt'])) {
            $multipart[] = ['name' => 'prompt', 'contents' => (string) $params['prompt']];
        }
        if (isset($params['temperature'])) {
            $multipart[] = ['name' => 'temperature', 'contents' => (string) $params['temperature']];
        }
        $res = $this->requestWithRetry($this->baseUrl.'/v1/audio/translations', [
            'headers' => ['Authorization' => 'Bearer '.$this->apiKey],
            'multipart' => $multipart,
        ]);
        $raw = (string) $res->getBody();
        if (in_array($format, ['text', 'srt', 'vtt'], true)) {
            return ['text' => $raw];
        }
        $data = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);

        return self::mapTranscription(is_array($data) ? $data : [], false);
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private static function mapTranscription(array $data, bool $includeWords): array
    {
        $out = ['text' => (string) ($data['text'] ?? '')];
        if (isset($data['language'])) {
            $out['language'] = (string) $data['language'];
        }
        if (isset($data['duration'])) {
            $out['duration'] = $data['duration'];
        }
        if (is_array($data['segments'] ?? null)) {
            $out['segments'] = array_map(static fn (array $s): array => [
                'id' => $s['id'], 'start' => $s['start'], 'end' => $s['end'], 'text' => $s['text'],
            ], array_values(array_filter($data['segments'], 'is_array')));
        }
        if ($includeWords && is_array($data['words'] ?? null)) {
            $out['words'] = array_map(static fn (array $w): array => [
                'word' => $w['word'], 'start' => $w['start'], 'end' => $w['end'],
            ], array_values(array_filter($data['words'], 'is_array')));
        }

        return $out;
    }

    /** @param array<string,mixed> $options */
    private function requestWithRetry(string $url, array $options): ResponseInterface
    {
        $options['http_errors'] = false;
        $response = null;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            $response = $this->http->request('POST', $url, $options);
            $status = $response->getStatusCode();
            if (in_array($status, self::RETRYABLE, true) && $attempt < 3) {
                $ra = $response->getHeaderLine('retry-after');
                $delay = ($ra !== '' && is_numeric($ra)) ? min((int) $ra * 1000, 60000) : min(1000 * (2 ** $attempt), 30000);
                if ($this->sleepMs !== null) {
                    ($this->sleepMs)($delay);
                } else {
                    usleep($delay * 1000);
                }

                continue;
            }
            break;
        }
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            $raw = (string) $response->getBody();
            $detail = "HTTP {$status}";
            $parsed = json_decode($raw, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $detail = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($raw) > 0 && strlen($raw) < 200) {
                $detail = $raw;
            }
            throw new RuntimeException("OpenAI Speech API error: {$detail}", $status);
        }

        return $response;
    }
}
