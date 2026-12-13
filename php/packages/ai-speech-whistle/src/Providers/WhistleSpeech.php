<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\PcmAudio;
use RuntimeException;

final readonly class WhistleSpeech
{
    public const int SAMPLE_RATE = 16000;

    public const int MAX_CLIP_SECONDS = 30;

    /** @var list<string> */
    public const array LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'nl', 'pl'];

    public string $name;

    public bool $streamingAppendOnly;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [])
    {
        $this->name = 'whistle';
        $this->streamingAppendOnly = true;
    }

    public static function resolveLanguage(?string $language): ?string
    {
        if ($language === null || $language === '') {
            return null;
        }
        $base = strtolower(explode('-', $language)[0]);
        if (! in_array($base, self::LANGUAGES, true)) {
            throw new RuntimeException('Whistle transcribes '.implode(', ', self::LANGUAGES)." — not '{$language}' (use @molecule/api-ai-speech-openai for other languages)");
        }

        return $base;
    }

    public static function normalizeKeywords(mixed $input): ?string
    {
        if ($input === null) {
            return null;
        }
        $joined = is_array($input)
            ? implode("\n", array_map(static fn (mixed $item): string => (string) $item, $input))
            : (string) $input;

        return $joined !== '' ? $joined : null;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function transcribe(array $params): array
    {
        $decoded = PcmAudio::decodeWav16((string) ($params['audio'] ?? ''));
        $samples16 = PcmAudio::resample16($decoded['samples'], $decoded['sampleRate'], self::SAMPLE_RATE);
        $floats = array_map(static fn (int $s): float => $s / 32768.0, $samples16);
        $duration = count($floats) / self::SAMPLE_RATE;

        $lang = self::resolveLanguage(is_string($params['language'] ?? null) ? $params['language'] : (is_string($this->config['defaultLanguage'] ?? null) ? $this->config['defaultLanguage'] : null));
        $keywords = self::normalizeKeywords($params['prompt'] ?? ($this->config['defaultKeywords'] ?? null));
        $wantWords = in_array($params['timestampGranularity'] ?? null, ['word', 'both'], true);
        $engine = $this->engine();

        $windowSamples = self::MAX_CLIP_SECONDS * self::SAMPLE_RATE;
        $segments = [];
        $words = [];
        $text = '';
        $detected = null;
        $segId = 0;

        for ($start = 0; $start < count($floats); $start += $windowSamples) {
            $window = array_slice($floats, $start, $windowSamples);
            $res = ($engine['transcribe'])($window, ['language' => $lang, 'keywords' => $keywords, 'wordTimestamps' => $wantWords]);
            if ($detected === null && is_string($res['language'] ?? null) && $res['language'] !== '') {
                $detected = $res['language'];
            }
            $chunkText = trim((string) ($res['text'] ?? ''));
            if ($chunkText === '') {
                continue;
            }
            $offset = $start / self::SAMPLE_RATE;
            $end = $offset + count($window) / self::SAMPLE_RATE;
            if ($text !== '') {
                $text .= ' ';
            }
            $text .= $chunkText;
            $segments[] = ['id' => $segId++, 'start' => $offset, 'end' => $end, 'text' => $chunkText];
            foreach (is_array($res['words'] ?? null) ? $res['words'] : [] as $w) {
                if (is_array($w)) {
                    $words[] = [
                        'word' => (string) ($w['word'] ?? ''),
                        'start' => (float) ($w['start'] ?? 0) + $offset,
                        'end' => (float) ($w['end'] ?? 0) + $offset,
                    ];
                }
            }
        }

        $out = ['text' => $text, 'duration' => $duration];
        if ($detected !== null) {
            $out['language'] = $detected;
        }
        if ($segments !== []) {
            $out['segments'] = $segments;
        }
        if ($words !== []) {
            $out['words'] = $words;
        }

        return $out;
    }

    /**
     * @param  iterable<string>  $audio
     * @param  array<string,mixed>  $params
     * @return list<array<string,mixed>>
     */
    public function transcribeStream(iterable $audio, array $params = []): array
    {
        $sourceRate = $params['sampleRate'] ?? self::SAMPLE_RATE;
        if ((! is_int($sourceRate) && ! is_float($sourceRate)) || ! is_finite((float) $sourceRate) || $sourceRate <= 0) {
            throw new RuntimeException('Whistle streaming needs a finite, positive sampleRate (got '.(is_scalar($sourceRate) ? (string) $sourceRate : 'invalid').').');
        }
        $lang = self::resolveLanguage(is_string($params['language'] ?? null) ? $params['language'] : (is_string($this->config['defaultLanguage'] ?? null) ? $this->config['defaultLanguage'] : null));
        $keywords = self::normalizeKeywords($params['prompt'] ?? ($this->config['defaultKeywords'] ?? null));
        $engine = $this->engine();

        $blocks = PcmAudio::toTargetBlocks($audio, (int) $sourceRate, self::SAMPLE_RATE * 2);
        $events = [];
        $committed = '';
        $lastPending = null;
        $started = false;

        foreach ($blocks as $block) {
            $floats = [];
            for ($i = 0; $i + 1 < strlen($block); $i += 2) {
                $u = unpack('v', substr($block, $i, 2));
                $v = $u !== false ? (int) $u[1] : 0;
                $floats[] = ($v >= 0x8000 ? $v - 0x10000 : $v) / 32768.0;
            }
            $started = true;
            $pass = ($engine['streamProcess'])($floats, ['language' => $lang, 'keywords' => $keywords]);
            $text = trim((string) ($pass['text'] ?? ''));
            if ($text !== '') {
                $committed .= $committed === '' ? $text : ' '.$text;
                $events[] = ['type' => 'delta', 'text' => $text];
            }
            $isFullBlock = count($floats) === self::SAMPLE_RATE;
            if ($isFullBlock) {
                $pending = trim((string) ($pass['pending'] ?? ''));
                if ($pending !== '' && $pending !== $lastPending) {
                    $lastPending = $pending;
                    $events[] = ['type' => 'partial', 'text' => $pending];
                } elseif ($pending === '' && $lastPending !== null) {
                    $lastPending = null;
                }
            }
        }
        if ($started) {
            $stop = ($engine['streamStop'])();
            $tail = trim((string) ($stop['text'] ?? ''));
            if ($tail !== '') {
                $committed .= $committed === '' ? $tail : ' '.$tail;
                $events[] = ['type' => 'delta', 'text' => $tail];
            }
        }
        if ($committed !== '') {
            $events[] = ['type' => 'final', 'text' => $committed];
        }

        return $events;
    }

    /** @return array{transcribe:callable,streamProcess:callable,streamStop:callable} */
    private function engine(): array
    {
        $enginePath = $this->config['enginePath'] ?? (getenv('NEEDLE_ENGINE_PATH') ?: null);
        $wasmPath = $this->config['wasmPath'] ?? (getenv('NEEDLE_WASM_PATH') ?: null);
        if (($enginePath !== null) !== ($wasmPath !== null)) {
            throw new RuntimeException('enginePath and wasmPath must be set together (local needle.js and needle.wasm)');
        }
        $eng = $this->config['engine'] ?? null;
        if (! is_array($eng) || ! is_callable($eng['transcribe'] ?? null) || ! is_callable($eng['streamProcess'] ?? null) || ! is_callable($eng['streamStop'] ?? null)) {
            throw new RuntimeException('Whistle engine is not configured.');
        }

        return [
            'transcribe' => $eng['transcribe'],
            'streamProcess' => $eng['streamProcess'],
            'streamStop' => $eng['streamStop'],
        ];
    }
}
