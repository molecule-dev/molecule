<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Support\Str;
use Molecule\Core\PcmAudio;
use RuntimeException;

final readonly class Confucius4Speech
{
    public const string DEFAULT_WS_URL = 'ws://127.0.0.1:8272/asr_stream_api_v1';

    public const string EOS = 'YOUDAO_ONETIME_ASR_STREAM_EOS';

    public const int MAX_SYSTEM_PROMPT_CHARS = 4000;

    public const int CLOSE_BAD_SECRET_KEY = 4401;

    private const int BLOCK_BYTES = 5120;

    public string $name;

    public bool $streamingAppendOnly;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [])
    {
        $this->name = 'confucius4';
        $this->streamingAppendOnly = true;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{text:string}
     */
    public function transcribe(array $params): array
    {
        $pcm = PcmAudio::wavToTargetPcm((string) ($params['audio'] ?? ''));
        $streamParams = [];
        if (isset($params['language'])) {
            $streamParams['language'] = $params['language'];
        }
        if (isset($params['prompt'])) {
            $streamParams['prompt'] = $params['prompt'];
        }
        $text = '';
        foreach ($this->transcribeStream([$pcm], $streamParams) as $event) {
            if ($event['type'] === 'final') {
                $text .= (string) ($event['text'] ?? '');
            } elseif ($event['type'] === 'error') {
                throw new RuntimeException((string) ($event['message'] ?? 'Confucius4 error'), (int) ($event['closeCode'] ?? 0));
            }
        }

        return ['text' => $text];
    }

    /**
     * @param  iterable<string>  $audio
     * @param  array<string,mixed>  $params
     * @return list<array<string,mixed>>
     */
    public function transcribeStream(iterable $audio, array $params = []): array
    {
        $systemPrompt = $params['prompt'] ?? ($this->config['systemPrompt'] ?? (getenv('CONFUCIUS4_SYSTEM_PROMPT') ?: null));
        if (is_string($systemPrompt) && mb_strlen($systemPrompt, 'UTF-8') > self::MAX_SYSTEM_PROMPT_CHARS) {
            $len = mb_strlen($systemPrompt, 'UTF-8');
            throw new RuntimeException("Confucius4 system_prompt is {$len} characters; the server accepts at most ".self::MAX_SYSTEM_PROMPT_CHARS);
        }
        $secretKey = ($this->config['secretKey'] ?? null) ?: (getenv('CONFUCIUS4_SECRET_KEY') ?: null);
        if (! is_string($secretKey) || $secretKey === '') {
            throw new RuntimeException('Confucius4 requires CONFUCIUS4_SECRET_KEY');
        }
        $url = (string) (($this->config['wsUrl'] ?? null) ?: (getenv('CONFUCIUS4_WS_URL') ?: self::DEFAULT_WS_URL));
        $sampleRate = (int) ($params['sampleRate'] ?? PcmAudio::TARGET_SAMPLE_RATE);

        $header = [
            'channels' => 1,
            'sample_rate' => PcmAudio::TARGET_SAMPLE_RATE,
            'requestId' => (string) ($this->config['requestId'] ?? Str::uuid()),
            'language' => (string) ($params['language'] ?? $this->config['defaultLanguage'] ?? 'zhen'),
            'use_vad' => (bool) ($this->config['useVad'] ?? false),
            'secret_key' => $secretKey,
            'mode' => (string) ($this->config['mode'] ?? 'slow'),
        ];
        if (array_key_exists('smooth', $this->config)) {
            $header['smooth'] = $this->config['smooth'];
        }
        if (is_string($systemPrompt) && $systemPrompt !== '') {
            $header['system_prompt'] = $systemPrompt;
        }

        $outbound = [json_encode($header, JSON_THROW_ON_ERROR)];
        foreach (PcmAudio::toTargetBlocks($audio, $sampleRate, self::BLOCK_BYTES) as $block) {
            $outbound[] = $block;
        }
        $outbound[] = self::EOS;

        $exchange = $this->config['exchange'] ?? null;
        if (! is_callable($exchange)) {
            throw new RuntimeException("Confucius4 realtime transport is not configured for {$url}");
        }
        $response = $exchange($url, $outbound);
        $frames = is_array($response) && array_key_exists('frames', $response) ? $response['frames'] : $response;
        $closeCode = is_array($response) && isset($response['closeCode']) ? (int) $response['closeCode'] : 1000;
        $closeReason = is_array($response) && is_string($response['closeReason'] ?? null) ? $response['closeReason'] : '';

        $events = [];
        $segment = '';
        $failed = false;
        foreach (is_iterable($frames) ? $frames : [] as $frame) {
            $msg = is_array($frame) ? $frame : json_decode((string) $frame, true);
            if (! is_array($msg)) {
                continue;
            }
            if (($msg['status'] ?? null) === 'error') {
                $events[] = ['type' => 'error', 'message' => 'Confucius4 server returned an error'];
                $failed = true;
                break;
            }
            if (! is_array($msg['msg'] ?? null)) {
                continue;
            }
            if (is_string($msg['msg']['text'] ?? null) && $msg['msg']['text'] !== '') {
                $segment .= $msg['msg']['text'];
                $events[] = ['type' => 'delta', 'text' => $msg['msg']['text']];
            }
            if (($msg['msg']['reset'] ?? false) === true) {
                if ($segment !== '') {
                    $events[] = ['type' => 'final', 'text' => $segment];
                    $segment = '';
                }
                $events[] = ['type' => 'turn-end'];
            }
        }
        if (! $failed) {
            if ($closeCode === 1000) {
                if ($segment !== '') {
                    $events[] = ['type' => 'final', 'text' => $segment];
                }
            } elseif ($closeCode === self::CLOSE_BAD_SECRET_KEY) {
                $events[] = ['type' => 'error', 'message' => 'Confucius4 rejected the secret key (close 4401) — check CONFUCIUS4_SECRET_KEY', 'closeCode' => $closeCode];
            } else {
                $suffix = $closeReason !== '' ? ": {$closeReason}" : '';
                $events[] = ['type' => 'error', 'message' => "Confucius4 connection closed ({$closeCode}{$suffix})", 'closeCode' => $closeCode];
            }
        }

        return $events;
    }
}
