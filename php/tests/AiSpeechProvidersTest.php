<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\PcmAudio;
use Molecule\Providers\Audio8Speech;
use Molecule\Providers\Confucius4Speech;
use Molecule\Providers\ElevenLabsSpeech;
use Molecule\Providers\NemoSpeech;
use Molecule\Providers\OpenAISpeech;
use Molecule\Providers\WhistleSpeech;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\Process\Process;
use Throwable;

final class AiSpeechProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-speech-providers.mjs'], null, [
                'OPENAI_API_KEY' => false,
                'OPENAI_BASE_URL' => false,
                'ELEVENLABS_API_KEY' => false,
                'ELEVENLABS_BASE_URL' => false,
                'AUDIO8_REALTIME_URL' => false,
                'AUDIO8_TARGET_DELAY_MS' => false,
                'CONFUCIUS4_WS_URL' => false,
                'CONFUCIUS4_SECRET_KEY' => false,
                'CONFUCIUS4_SYSTEM_PROMPT' => false,
                'NEMO_SPEECH_URL' => false,
                'NEMO_SPEECH_API_KEY' => false,
                'NEEDLE_ENGINE_PATH' => false,
                'NEEDLE_WASM_PATH' => false,
                'NEEDLE_WHISTLE_WEIGHTS' => false,
            ]))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    /** @return list<int> */
    private static function makeSamples(int $numSamples): array
    {
        $out = [];
        for ($i = 0; $i < $numSamples; $i++) {
            $out[] = (($i * 97) % 16000) - 8000;
        }

        return $out;
    }

    private static function makePcm16(int $numSamples): string
    {
        return PcmAudio::samplesToBytes(self::makeSamples($numSamples));
    }

    /**
     * @param  list<Response>  $responses
     * @param  list<array{request:RequestInterface}>  $history
     */
    private static function mockClient(array $responses, array &$history): Client
    {
        $stack = HandlerStack::create(new MockHandler($responses));
        $stack->push(Middleware::tap(static function (RequestInterface $request) use (&$history): void {
            $history[] = ['request' => $request];
        }));

        return new Client(['handler' => $stack]);
    }

    /** @return list<array<string,mixed>> */
    private static function parseMultipart(RequestInterface $req): array
    {
        $ct = $req->getHeaderLine('Content-Type');
        self::assertMatchesRegularExpression('/boundary=([^\s;]+)/', $ct);
        preg_match('/boundary=([^\s;]+)/', $ct, $bm);
        $boundary = trim($bm[1] ?? '', '"');
        $raw = (string) $req->getBody();
        $parts = explode('--'.$boundary, $raw);
        $entries = [];
        foreach ($parts as $part) {
            if ($part === '' || str_starts_with($part, '--')) {
                continue;
            }
            $part = ltrim($part, "\r\n");
            $split = strpos($part, "\r\n\r\n");
            if ($split === false) {
                continue;
            }
            $head = substr($part, 0, $split);
            $body = substr($part, $split + 4);
            if (str_ends_with($body, "\r\n")) {
                $body = substr($body, 0, -2);
            }
            preg_match('/name="([^"]+)"/', $head, $nm);
            $name = $nm[1] ?? '';
            if (preg_match('/filename="([^"]*)"/', $head, $fm) === 1) {
                $type = null;
                if (preg_match('/Content-Type:\s*([^\r\n]+)/i', $head, $tm) === 1) {
                    $type = trim($tm[1]);
                }
                $entries[] = [
                    'name' => $name,
                    'filename' => $fm[1],
                    'type' => $type,
                    'b64' => base64_encode($body),
                ];
            } else {
                $entries[] = ['name' => $name, 'value' => $body];
            }
        }

        return $entries;
    }

    private static function normBinary(mixed $val): mixed
    {
        if (! is_array($val)) {
            return $val;
        }
        $out = [];
        foreach ($val as $k => $v) {
            if ($k === 'audio' && is_string($v)) {
                $out[$k] = ['__b64__' => base64_encode($v)];
            } else {
                $out[$k] = self::normBinary($v);
            }
        }

        return $out;
    }

    /** @return array<string,mixed> */
    private static function captureError(callable $fn): array
    {
        try {
            return ['ok' => true, 'value' => $fn()];
        } catch (Throwable $e) {
            return ['ok' => false, 'message' => $e->getMessage()];
        }
    }

    public function test_ai_speech_openai(): void
    {
        $ref = self::reference()['openai'];

        $delays = [];
        $history = [];
        $client = self::mockClient([
            new Response(429, ['retry-after' => '2'], 'slow down'),
            new Response(200, ['content-type' => 'audio/mpeg'], 'ID3mp3data'),
        ], $history);
        $p = new OpenAISpeech([
            'apiKey' => 'sk-speech-test',
            'baseUrl' => 'https://openai.speech.test',
            'sleepMs' => static function (int $ms) use (&$delays): void {
                $delays[] = $ms;
            },
        ], $client);
        self::assertSame($ref['name'], $p->name);

        $res = $p->synthesize([
            'input' => 'Hello speech',
            'voice' => 'nova',
            'responseFormat' => 'wav',
            'speed' => 1.25,
            'instructions' => 'Cheerful tone',
        ]);
        self::assertSame($ref['synthDefault']['value'], self::normBinary($res));
        self::assertSame($ref['synthDefault']['delays'], $delays);
        self::assertCount(2, $history);
        $req = $history[0]['request'];
        self::assertSame($ref['synthDefault']['requests'][0]['url'], (string) $req->getUri());
        self::assertSame('Bearer sk-speech-test', $req->getHeaderLine('Authorization'));
        self::assertSame($ref['synthDefault']['requests'][0]['body']['value'], json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR));

        // Error case
        $errHist = [];
        $pErr = new OpenAISpeech(['apiKey' => 'sk-speech-test', 'baseUrl' => 'https://openai.speech.test'], self::mockClient([
            new Response(400, ['content-type' => 'application/json'], json_encode(['error' => ['message' => 'Invalid voice']], JSON_THROW_ON_ERROR)),
        ], $errHist));
        $err = self::captureError(static fn () => $pErr->synthesize(['input' => 'oops']));
        self::assertFalse($err['ok']);
        self::assertSame($ref['synthErr']['message'], $err['message']);

        // Transcribe verbose_json + multipart
        $tHist = [];
        $pT = new OpenAISpeech(['apiKey' => 'sk-speech-test', 'baseUrl' => 'https://openai.speech.test'], self::mockClient([
            new Response(200, ['content-type' => 'application/json'], json_encode([
                'text' => 'Hello world',
                'language' => 'en',
                'duration' => 1.5,
                'segments' => [['id' => 0, 'start' => 0, 'end' => 1.5, 'text' => 'Hello world']],
                'words' => [
                    ['word' => 'Hello', 'start' => 0, 'end' => 0.7],
                    ['word' => 'world', 'start' => 0.8, 'end' => 1.5],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['content-type' => 'text/plain'], 'Plain text output'),
            new Response(200, ['content-type' => 'application/json'], json_encode([
                'text' => 'Translated text',
                'language' => 'fr',
                'duration' => 2.0,
                'segments' => [['id' => 0, 'start' => 0, 'end' => 2.0, 'text' => 'Translated text']],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['content-type' => 'text/plain'], "1\n00:00:00,000 --> 00:00:01,000\nHi\n"),
        ], $tHist));

        $tVerbose = $pT->transcribe([
            'audio' => 'RIFFtest',
            'filename' => 'clip.wav',
            'language' => 'en',
            'prompt' => 'molecule',
            'temperature' => 0.2,
            'timestampGranularity' => 'both',
        ]);
        self::assertSame($ref['transcribeVerbose']['value'], $tVerbose);
        self::assertSame($ref['transcribeVerbose']['requests'][0]['url'], (string) $tHist[0]['request']->getUri());
        $gotParts = array_map(static fn (array $e): array => isset($e['b64']) ? ['name' => $e['name'], 'filename' => $e['filename'], 'b64' => $e['b64']] : $e, self::parseMultipart($tHist[0]['request']));
        $wantParts = array_map(static fn (array $e): array => isset($e['b64']) ? ['name' => $e['name'], 'filename' => $e['filename'], 'b64' => $e['b64']] : $e, $ref['transcribeVerbose']['requests'][0]['body']['value']);
        self::assertSame($wantParts, $gotParts);

        $tText = $pT->transcribe(['audio' => 'RIFFtest', 'responseFormat' => 'text']);
        self::assertSame($ref['transcribeText']['value'], $tText);

        $trVerbose = $pT->translate(['audio' => 'RIFFfr', 'filename' => 'fr.wav', 'prompt' => 'French context', 'temperature' => 0.1]);
        self::assertSame($ref['translateVerbose']['value'], $trVerbose);
        self::assertSame($ref['translateVerbose']['requests'][0]['url'], (string) $tHist[2]['request']->getUri());

        $trSrt = $pT->translate(['audio' => 'RIFFfr', 'responseFormat' => 'srt']);
        self::assertSame($ref['translateSrt']['value'], $trSrt);
    }

    public function test_ai_speech_elevenlabs(): void
    {
        $ref = self::reference()['elevenlabs'];

        $delays = [];
        $history = [];
        $client = self::mockClient([
            new Response(503, [], 'busy'),
            new Response(200, ['content-type' => 'audio/pcm'], 'pcm-audio-bytes'),
            new Response(200, ['content-type' => 'audio/mpeg'], 'streamed-mp3-payload'),
            new Response(200, ['content-type' => 'application/json'], json_encode([
                'voices' => [[
                    'voice_id' => 'v1',
                    'name' => 'Rachel',
                    'category' => 'premade',
                    'labels' => ['accent' => 'american'],
                    'preview_url' => 'https://eleven.test/rachel.mp3',
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(401, ['content-type' => 'application/json'], json_encode(['detail' => ['message' => 'Invalid xi-api-key']], JSON_THROW_ON_ERROR)),
        ], $history);

        $p = new ElevenLabsSpeech([
            'apiKey' => 'el-key-1',
            'baseUrl' => 'https://eleven.test',
            'sleepMs' => static function (int $ms) use (&$delays): void {
                $delays[] = $ms;
            },
        ], $client);
        self::assertSame($ref['name'], $p->name);

        $synth = $p->synthesizeSpeech([
            'text' => 'Welcome aboard',
            'voiceId' => 'voice/abc',
            'outputFormat' => 'pcm_16000',
            'stability' => 0.6,
            'similarityBoost' => 0.8,
            'style' => 0.3,
            'useSpeakerBoost' => true,
            'speed' => 1.1,
            'languageCode' => 'en',
        ]);
        self::assertSame($ref['synth']['value'], self::normBinary($synth));
        self::assertSame($ref['synth']['delays'], $delays);
        self::assertSame($ref['synth']['requests'][0]['url'], (string) $history[0]['request']->getUri());
        self::assertSame('el-key-1', $history[0]['request']->getHeaderLine('xi-api-key'));
        self::assertSame($ref['synth']['requests'][0]['body']['value'], json_decode((string) $history[0]['request']->getBody(), true, flags: JSON_THROW_ON_ERROR));

        $streamed = '';
        foreach ($p->synthesizeStream(['text' => 'Stream me']) as $chunk) {
            $streamed .= $chunk;
        }
        self::assertSame($ref['synthStream']['value'], ['__b64__' => base64_encode($streamed)]);
        self::assertSame($ref['synthStream']['requests'][0]['url'], (string) $history[2]['request']->getUri());

        self::assertSame($ref['voices']['value'], $p->listVoices());
        self::assertSame($ref['voices']['requests'][0]['url'], (string) $history[3]['request']->getUri());

        $err = self::captureError(static fn () => $p->listVoices());
        self::assertFalse($err['ok']);
        self::assertSame($ref['err']['message'], $err['message']);
    }

    public function test_ai_speech_audio8(): void
    {
        $ref = self::reference()['audio8'];
        $wav = PcmAudio::encodeWav16(self::makeSamples(3200), 16000);

        self::assertSame($ref['langZh'], Audio8Speech::toAudio8Language('zh-CN', 'en'));
        self::assertSame($ref['langFallback'], Audio8Speech::toAudio8Language(null, 'en'));
        $badLang = self::captureError(static fn () => Audio8Speech::toAudio8Language('fr', 'en'));
        self::assertSame($ref['langBad']['message'], $badLang['message']);
        self::assertSame($ref['delayOk'], Audio8Speech::assertTargetDelay(480));
        $badDelay = self::captureError(static fn () => Audio8Speech::assertTargetDelay(300));
        self::assertSame($ref['delayBad']['message'], $badDelay['message']);

        $capturedUrl = null;
        $capturedOutbound = [];
        $pOk = new Audio8Speech([
            'realtimeUrl' => 'ws://audio8.test/v1/realtime',
            'targetDelayMs' => 480,
            'exchange' => static function (string $url, array $outbound) use (&$capturedUrl, &$capturedOutbound): array {
                $capturedUrl = $url;
                $capturedOutbound = $outbound;

                return [
                    ['type' => 'transcription.delta', 'delta' => 'Hello'],
                    ['type' => 'transcription.delta', 'delta' => ' world'],
                    ['type' => 'transcription.done', 'text' => 'Hello world'],
                ];
            },
        ]);
        self::assertSame($ref['name'], $pOk->name);
        self::assertSame($ref['streamingAppendOnly'], $pOk->streamingAppendOnly);
        self::assertSame($ref['transcribeOk'], $pOk->transcribe(['audio' => $wav, 'language' => 'en-US', 'model' => 'audio8-custom']));
        self::assertSame($ref['okMeta']['url'], $capturedUrl);
        self::assertSame(
            array_map(static fn (array $s): mixed => json_decode($s['value'], true, flags: JSON_THROW_ON_ERROR), $ref['okMeta']['sent']),
            array_map(static fn (string $s): mixed => json_decode($s, true, flags: JSON_THROW_ON_ERROR), $capturedOutbound),
        );

        $pErr = new Audio8Speech([
            'exchange' => static fn (): array => [['type' => 'error', 'error' => ['message' => 'GPU busy']]],
        ]);
        self::assertSame($ref['streamErr'], $pErr->transcribeStream([self::makePcm16(1600)], ['language' => 'zh-CN']));

        $pClose = new Audio8Speech(['exchange' => static fn (): array => []]);
        self::assertSame($ref['streamEarlyClose'], $pClose->transcribeStream([self::makePcm16(1600)]));
    }

    public function test_ai_speech_confucius4(): void
    {
        $ref = self::reference()['confucius4'];
        $wav = PcmAudio::encodeWav16(self::makeSamples(3200), 16000);

        $capturedOutbound = [];
        $pOk = new Confucius4Speech([
            'wsUrl' => 'ws://confucius.test/asr',
            'secretKey' => 'sec-123',
            'useVad' => true,
            'mode' => 'fast',
            'smooth' => 2,
            'exchange' => static function (string $url, array $outbound) use (&$capturedOutbound): array {
                $capturedOutbound = $outbound;

                return [
                    'frames' => [
                        ['status' => 'ok', 'msg' => ['text' => 'Hello ']],
                        ['status' => 'ok', 'msg' => ['text' => 'one', 'reset' => true]],
                        ['status' => 'ok', 'msg' => ['text' => 'Two']],
                    ],
                    'closeCode' => 1000,
                ];
            },
        ]);
        self::assertSame($ref['name'], $pOk->name);
        self::assertSame($ref['streamingAppendOnly'], $pOk->streamingAppendOnly);
        self::assertSame($ref['transcribeOk'], $pOk->transcribe(['audio' => $wav, 'language' => 'en', 'prompt' => 'hint']));

        $header = json_decode($capturedOutbound[0], true, flags: JSON_THROW_ON_ERROR);
        unset($header['requestId']);
        self::assertSame($ref['headerParsed'], $header);
        self::assertSame($ref['lastSent']['value'], $capturedOutbound[count($capturedOutbound) - 1]);

        $pStream = new Confucius4Speech([
            'wsUrl' => 'ws://confucius.test/asr',
            'secretKey' => 'sec-123',
            'exchange' => static fn (): array => [
                'frames' => [
                    ['status' => 'ok', 'msg' => ['text' => 'SegA', 'reset' => true]],
                    ['status' => 'ok', 'msg' => ['text' => 'SegB']],
                ],
                'closeCode' => 1000,
            ],
        ]);
        self::assertSame($ref['streamEvents'], $pStream->transcribeStream([self::makePcm16(2560)]));

        $pBadKey = new Confucius4Speech([
            'secretKey' => 'wrong',
            'exchange' => static fn (): array => ['frames' => [], 'closeCode' => Confucius4Speech::CLOSE_BAD_SECRET_KEY, 'closeReason' => 'invalid key'],
        ]);
        $badKeyGot = $pBadKey->transcribeStream([self::makePcm16(1600)]);
        self::assertSame($ref['badKeyEvents'][0]['type'], $badKeyGot[0]['type']);
        self::assertSame($ref['badKeyEvents'][0]['message'], $badKeyGot[0]['message']);

        $missingKey = self::captureError(static fn () => (new Confucius4Speech(['exchange' => static fn (): array => []]))->transcribeStream([self::makePcm16(160)]));
        self::assertSame($ref['missingKeyErr']['message'], $missingKey['message']);

        $longPrompt = self::captureError(static fn () => $pOk->transcribeStream([self::makePcm16(160)], ['prompt' => str_repeat('a', Confucius4Speech::MAX_SYSTEM_PROMPT_CHARS + 1)]));
        self::assertSame($ref['longPromptErr']['message'], $longPrompt['message']);
    }

    public function test_ai_speech_nemo_speech(): void
    {
        $ref = self::reference()['nemo'];
        $wav = PcmAudio::encodeWav16(self::makeSamples(3200), 16000);

        self::assertSame($ref['speakerLabels'], [
            NemoSpeech::speakerLabel(0),
            NemoSpeech::speakerLabel('SPEAKER_2'),
            NemoSpeech::speakerLabel('Alice'),
            NemoSpeech::speakerLabel(null),
        ]);
        self::assertNull(NemoSpeech::segmentsFromWords([['word' => 'a', 'start' => 0, 'end' => 1]]));

        $history = [];
        $client = self::mockClient([
            new Response(200, ['content-type' => 'application/json'], json_encode([
                'text' => 'Hello there friend',
                'words' => [
                    ['word' => 'Hello', 'start' => 0, 'end' => 0.3, 'speaker' => 0],
                    ['word' => 'there', 'start' => 0.3, 'end' => 0.6, 'speaker' => 'speaker_0'],
                    ['word' => 'friend', 'start' => 0.7, 'end' => 1.0, 'speaker' => 'SPEAKER_1'],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['content-type' => 'text/plain'], 'Simple transcript'),
            new Response(200, ['content-type' => 'application/json'], json_encode([
                'segments' => [
                    ['start' => 2.0, 'end' => 3.5, 'speaker' => 'SPEAKER_1'],
                    ['start' => 0.0, 'end' => 1.5, 'speaker' => 0],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(500, ['content-type' => 'application/json'], json_encode(['error' => ['message' => 'Model crashed']], JSON_THROW_ON_ERROR)),
        ], $history);

        $wsCaptured = [];
        $p = new NemoSpeech([
            'baseUrl' => 'http://nemo.test:8080/v1/',
            'apiKey' => 'nemo-tok',
            'exchange' => static function (string $url, array $outbound, array $headers) use (&$wsCaptured): array {
                $wsCaptured = ['url' => $url, 'outbound' => $outbound, 'headers' => $headers];

                return [
                    ['type' => 'conversation.item.input_audio_transcription.delta', 'delta' => 'Hi'],
                    [
                        'type' => 'conversation.item.input_audio_transcription.completed',
                        'transcript' => 'Hi there',
                        'words' => [
                            ['word' => 'Hi', 'start' => 0, 'end' => 0.2, 'speaker' => 0],
                            ['word' => 'there', 'start' => 0.2, 'end' => 0.5, 'speaker' => 'SPEAKER_1'],
                        ],
                    ],
                ];
            },
        ], $client);

        self::assertSame($ref['name'], $p->name);
        self::assertSame($ref['streamingAppendOnly'], $p->streamingAppendOnly);

        $tDiar = $p->transcribe(['audio' => $wav, 'model' => 'parakeet', 'language' => 'en', 'diarize' => true, 'maxSpeakers' => 4]);
        self::assertEquals($ref['transcribeDiarized']['value'], $tDiar);
        self::assertSame($ref['transcribeDiarized']['requests'][0]['url'], (string) $history[0]['request']->getUri());
        self::assertSame('Bearer nemo-tok', $history[0]['request']->getHeaderLine('Authorization'));

        $tText = $p->transcribe(['audio' => $wav, 'responseFormat' => 'text']);
        self::assertSame($ref['transcribeText']['value'], $tText);

        $diarErr = self::captureError(static fn () => $p->transcribe(['audio' => $wav, 'responseFormat' => 'text', 'diarize' => true]));
        self::assertSame($ref['diarizeErrFormat']['message'], $diarErr['message']);

        $maxErr = self::captureError(static fn () => $p->diarize(['audio' => $wav, 'maxSpeakers' => NemoSpeech::MAX_DIARIZATION_SPEAKERS + 1]));
        self::assertSame($ref['maxSpeakersErr']['message'], $maxErr['message']);

        $diarOk = $p->diarize(['audio' => $wav, 'maxSpeakers' => 2]);
        self::assertEquals($ref['diarizeOk']['value'], $diarOk);
        self::assertSame($ref['diarizeOk']['requests'][0]['url'], (string) $history[2]['request']->getUri());

        $httpErr = self::captureError(static fn () => $p->diarize(['audio' => $wav]));
        self::assertSame($ref['httpErr']['message'], $httpErr['message']);

        $wsEvents = $p->transcribeStream([self::makePcm16(3200)]);
        self::assertEquals($ref['streamEvents'], $wsEvents);
        self::assertSame($ref['wsMeta']['url'], $wsCaptured['url']);
        self::assertSame($ref['wsMeta']['headers'], $wsCaptured['headers']);
    }

    public function test_ai_speech_whistle(): void
    {
        $ref = self::reference()['whistle'];
        $wav = PcmAudio::encodeWav16(self::makeSamples(3200), 16000);
        $longWav = PcmAudio::encodeWav16(self::makeSamples(32 * WhistleSpeech::SAMPLE_RATE), WhistleSpeech::SAMPLE_RATE);

        self::assertSame($ref['keywords'], [
            WhistleSpeech::normalizeKeywords(['alpha', 'beta']),
            WhistleSpeech::normalizeKeywords('single'),
            WhistleSpeech::normalizeKeywords(''),
            WhistleSpeech::normalizeKeywords(null),
        ]);

        $callIndex = 0;
        $streamPass = 0;
        $p = new WhistleSpeech([
            'engine' => [
                'transcribe' => static function (array $window, array $opts) use (&$callIndex): array {
                    $callIndex++;
                    $lang = $opts['language'] ?? null;
                    $kw = $opts['keywords'] ?? null;
                    $res = [
                        'text' => 'win'.$callIndex.':'.count($window).':'.($lang ?: 'auto').':'.($kw ?: ''),
                        'language' => $lang ?: 'en',
                    ];
                    if (! empty($opts['wordTimestamps'])) {
                        $res['words'] = [['word' => 'w'.$callIndex, 'start' => 0.1, 'end' => 0.5]];
                    }

                    return $res;
                },
                'streamProcess' => static function () use (&$streamPass): array {
                    $streamPass++;

                    return $streamPass === 1
                        ? ['text' => 'hello', 'pending' => 'wor']
                        : ['text' => 'world', 'pending' => 'tail'];
                },
                'streamStop' => static fn (): array => ['text' => 'done', 'pending' => ''],
            ],
        ]);

        self::assertSame($ref['name'], $p->name);
        self::assertSame($ref['streamingAppendOnly'], $p->streamingAppendOnly);
        self::assertSame($ref['maxClipSeconds'], WhistleSpeech::MAX_CLIP_SECONDS);

        $twoWin = $p->transcribe([
            'audio' => $longWav,
            'language' => 'en-US',
            'prompt' => 'molecule',
            'timestampGranularity' => 'word',
        ]);
        self::assertEquals($ref['transcribeTwoWin'], $twoWin);

        $badLang = self::captureError(static fn () => $p->transcribe(['audio' => $wav, 'language' => 'ja']));
        self::assertSame($ref['badLang']['message'], $badLang['message']);

        $badPath = self::captureError(static fn () => (new WhistleSpeech(['enginePath' => '/tmp/needle.js']))->transcribe(['audio' => $wav]));
        self::assertSame($ref['badPath']['message'], $badPath['message']);

        $badRate = self::captureError(static fn () => $p->transcribeStream([self::makePcm16(1600)], ['sampleRate' => 0]));
        self::assertSame($ref['badRate']['message'], $badRate['message']);

        $streamEvents = $p->transcribeStream([self::makePcm16(24000)], [
            'sampleRate' => WhistleSpeech::SAMPLE_RATE,
            'language' => 'de-DE',
            'prompt' => 'kw1',
        ]);
        self::assertSame($ref['streamEvents'], $streamEvents);
    }
}
