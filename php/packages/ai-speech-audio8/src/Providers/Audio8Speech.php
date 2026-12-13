<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\PcmAudio;
use RuntimeException;

final readonly class Audio8Speech
{
    public const string DEFAULT_REALTIME_URL = 'ws://127.0.0.1:18191/v1/realtime';

    public const int DEFAULT_TARGET_DELAY_MS = 480;

    public const string DEFAULT_MODEL = 'audio8-asr-infinite';

    public const int DEFAULT_FINAL_TIMEOUT_MS = 30000;

    /** @var list<int> */
    private const array AUDIO_CLOCKS_MS = [80, 120, 160];

    public string $name;

    public bool $streamingAppendOnly;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [])
    {
        $this->name = 'audio8';
        $this->streamingAppendOnly = false;
    }

    public static function toAudio8Language(?string $language, string $fallback): string
    {
        if ($language === null || $language === '') {
            return $fallback;
        }
        $parts = preg_split('/[-_]/', strtolower($language)) ?: [''];
        $primary = $parts[0];
        if ($primary === 'zh' || $primary === 'en') {
            return $primary;
        }
        throw new RuntimeException("Audio8-ASR-Infinite supports Chinese (zh) and English (en) only, got '{$language}'");
    }

    public static function assertTargetDelay(int $delayMs): int
    {
        $dash = mb_chr(0x2013, 'UTF-8');
        $divisible = false;
        foreach (self::AUDIO_CLOCKS_MS as $clock) {
            if ($delayMs % $clock === 0) {
                $divisible = true;
                break;
            }
        }
        if ($delayMs < 240 || $delayMs > 560 || ! $divisible) {
            throw new RuntimeException("Audio8 target delay must be 240{$dash}560 ms and a multiple of the audio clock (80/120/160), got {$delayMs}");
        }

        return $delayMs;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{text:string,language:string}
     */
    public function transcribe(array $params): array
    {
        $pcm = PcmAudio::wavToTargetPcm((string) ($params['audio'] ?? ''));
        $language = self::toAudio8Language(is_string($params['language'] ?? null) ? $params['language'] : null, (string) ($this->config['defaultLanguage'] ?? 'en'));
        $text = '';
        $streamParams = ['language' => $language];
        if (isset($params['model'])) {
            $streamParams['model'] = $params['model'];
        }
        foreach ($this->transcribeStream([$pcm], $streamParams) as $event) {
            if ($event['type'] === 'final') {
                $text = (string) ($event['text'] ?? '');
            } elseif ($event['type'] === 'error') {
                throw new RuntimeException((string) ($event['message'] ?? 'Audio8 error'));
            }
        }

        return ['text' => $text, 'language' => $language];
    }

    /**
     * @param  iterable<string>  $audio
     * @param  array<string,mixed>  $params
     * @return list<array<string,mixed>>
     */
    public function transcribeStream(iterable $audio, array $params = []): array
    {
        $language = self::toAudio8Language(is_string($params['language'] ?? null) ? $params['language'] : null, (string) ($this->config['defaultLanguage'] ?? 'en'));
        $envDelay = getenv('AUDIO8_TARGET_DELAY_MS');
        $rawDelay = $this->config['targetDelayMs'] ?? ($envDelay !== false && $envDelay !== '' ? (int) $envDelay : self::DEFAULT_TARGET_DELAY_MS);
        $targetDelayMs = self::assertTargetDelay((int) $rawDelay);
        $sampleRate = (int) ($params['sampleRate'] ?? PcmAudio::TARGET_SAMPLE_RATE);
        $chunkMs = (int) ($this->config['chunkMs'] ?? 100);
        $blockBytes = max(2, (int) floor((PcmAudio::TARGET_SAMPLE_RATE * $chunkMs) / 1000) * 2);
        $url = (string) (($this->config['realtimeUrl'] ?? null) ?: (getenv('AUDIO8_REALTIME_URL') ?: self::DEFAULT_REALTIME_URL));
        $model = (string) ($params['model'] ?? $this->config['model'] ?? self::DEFAULT_MODEL);

        $outbound = [
            json_encode(['type' => 'session.update', 'model' => $model, 'language' => $language, 'target_delay_ms' => $targetDelayMs], JSON_THROW_ON_ERROR),
            json_encode(['type' => 'input_audio_buffer.commit', 'final' => false], JSON_THROW_ON_ERROR),
        ];
        foreach (PcmAudio::toTargetBlocks($audio, $sampleRate, $blockBytes) as $block) {
            $outbound[] = json_encode(['type' => 'input_audio_buffer.append', 'audio' => base64_encode($block)], JSON_THROW_ON_ERROR);
        }
        $outbound[] = json_encode(['type' => 'input_audio_buffer.commit', 'final' => true], JSON_THROW_ON_ERROR);

        $exchange = $this->config['exchange'] ?? null;
        if (! is_callable($exchange)) {
            throw new RuntimeException("Audio8 realtime transport is not configured for {$url}");
        }
        $frames = $exchange($url, $outbound);

        $events = [];
        $done = false;
        foreach (is_iterable($frames) ? $frames : [] as $frame) {
            $parsed = is_array($frame) ? $frame : json_decode((string) $frame, true);
            if (! is_array($parsed)) {
                continue;
            }
            $type = $parsed['type'] ?? null;
            if ($type === 'transcription.delta') {
                if (is_string($parsed['delta'] ?? null) && $parsed['delta'] !== '') {
                    $events[] = ['type' => 'partial', 'text' => $parsed['delta']];
                }
            } elseif ($type === 'transcription.done') {
                $events[] = ['type' => 'final', 'text' => is_string($parsed['text'] ?? null) ? $parsed['text'] : ''];
                $done = true;
                break;
            } elseif ($type === 'error') {
                $msg = is_string($parsed['message'] ?? null)
                    ? $parsed['message']
                    : (is_string($parsed['error']['message'] ?? null) ? $parsed['error']['message'] : json_encode($parsed, JSON_THROW_ON_ERROR));
                $events[] = ['type' => 'error', 'message' => "Audio8 realtime error: {$msg}"];
                $done = true;
                break;
            }
        }
        if (! $done) {
            $events[] = ['type' => 'error', 'message' => 'Audio8 realtime connection closed before transcription.done (1000)'];
        }

        return $events;
    }
}
