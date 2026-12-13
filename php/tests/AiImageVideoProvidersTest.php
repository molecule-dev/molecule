<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\KandinskyVideoGeneration;
use Molecule\Providers\LtxVideoGeneration;
use Molecule\Providers\MiniMaxImageGeneration;
use Molecule\Providers\MiniMaxVideoGeneration;
use Molecule\Providers\OpenAIImageGeneration;
use Molecule\Providers\StabilityImageGeneration;
use Molecule\Providers\VllmOmniImageGeneration;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\Process\Process;
use Throwable;

final class AiImageVideoProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/ai-image-video-providers.mjs'], null, [
                'OPENAI_API_KEY' => false,
                'OPENAI_BASE_URL' => false,
                'MINIMAX_API_KEY' => false,
                'MINIMAX_BASE_URL' => false,
                'MINIMAX_IMAGE_MODEL' => false,
                'MINIMAX_VIDEO_MODEL' => false,
                'STABILITY_API_KEY' => false,
                'STABILITY_BASE_URL' => false,
                'VLLM_OMNI_BASE_URL' => false,
                'VLLM_OMNI_API_KEY' => false,
                'VLLM_OMNI_MODEL' => false,
                'KANDINSKY_BASE_URL' => false,
                'KANDINSKY_API_KEY' => false,
                'KANDINSKY_MODEL' => false,
                'LTXV_API_KEY' => false,
                'LTX_BASE_URL' => false,
                'LTX_MODEL' => false,
            ]))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    private static function jpegB64(): string
    {
        return base64_encode("\xff\xd8\xff\xe0\x00\x10");
    }

    private static function pngB64(): string
    {
        return base64_encode("\x89PNG\r\n");
    }

    /**
     * @return list<array<string,mixed>>
     */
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

    private static function normalizeBinary(mixed $value): mixed
    {
        if (! is_array($value)) {
            return $value;
        }
        $out = [];
        foreach ($value as $k => $v) {
            if ($k === 'data' && is_string($v)) {
                $out[$k] = ['__b64__' => base64_encode($v)];
            } else {
                $out[$k] = self::normalizeBinary($v);
            }
        }

        return $out;
    }

    /**
     * @param  list<array<string,mixed>>  $replies
     * @param  callable(Client,callable(int):void):mixed  $run
     * @param  array<string,mixed>  $expected
     */
    private static function assertHttpCase(array $replies, callable $run, array $expected): void
    {
        $mock = new MockHandler;
        foreach ($replies as $rep) {
            if (array_key_exists('b64', $rep)) {
                $body = base64_decode((string) $rep['b64'], true) ?: '';
            } elseif (array_key_exists('raw', $rep)) {
                $body = (string) $rep['raw'];
            } else {
                $body = json_encode($rep['json'] ?? [], JSON_THROW_ON_ERROR);
            }
            $mock->append(new Response((int) ($rep['status'] ?? 200), $rep['headers'] ?? ['content-type' => 'application/json'], $body));
        }
        $history = [];
        $delays = [];
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);
        $sleep = static function (int $ms) use (&$delays): void {
            $delays[] = $ms;
        };

        $caught = null;
        $value = null;
        try {
            $value = $run($client, $sleep);
        } catch (Throwable $e) {
            $caught = $e;
        }

        if ($caught !== null) {
            self::assertFalse($expected['ok'], 'Unexpected error: '.$caught->getMessage());
            self::assertSame($expected['message'], $caught->getMessage());
            if ($expected['status'] !== null) {
                self::assertSame($expected['status'], $caught->getCode());
            }
        } else {
            self::assertTrue($expected['ok'], 'Expected error: '.($expected['message'] ?? ''));
            self::assertEquals($expected['value'], self::normalizeBinary($value));
        }

        self::assertSame($expected['delays'], $delays);
        self::assertIsArray($history);
        self::assertCount(count($expected['requests']), $history);
        foreach ($expected['requests'] as $i => $wanted) {
            $req = $history[$i]['request'];
            self::assertSame($wanted['url'], (string) $req->getUri());
            self::assertSame($wanted['method'], $req->getMethod());
            foreach ($wanted['headers'] as $name => $val) {
                self::assertSame($val, $req->getHeaderLine((string) $name));
            }
            $bKind = $wanted['body']['kind'];
            if ($bKind === 'json') {
                self::assertEquals($wanted['body']['value'], json_decode((string) $req->getBody(), true, flags: JSON_THROW_ON_ERROR));
            } elseif ($bKind === 'multipart') {
                $actualParts = self::parseMultipart($req);
                self::assertCount(count($wanted['body']['value']), $actualParts);
                foreach ($wanted['body']['value'] as $j => $wPart) {
                    $aPart = $actualParts[$j];
                    self::assertSame($wPart['name'], $aPart['name']);
                    if (array_key_exists('value', $wPart)) {
                        self::assertSame($wPart['value'], $aPart['value']);
                    } else {
                        self::assertSame($wPart['filename'], $aPart['filename']);
                        self::assertSame($wPart['b64'], $aPart['b64']);
                        if (($wPart['type'] ?? null) !== null) {
                            self::assertSame($wPart['type'], $aPart['type']);
                        }
                    }
                }
            } elseif ($bKind === 'binary') {
                self::assertSame($wanted['body']['value'], base64_encode((string) $req->getBody()));
            } elseif ($bKind === 'none') {
                self::assertSame('', (string) $req->getBody());
            }
            if ($wanted['redirect'] === 'manual') {
                self::assertFalse($history[$i]['options']['allow_redirects']);
            }
        }
    }

    public function test_ai_image_generation_openai(): void
    {
        $c = self::reference()['openaiImg'];
        $cfg = ['apiKey' => 'oa-img-key', 'baseUrl' => 'https://oa-img.invalid', 'defaultQuality' => 'high'];
        self::assertSame($c['name'], (new OpenAIImageGeneration($cfg))->name);

        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64(), 'revised_prompt' => 'clean cat']]]]],
            static fn (Client $h, callable $sl): array => (new OpenAIImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['prompt' => 'a cat', 'size' => '800x600', 'n' => 2]),
            $c['genGpt'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['url' => 'https://cdn.invalid/1.png', 'b64_json' => self::pngB64()]]]]],
            static fn (Client $h, callable $sl): array => (new OpenAIImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['model' => 'dall-e-3', 'prompt' => 'tall tower', 'size' => '600x900', 'responseFormat' => 'base64', 'quality' => 'hd']),
            $c['genDalle3'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h, callable $sl): array => (new OpenAIImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->edit(['image' => self::pngB64(), 'mask' => self::pngB64(), 'prompt' => 'add hat', 'n' => 1, 'size' => '1024x1024']),
            $c['edit'],
        );
        self::assertHttpCase(
            [
                ['status' => 429, 'headers' => ['retry-after' => '1'], 'json' => ['error' => ['message' => 'rate limit']]],
                ['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]],
            ],
            static fn (Client $h, callable $sl): array => (new OpenAIImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['prompt' => 'retry']),
            $c['retry429'],
        );
        self::assertHttpCase(
            [['status' => 400, 'json' => ['error' => ['message' => 'safety rejected']]]],
            static fn (Client $h, callable $sl): array => (new OpenAIImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['prompt' => 'bad']),
            $c['err400'],
        );
    }

    public function test_ai_image_generation_minimax(): void
    {
        $c = self::reference()['minimaxImg'];
        $cfg = ['apiKey' => 'mm-img-key', 'baseUrl' => 'https://mm-img.invalid/v1/', 'disablePromptEnhanced' => true];
        self::assertSame($c['name'], (new MiniMaxImageGeneration($cfg))->name);

        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration(['apiKey' => '', 'baseUrl' => 'https://mm-img.invalid'], $h))->generate(['prompt' => 'hi']), $c['noKey']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['model' => 'unknown', 'prompt' => 'hi']), $c['badModel']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['prompt' => 'hi', 'n' => 11]), $c['badN']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['prompt' => 'hi', 'size' => 'wide']), $c['badSize']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->edit(['image' => self::pngB64(), 'mask' => self::pngB64(), 'prompt' => 'edit']), $c['maskRejected']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->edit(['image' => self::pngB64(), 'images' => array_fill(0, 16, self::pngB64()), 'prompt' => 'edit']), $c['tooManyRefs']);

        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['error' => ['code' => '1001', 'message' => 'filtered']], ['b64_json' => self::pngB64(), 'url' => 'https://mm.invalid/a.png', 'revised_prompt' => 'enhanced']]]]],
            static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['prompt' => 'sunset', 'n' => 2, 'size' => '1024x1024', 'responseFormat' => 'base64']),
            $c['generate'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['url' => 'https://mm.invalid/edited.png']]]]],
            static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->edit(['image' => self::jpegB64(), 'images' => ['https://cdn.invalid/ref.png', 'mm_file:abc'], 'prompt' => 'combine styles', 'size' => 'auto']),
            $c['edit'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['error' => ['code' => 'E1', 'message' => 'blocked']]]]]],
            static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['prompt' => 'blocked']),
            $c['allFailed'],
        );
        self::assertHttpCase(
            [['status' => 500, 'json' => ['error' => ['message' => 'boom']]]],
            static fn (Client $h): array => (new MiniMaxImageGeneration($cfg, $h))->generate(['prompt' => 'err']),
            $c['err500'],
        );
    }

    public function test_ai_image_generation_stability(): void
    {
        $c = self::reference()['stabilityImg'];
        try {
            new StabilityImageGeneration(['apiKey' => '']);
            self::fail('Expected missing apiKey error');
        } catch (Throwable $e) {
            self::assertSame($c['missingKey']['message'], $e->getMessage());
        }
        $cfg = ['apiKey' => 'stab-key', 'baseUrl' => 'https://stab.invalid'];
        self::assertSame($c['name'], (new StabilityImageGeneration($cfg))->name);

        self::assertHttpCase(
            [
                ['status' => 200, 'headers' => ['content-type' => 'application/json'], 'json' => ['image' => self::pngB64(), 'seed' => 100]],
                ['status' => 200, 'headers' => ['content-type' => 'application/json'], 'json' => ['image' => self::pngB64(), 'seed' => 101]],
            ],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate([
                'prompt' => 'forest',
                'negativePrompt' => 'fog',
                'count' => 2,
                'width' => 1024,
                'height' => 768,
                'seed' => 100,
                'guidanceScale' => 7,
                'steps' => 30,
                'outputFormat' => 'png',
            ]),
            $c['genSd3'],
        );
        self::assertHttpCase(
            [['status' => 200, 'headers' => ['content-type' => 'image/webp', 'x-seed' => '55'], 'b64' => self::pngB64()]],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate([
                'model' => 'ultra',
                'prompt' => 'mountain',
                'width' => 1920,
                'height' => 1080,
                'stylePreset' => 'cinematic',
                'outputFormat' => 'webp',
            ]),
            $c['genUltraBinary'],
        );
        self::assertHttpCase(
            [['status' => 200, 'headers' => ['content-type' => 'application/json'], 'json' => ['image' => self::pngB64(), 'seed' => 7]]],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->imageToImage([
                'image' => self::pngB64(),
                'prompt' => 'oil painting',
                'strength' => 0.65,
                'negativePrompt' => 'blur',
                'seed' => 7,
            ]),
            $c['img2img'],
        );
        self::assertHttpCase(
            [['status' => 200, 'headers' => ['content-type' => 'application/json'], 'json' => ['image' => self::pngB64()]]],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->upscale([
                'image' => self::pngB64(),
                'prompt' => 'sharp details',
                'width' => 2048,
                'height' => 2048,
                'outputFormat' => 'jpeg',
            ]),
            $c['upscale'],
        );
        self::assertHttpCase(
            [
                ['status' => 429, 'headers' => ['retry-after' => '1'], 'json' => ['message' => 'slow down']],
                ['status' => 200, 'headers' => ['content-type' => 'application/json'], 'json' => ['image' => self::pngB64()]],
            ],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['prompt' => 'retry']),
            $c['retry429'],
        );
        self::assertHttpCase(
            [['status' => 400, 'headers' => ['content-type' => 'application/json'], 'json' => ['message' => 'invalid aspect ratio']]],
            static fn (Client $h, callable $sl): array => (new StabilityImageGeneration([...$cfg, 'sleepMs' => $sl], $h))->generate(['prompt' => 'bad']),
            $c['err400'],
        );
    }

    public function test_ai_image_generation_vllm_omni(): void
    {
        $c = self::reference()['vllmImg'];
        $cfg = ['baseUrl' => 'https://vllm.invalid/v1/', 'apiKey' => 'vl-key'];
        self::assertSame($c['name'], (new VllmOmniImageGeneration($cfg))->name);
        self::assertSame($c['helpers'], [
            'isQwen1' => VllmOmniImageGeneration::isQwenImage21('Qwen/Qwen-Image-2.1'),
            'isQwen2' => VllmOmniImageGeneration::isQwenImage21('other'),
            'isH31' => VllmOmniImageGeneration::isMinimaxH3Image('MiniMaxAI/MiniMax-H3-Image'),
            'isH32' => VllmOmniImageGeneration::isMinimaxH3Image('other'),
            'snapQwen' => VllmOmniImageGeneration::nearestQwenImage21Size('1920x1080'),
            'snapH3' => VllmOmniImageGeneration::nearestMinimaxH3ImageSize('1920x1080'),
            'transparent' => VllmOmniImageGeneration::transparentPrompt('A red apple.'),
        ]);

        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration([], $h))->generate(['prompt' => 'hi']), $c['noBase']);
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generate(['prompt' => 'city', 'size' => '1920x1080', 'n' => 1]),
            $c['genQwen'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generate(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'prompt' => 'hero']),
            $c['genH3DefaultSize'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generateImage([
                'prompt' => 'portrait',
                'aspectRatio' => '3:4',
                'negativePrompt' => 'blur',
                'steps' => 20,
                'guidanceScale' => 4.5,
                'seed' => 99,
                'count' => 1,
            ]),
            $c['genImageQwen'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generateImage(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'prompt' => 'x', 'steps' => 20]), $c['h3BadSteps']);
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generateImage(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'prompt' => 'x', 'guidanceScale' => 7]), $c['h3BadGuidance']);
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->generateImage(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'prompt' => 'x', 'negativePrompt' => 'no']), $c['h3NegPrompt']);
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->edit(['image' => self::jpegB64(), 'images' => [self::pngB64()], 'mask' => self::pngB64(), 'prompt' => 'inpaint', 'size' => '1024x1024', 'n' => 1]),
            $c['editQwen'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->edit(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'image' => self::pngB64(), 'mask' => self::pngB64(), 'prompt' => 'no mask']), $c['editH3MaskErr']);
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->edit(['image' => self::pngB64(), 'images' => array_fill(0, 10, self::pngB64()), 'prompt' => 'many']), $c['editQwenTooMany']);
        self::assertHttpCase(
            [['status' => 200, 'json' => ['data' => [['b64_json' => self::pngB64()]]]]],
            static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->imageToImage([
                'image' => self::pngB64(),
                'prompt' => 'sketch',
                'width' => 1600,
                'height' => 900,
                'outputFormat' => 'webp',
                'negativePrompt' => 'noise',
                'steps' => 15,
                'guidanceScale' => 3,
                'seed' => 12,
                'count' => 1,
            ]),
            $c['img2imgQwen'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new VllmOmniImageGeneration($cfg, $h))->imageToImage(['model' => 'MiniMaxAI/MiniMax-H3-Image', 'image' => self::pngB64(), 'prompt' => 'x', 'outputFormat' => 'jpeg']), $c['img2imgH3FormatErr']);
    }

    public function test_ai_video_generation_kandinsky(): void
    {
        $c = self::reference()['kandinsky'];
        $cfgKey = ['baseUrl' => 'https://kand.invalid/v1/', 'apiKey' => 'k-secret-key'];
        $cfgNoKey = ['baseUrl' => 'https://kand.invalid/'];
        self::assertSame($c['name'], (new KandinskyVideoGeneration($cfgKey))->name);
        self::assertSame($c['helpers'], [
            'dist1' => KandinskyVideoGeneration::isDistilled('kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers'),
            'dist2' => KandinskyVideoGeneration::isDistilled('kandinskylab/Kandinsky-6.0-Base'),
            'dim1' => KandinskyVideoGeneration::dimension(850),
            'dim2' => KandinskyVideoGeneration::dimension(4),
            'frames1' => KandinskyVideoGeneration::framesForDuration(5, 24),
            'frames2' => KandinskyVideoGeneration::framesForDuration(2.5, 16),
        ]);

        self::assertHttpCase([], static fn (Client $h): array => (new KandinskyVideoGeneration([], $h))->generate(['prompt' => 'wave']), $c['noBase']);
        self::assertHttpCase([], static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->generate(['prompt' => 'wave', 'guidanceScale' => 5]), $c['badGuidanceDistill']);
        self::assertHttpCase([], static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->generate(['prompt' => 'wave', 'durationSeconds' => INF]), $c['nonFinite']);
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-123', 'created_at' => 1700000000]]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->generate([
                'prompt' => 'ocean waves',
                'negativePrompt' => 'blur',
                'width' => 850,
                'height' => 470,
                'fps' => 24,
                'durationSeconds' => 5,
                'seed' => 42,
                'generateAudio' => true,
                'image' => self::jpegB64(),
            ]),
            $c['generateDistill'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-456', 'created_at' => '2026-01-01T00:00:00Z']]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->generate([
                'model' => 'kandinskylab/Kandinsky-6.0-Base',
                'prompt' => 'sunset',
                'resolution' => '1280x720',
                'steps' => 40,
                'guidanceScale' => 5,
            ]),
            $c['generateNonDistill'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-123', 'status' => 'queued', 'model' => 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers', 'created_at' => 1700000000]]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->getStatus('job-123'),
            $c['statusPending'],
        );
        self::assertHttpCase(
            [
                ['status' => 200, 'json' => ['id' => 'job-123', 'status' => 'completed', 'created_at' => 1700000000, 'completed_at' => 1700000010, 'expires_at' => 1700003600, 'duration_s' => 5, 'media_type' => 'video/mp4']],
                ['status' => 200, 'headers' => ['content-type' => 'video/mp4'], 'b64' => base64_encode('MP4BYTES')],
                ['status' => 200, 'json' => ['id' => 'job-123', 'status' => 'completed', 'created_at' => 1700000000, 'completed_at' => 1700000010]],
            ],
            static function (Client $h) use ($cfgKey): array {
                $prov = new KandinskyVideoGeneration($cfgKey, $h);

                return [$prov->getStatus('job-123'), $prov->getStatus('job-123')];
            },
            $c['statusCompletedWithKeyCached'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-789', 'status' => 'completed', 'duration_s' => 4]]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgNoKey, $h))->getStatus('job-789'),
            $c['statusCompletedNoKey'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-bad', 'status' => 'failed', 'error' => ['code' => 'OOM_ERROR']]]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->getStatus('job-bad'),
            $c['statusFailed'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'job-leak', 'status' => 'failed', 'error' => ['code' => 'err-k-secret-key']]]],
            static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->getStatus('job-leak'),
            $c['statusFailedKeyLeak'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new KandinskyVideoGeneration($cfgKey, $h))->getStatus('../etc/passwd'), $c['badJobId']);
    }

    public function test_ai_video_generation_ltx(): void
    {
        $c = self::reference()['ltx'];
        $cfg = ['apiKey' => 'ltx-key', 'baseUrl' => 'https://ltx.invalid/'];
        self::assertSame($c['name'], (new LtxVideoGeneration($cfg))->name);

        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration(['apiKey' => ''], $h))->generate(['prompt' => 'hi']), $c['noKey']);
        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate(['model' => 'ltx-1', 'prompt' => 'hi']), $c['badModel']);
        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate(['model' => 'ltx-2-3-fast', 'prompt' => 'hi']), $c['missingDurationOldModel']);
        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate(['prompt' => 'hi', 'cameraMotion' => 'barrel_roll']), $c['badCameraMotion']);
        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate(['prompt' => 'hi', 'resolution' => '4K']), $c['badResolution']);

        self::assertHttpCase(
            [['status' => 200, 'json' => ['id' => 'vid_001', 'created_at' => '2026-12-01T00:00:00Z']]],
            static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate([
                'prompt' => 'drone shot',
                'width' => 1920,
                'height' => 1080,
                'fps' => 24,
                'generateAudio' => true,
                'cameraMotion' => 'dolly_in',
            ]),
            $c['textToVideo'],
        );
        self::assertHttpCase(
            [
                ['status' => 200, 'json' => ['upload_url' => 'https://upload.invalid/signed', 'storage_uri' => 'ltx:file/abc', 'required_headers' => ['x-amz-acl' => 'private']]],
                ['status' => 200, 'raw' => ''],
                ['status' => 200, 'json' => ['id' => 'vid_002']],
            ],
            static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->generate(['model' => 'ltx-2-3-pro', 'prompt' => 'animate', 'durationSeconds' => 6, 'image' => self::jpegB64()]),
            $c['imageToVideoUpload'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['status' => 'completed', 'created_at' => '2026-12-01T00:00:00Z', 'completed_at' => '2026-12-01T00:01:00Z', 'result' => ['video_url' => 'https://cdn.invalid/v.mp4']]]],
            static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->getStatus('ltx/text-to-video/ltx-2-5-fast/vid_001'),
            $c['statusCompleted'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['status' => 'failed', 'error' => ['message' => 'policy', 'type' => 'safety']]]],
            static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->getStatus('ltx/text-to-video/ltx-2-5-fast/vid_001'),
            $c['statusFailed'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new LtxVideoGeneration($cfg, $h))->getStatus('ltx/text-to-video/ltx-2-5-fast/a/../b'), $c['badJobId']);
    }

    public function test_ai_video_generation_minimax(): void
    {
        $c = self::reference()['minimaxVid'];
        $cfg = ['apiKey' => 'mmv-key', 'baseUrl' => 'https://mmv.invalid/'];
        $cfgMax = ['apiKey' => 'mmv-key', 'baseUrl' => 'https://mmv.invalid/', 'defaultModel' => 'MiniMax-H3-Max', 'promptExpansionMode' => 'auto'];
        self::assertSame($c['name'], (new MiniMaxVideoGeneration($cfg))->name);

        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration(['apiKey' => ''], $h))->generate(['prompt' => 'hi']), $c['noKey']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->generate(['model' => 'bad', 'prompt' => 'hi']), $c['badModel']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfgMax, $h))->generate(['model' => 'MiniMax-H3', 'prompt' => 'hi']), $c['expansionWrongModel']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->generate(['model' => 'MiniMax-H3-Lite', 'prompt' => 'hi', 'image' => self::pngB64()]), $c['liteImageRejected']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->generate(['model' => 'MiniMax-H3', 'prompt' => 'hi', 'resolution' => '854x480']), $c['res480OnH3Rejected']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->generate(['model' => 'MiniMax-H3-Lite', 'prompt' => 'hi', 'resolution' => '2560x1440']), $c['res2kOnLiteRejected']);
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfgMax, $h))->generate(['prompt' => 'hi', 'durationSeconds' => 4]), $c['durationTooShort']);

        self::assertHttpCase(
            [['status' => 200, 'json' => ['task_id' => 'task_001']]],
            static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->generate(['prompt' => 'sunrise over mountains', 'width' => 2560, 'height' => 1440, 'durationSeconds' => 8]),
            $c['textToVideo'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['task_id' => 'task_002']]],
            static fn (Client $h): array => (new MiniMaxVideoGeneration($cfgMax, $h))->generate(['prompt' => 'camera pan', 'image' => self::jpegB64(), 'durationSeconds' => 6]),
            $c['imageToVideoMax'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['task' => ['id' => 'task_001', 'status' => 'succeeded', 'model' => 'MiniMax-H3', 'created_at' => 1700000000, 'updated_at' => 1700000060, 'duration' => 8, 'content' => ['url' => 'https://cdn.invalid/mm.mp4']]]]],
            static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->getStatus('task_001'),
            $c['statusSucceeded'],
        );
        self::assertHttpCase(
            [['status' => 200, 'json' => ['task' => ['id' => 'task_002', 'status' => 'cancelled', 'updated_at' => 1700000050]]]],
            static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->getStatus('task_002'),
            $c['statusCancelled'],
        );
        self::assertHttpCase([], static fn (Client $h): array => (new MiniMaxVideoGeneration($cfg, $h))->getStatus('a/%2e%2e/b'), $c['badTaskId']);
    }
}
