<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;

final readonly class ElevenLabsSpeech
{
    /** @var array<string,string> */
    private const array FORMAT_CONTENT_TYPES = [
        'mp3_44100_128' => 'audio/mpeg', 'mp3_44100_192' => 'audio/mpeg', 'mp3_22050_32' => 'audio/mpeg',
        'pcm_16000' => 'audio/pcm', 'pcm_22050' => 'audio/pcm', 'pcm_24000' => 'audio/pcm', 'pcm_44100' => 'audio/pcm',
        'ulaw_8000' => 'audio/basic', 'opus' => 'audio/opus', 'aac' => 'audio/aac', 'flac' => 'audio/flac',
    ];

    public string $name;

    private string $apiKey;

    private string $defaultVoiceId;

    private string $defaultModel;

    private string $baseUrl;

    private string $defaultOutputFormat;

    private float $defaultStability;

    private float $defaultSimilarityBoost;

    /** @var (callable(int):void)|null */
    private mixed $sleepMs;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'elevenlabs';
        $this->apiKey = (string) ($config['apiKey'] ?? (getenv('ELEVENLABS_API_KEY') ?: ''));
        $this->defaultVoiceId = (string) ($config['defaultVoiceId'] ?? 'JBFqnCBsd6RMkjVDRZzb');
        $this->defaultModel = (string) ($config['defaultModel'] ?? 'eleven_multilingual_v2');
        $this->baseUrl = rtrim((string) ($config['baseUrl'] ?? (getenv('ELEVENLABS_BASE_URL') ?: 'https://api.elevenlabs.io')), '/');
        $this->defaultOutputFormat = (string) ($config['defaultOutputFormat'] ?? 'mp3_44100_128');
        $this->defaultStability = (float) ($config['defaultStability'] ?? 0.5);
        $this->defaultSimilarityBoost = (float) ($config['defaultSimilarityBoost'] ?? 0.75);
        $this->sleepMs = is_callable($config['sleepMs'] ?? null) ? $config['sleepMs'] : null;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{audio:string,contentType:string}
     */
    public function synthesizeSpeech(array $params): array
    {
        $voiceId = (string) (($params['voiceId'] ?? null) ?: $this->defaultVoiceId);
        $format = (string) ($params['outputFormat'] ?? $this->defaultOutputFormat);
        $url = $this->baseUrl.'/v1/text-to-speech/'.rawurlencode($voiceId).'?output_format='.rawurlencode($format);
        $res = $this->requestWithRetry('POST', $url, $this->buildBody($params));

        return [
            'audio' => (string) $res->getBody(),
            'contentType' => self::FORMAT_CONTENT_TYPES[$format] ?? 'audio/mpeg',
        ];
    }

    /**
     * @param  array<string,mixed>  $params
     * @return iterable<string>
     */
    public function synthesizeStream(array $params): iterable
    {
        $voiceId = (string) (($params['voiceId'] ?? null) ?: $this->defaultVoiceId);
        $format = (string) ($params['outputFormat'] ?? $this->defaultOutputFormat);
        $url = $this->baseUrl.'/v1/text-to-speech/'.rawurlencode($voiceId).'/stream?output_format='.rawurlencode($format);
        $res = $this->requestWithRetry('POST', $url, $this->buildBody($params), true);
        $stream = $res->getBody();
        while (! $stream->eof()) {
            $chunk = $stream->read(4096);
            if ($chunk !== '') {
                yield $chunk;
            }
        }
    }

    /** @return list<array<string,mixed>> */
    public function listVoices(): array
    {
        $res = $this->requestWithRetry('GET', $this->baseUrl.'/v1/voices', null);
        $data = json_decode((string) $res->getBody(), true, flags: JSON_THROW_ON_ERROR);
        $out = [];
        foreach (is_array($data['voices'] ?? null) ? $data['voices'] : [] as $voice) {
            if (! is_array($voice)) {
                continue;
            }
            $out[] = [
                'voiceId' => $voice['voice_id'] ?? '',
                'name' => $voice['name'] ?? '',
                'category' => $voice['category'] ?? null,
                'labels' => $voice['labels'] ?? [],
                'previewUrl' => $voice['preview_url'] ?? null,
            ];
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    private function buildBody(array $params): array
    {
        $settings = [
            'stability' => (float) ($params['stability'] ?? $this->defaultStability),
            'similarity_boost' => (float) ($params['similarityBoost'] ?? $this->defaultSimilarityBoost),
        ];
        if (isset($params['style'])) {
            $settings['style'] = $params['style'];
        }
        if (isset($params['useSpeakerBoost'])) {
            $settings['use_speaker_boost'] = (bool) $params['useSpeakerBoost'];
        }
        if (isset($params['speed'])) {
            $settings['speed'] = $params['speed'];
        }
        $body = [
            'text' => (string) $params['text'],
            'model_id' => (string) ($params['model'] ?? $this->defaultModel),
            'voice_settings' => $settings,
        ];
        if (! empty($params['languageCode'])) {
            $body['language_code'] = (string) $params['languageCode'];
        }

        return $body;
    }

    /** @param array<string,mixed>|null $body */
    private function requestWithRetry(string $method, string $url, ?array $body, bool $stream = false): ResponseInterface
    {
        $headers = ['xi-api-key' => $this->apiKey];
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
        }
        $options = ['headers' => $headers, 'stream' => $stream, 'http_errors' => false];
        if ($body !== null) {
            $options['json'] = $body;
        }
        $response = null;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            $response = $this->http->request($method, $url, $options);
            $status = $response->getStatusCode();
            if (($status === 429 || $status === 503) && $attempt < 3) {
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
            if (is_array($parsed) && is_string($parsed['detail']['message'] ?? null) && $parsed['detail']['message'] !== '') {
                $detail = $parsed['detail']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($raw) > 0 && strlen($raw) < 200) {
                $detail = $raw;
            }
            throw new RuntimeException("ElevenLabs API error: {$detail}", $status);
        }

        return $response;
    }
}
