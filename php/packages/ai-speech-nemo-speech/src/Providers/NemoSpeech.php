<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Molecule\Core\PcmAudio;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;

final readonly class NemoSpeech
{
    public const string DEFAULT_URL = 'http://127.0.0.1:8080';

    public const int DEFAULT_TIMEOUT_MS = 300000;

    public const int MAX_DIARIZATION_SPEAKERS = 8;

    private const int STREAM_BLOCK_BYTES = 3200;

    private const string EVENT_DELTA = 'conversation.item.input_audio_transcription.delta';

    private const string EVENT_COMPLETED = 'conversation.item.input_audio_transcription.completed';

    public string $name;

    public bool $streamingAppendOnly;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $http = new Client)
    {
        $this->name = 'nemo-speech';
        $this->streamingAppendOnly = false;
    }

    public static function speakerLabel(mixed $raw): ?string
    {
        if (is_int($raw) && $raw >= 0) {
            return 'speaker_'.$raw;
        }
        if (is_string($raw) && trim($raw) !== '') {
            $trimmed = trim($raw);
            if (preg_match('/^(?:speaker[_\s-]?)?(\d+)$/i', $trimmed, $m) === 1) {
                return 'speaker_'.((int) $m[1]);
            }

            return $trimmed;
        }

        return null;
    }

    /**
     * @param  list<array<string,mixed>>  $words
     * @return list<array<string,mixed>>|null
     */
    public static function segmentsFromWords(array $words): ?array
    {
        $hasSpeaker = false;
        foreach ($words as $w) {
            if (isset($w['speaker'])) {
                $hasSpeaker = true;
                break;
            }
        }
        if (! $hasSpeaker) {
            return null;
        }
        /** @var list<array<string,mixed>> $segments */
        $segments = [];
        foreach ($words as $word) {
            $lastIdx = count($segments) - 1;
            $spk = $word['speaker'] ?? null;
            if ($lastIdx >= 0 && ($segments[$lastIdx]['speaker'] ?? null) === $spk) {
                $segments[$lastIdx]['end'] = $word['end'];
                $segments[$lastIdx]['text'] = ((string) ($segments[$lastIdx]['text'] ?? '')).' '.trim((string) $word['word']);
            } else {
                $seg = [
                    'id' => count($segments),
                    'start' => $word['start'],
                    'end' => $word['end'],
                    'text' => trim((string) $word['word']),
                ];
                if ($spk !== null) {
                    $seg['speaker'] = $spk;
                }
                $segments[] = $seg;
            }
        }

        return $segments;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array<string,mixed>
     */
    public function transcribe(array $params): array
    {
        $format = (string) ($params['responseFormat'] ?? 'verbose_json');
        if (! empty($params['diarize']) && $format !== 'verbose_json') {
            throw new RuntimeException("diarize requires responseFormat 'verbose_json' (got '{$format}') — the server only returns speakers there");
        }
        self::assertMaxSpeakers($params['maxSpeakers'] ?? null);
        $cfg = $this->resolveConfig();
        $wav = PcmAudio::toTargetWav((string) ($params['audio'] ?? ''));

        $multipart = [
            ['name' => 'file', 'contents' => $wav, 'filename' => 'audio.wav', 'headers' => ['Content-Type' => 'audio/wav']],
            ['name' => 'response_format', 'contents' => $format],
        ];
        $model = $params['model'] ?? ($this->config['defaultModel'] ?? null);
        if (is_string($model) && $model !== '') {
            $multipart[] = ['name' => 'model', 'contents' => $model];
        }
        if (is_string($params['language'] ?? null)) {
            $multipart[] = ['name' => 'language', 'contents' => $params['language']];
        }
        if (! empty($params['diarize'])) {
            $multipart[] = ['name' => 'diarization', 'contents' => 'true'];
        }
        $res = $this->postMultipart($cfg, '/v1/audio/transcriptions', $multipart);
        $raw = (string) $res->getBody();
        if (in_array($format, ['text', 'srt', 'vtt'], true)) {
            return ['text' => $raw];
        }
        $data = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        $out = ['text' => is_string($data['text'] ?? null) ? $data['text'] : ''];
        if (is_array($data['words'] ?? null)) {
            $words = self::mapWords(array_values($data['words']));
            $out['words'] = $words;
            $segments = self::segmentsFromWords($words);
            if ($segments !== null) {
                $out['segments'] = $segments;
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $params
     * @return array{segments:list<array{start:float,end:float,speaker:string}>}
     */
    public function diarize(array $params): array
    {
        self::assertMaxSpeakers($params['maxSpeakers'] ?? null);
        $cfg = $this->resolveConfig();
        $wav = PcmAudio::toTargetWav((string) ($params['audio'] ?? ''));
        $res = $this->postMultipart($cfg, '/v1/audio/diarizations', [
            ['name' => 'file', 'contents' => $wav, 'filename' => 'audio.wav', 'headers' => ['Content-Type' => 'audio/wav']],
        ]);
        $data = json_decode((string) $res->getBody(), true, flags: JSON_THROW_ON_ERROR);
        $segments = [];
        foreach (is_array($data['segments'] ?? null) ? $data['segments'] : [] as $seg) {
            if (! is_array($seg)) {
                continue;
            }
            $segments[] = [
                'start' => (float) ($seg['start'] ?? 0),
                'end' => (float) ($seg['end'] ?? 0),
                'speaker' => self::speakerLabel($seg['speaker'] ?? null) ?? 'speaker_unknown',
            ];
        }
        usort($segments, static fn (array $a, array $b): int => $a['start'] <=> $b['start']);

        return ['segments' => $segments];
    }

    /**
     * @param  iterable<string>  $audio
     * @param  array<string,mixed>  $params
     * @return list<array<string,mixed>>
     */
    public function transcribeStream(iterable $audio, array $params = []): array
    {
        $cfg = $this->resolveConfig();
        $sampleRate = (int) ($params['sampleRate'] ?? PcmAudio::TARGET_SAMPLE_RATE);
        $wsUrl = (string) preg_replace('/^http/i', 'ws', $cfg['baseUrl']).'/v1/audio/transcriptions/realtime';
        $outbound = PcmAudio::toTargetBlocks($audio, $sampleRate, self::STREAM_BLOCK_BYTES);
        $outbound[] = json_encode(['type' => 'input_audio_buffer.commit'], JSON_THROW_ON_ERROR);

        $exchange = $this->config['exchange'] ?? null;
        if (! is_callable($exchange)) {
            throw new RuntimeException("NeMo-Speech realtime transport is not configured for {$wsUrl}");
        }
        $frames = $exchange($wsUrl, $outbound, $cfg['apiKey'] !== null ? ['Authorization' => 'Bearer '.$cfg['apiKey']] : []);
        $events = [];
        foreach (is_iterable($frames) ? $frames : [] as $frame) {
            $ev = is_array($frame) ? $frame : json_decode((string) $frame, true);
            if (! is_array($ev)) {
                continue;
            }
            $type = $ev['type'] ?? null;
            if ($type === self::EVENT_DELTA) {
                $text = is_string($ev['delta'] ?? null) ? $ev['delta'] : (is_string($ev['text'] ?? null) ? $ev['text'] : '');
                if ($text !== '') {
                    $events[] = ['type' => 'partial', 'text' => $text];
                }
            } elseif ($type === self::EVENT_COMPLETED) {
                $text = is_string($ev['transcript'] ?? null) ? $ev['transcript'] : (is_string($ev['text'] ?? null) ? $ev['text'] : '');
                $words = self::mapWords(is_array($ev['words'] ?? null) ? array_values($ev['words']) : []);
                $row = ['type' => 'final', 'text' => $text];
                if ($words !== []) {
                    $row['words'] = $words;
                }
                $events[] = $row;
            } elseif ($type === 'error' || isset($ev['error'])) {
                $msg = is_string($ev['error']['message'] ?? null) ? $ev['error']['message'] : json_encode($ev, JSON_THROW_ON_ERROR);
                $events[] = ['type' => 'error', 'message' => "NeMo-Speech realtime error: {$msg}"];
                break;
            }
        }

        return $events;
    }

    /**
     * @param  list<mixed>  $words
     * @return list<array<string,mixed>>
     */
    private static function mapWords(array $words): array
    {
        $out = [];
        foreach ($words as $raw) {
            if (! is_array($raw)) {
                continue;
            }
            $row = [
                'word' => is_string($raw['word'] ?? null) ? $raw['word'] : '',
                'start' => (float) ($raw['start'] ?? 0),
                'end' => (float) ($raw['end'] ?? 0),
            ];
            $spk = self::speakerLabel($raw['speaker'] ?? null);
            if ($spk !== null) {
                $row['speaker'] = $spk;
            }
            $out[] = $row;
        }

        return $out;
    }

    private static function assertMaxSpeakers(mixed $max): void
    {
        if ($max === null) {
            return;
        }
        if (! is_int($max) || $max < 1) {
            throw new RuntimeException('maxSpeakers must be a positive integer, got '.(is_scalar($max) ? (string) $max : 'invalid'));
        }
        if ($max > self::MAX_DIARIZATION_SPEAKERS) {
            throw new RuntimeException("maxSpeakers {$max} exceeds the diarizer's limit of ".self::MAX_DIARIZATION_SPEAKERS.' speakers');
        }
    }

    /** @return array{baseUrl:string,apiKey:?string,timeoutMs:int} */
    private function resolveConfig(): array
    {
        $rawBase = (string) (($this->config['baseUrl'] ?? null) ?: (getenv('NEMO_SPEECH_URL') ?: self::DEFAULT_URL));
        $base = (string) preg_replace('/\/v1$/', '', rtrim(trim($rawBase), '/'));
        $key = $this->config['apiKey'] ?? (getenv('NEMO_SPEECH_API_KEY') ?: null);

        return [
            'baseUrl' => $base,
            'apiKey' => is_string($key) && $key !== '' ? $key : null,
            'timeoutMs' => is_int($this->config['timeoutMs'] ?? null) ? $this->config['timeoutMs'] : self::DEFAULT_TIMEOUT_MS,
        ];
    }

    /**
     * @param  array{baseUrl:string,apiKey:?string,timeoutMs:int}  $cfg
     * @param  list<array{name:string,contents:mixed,filename?:string,headers?:array<string,string>}>  $multipart
     */
    private function postMultipart(array $cfg, string $path, array $multipart): ResponseInterface
    {
        $headers = $cfg['apiKey'] !== null ? ['Authorization' => 'Bearer '.$cfg['apiKey']] : [];
        try {
            $res = $this->http->request('POST', $cfg['baseUrl'].$path, [
                'headers' => $headers,
                'multipart' => $multipart,
                'timeout' => $cfg['timeoutMs'] / 1000.0,
                'http_errors' => false,
            ]);
        } catch (GuzzleException $e) {
            throw new RuntimeException("NeMo-Speech server unreachable at {$cfg['baseUrl']}: ".$e->getMessage(), 0, $e);
        }
        $status = $res->getStatusCode();
        if ($status < 200 || $status >= 300) {
            $raw = (string) $res->getBody();
            $msg = "HTTP {$status}";
            $parsed = json_decode($raw, true);
            if (is_array($parsed) && is_string($parsed['error']['message'] ?? null) && $parsed['error']['message'] !== '') {
                $msg = $parsed['error']['message'];
            } elseif (json_last_error() !== JSON_ERROR_NONE && strlen($raw) > 0 && strlen($raw) < 200) {
                $msg = $raw;
            }
            throw new RuntimeException("NeMo-Speech error: {$msg}", $status);
        }

        return $res;
    }
}
