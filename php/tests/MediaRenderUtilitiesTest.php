<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Providers\QueueProvider;
use Molecule\Utilities\AnimationRenderer;
use Molecule\Utilities\AudioRender;
use Molecule\Utilities\CanvasRender;
use Molecule\Utilities\ExportPptx;
use Molecule\Utilities\ImageCompositor;
use Molecule\Utilities\QrCode;
use Molecule\Utilities\RasterCodec;
use Molecule\Utilities\VideoRender;
use Molecule\Utilities\WalletPass;
use PHPUnit\Framework\TestCase;
use RangeException;
use RuntimeException;
use Symfony\Component\Process\Process;
use Throwable;
use TypeError;
use ZipArchive;

final class MediaRenderUtilitiesTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/media-render-utilities.mjs', $kind]);
        $node->setTimeout(60);

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($node->mustRun()->getOutput(), true, 512, JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /**
     * @return array{out:array{status:?int,headers:array<string,string>,json:mixed,text:?string,bufferB64:?string,redirect:?string},res:array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendText:callable(string):void,sendJson:callable(mixed):void,redirect:callable(string):void}}
     */
    private function makeResShim(): array
    {
        $out = [
            'status' => null,
            'headers' => [],
            'json' => null,
            'text' => null,
            'bufferB64' => null,
            'redirect' => null,
        ];
        $res = [
            'setHeader' => static function (string $n, string $v) use (&$out): void {
                $out['headers'][$n] = $v;
            },
            'setStatus' => static function (int $s) use (&$out): void {
                $out['status'] = $s;
            },
            'sendBuffer' => static function (string $b) use (&$out): void {
                $out['bufferB64'] = base64_encode($b);
            },
            'sendText' => static function (string $t) use (&$out): void {
                $out['text'] = $t;
            },
            'sendJson' => static function (mixed $j) use (&$out): void {
                $out['json'] = json_decode(json_encode($j, JSON_THROW_ON_ERROR), true, 512, JSON_THROW_ON_ERROR);
            },
            'redirect' => static function (string $u) use (&$out): void {
                $out['redirect'] = $u;
            },
        ];

        return ['out' => &$out, 'res' => $res];
    }

    public function test_qr_code(): void
    {
        $ref = $this->reference('qr-code');

        $m1 = QrCode::buildMatrix('https://molecule.dev', 'M', 2);
        $grid1 = [];
        for ($r = 0; $r < $m1['moduleCount']; $r++) {
            $row = '';
            for ($c = 0; $c < $m1['moduleCount']; $c++) {
                $row .= ($m1['isDark'])($r, $c) ? '1' : '0';
            }
            $grid1[] = $row;
        }
        $m2 = QrCode::buildMatrix('TICKET-9001-LONGER-PAYLOAD-0123456789-ABCDEFGHIJ', 'H', 4);
        $svg = QrCode::generateQrCode('https://molecule.dev', ['format' => 'svg', 'size' => 180, 'errorCorrection' => 'M', 'margin' => 2, 'fgColor' => '#112233', 'bgColor' => '#ffffff']);
        $dataUrl = QrCode::generateQrCode('https://molecule.dev', ['format' => 'dataUrl', 'size' => 120, 'errorCorrection' => 'Q', 'margin' => 1]);
        $png = QrCode::generateQrCode('https://molecule.dev', ['format' => 'png', 'size' => 100, 'errorCorrection' => 'L', 'margin' => 2, 'fgColor' => '#000', 'bgColor' => '#fff']);

        $ihdr = unpack('Nw/Nh', substr($png, 16, 8));
        self::assertIsArray($ihdr);

        $handle = QrCode::createQrCodeHandler([
            'maxSize' => 512,
            'defaultSize' => 160,
            'defaultFormat' => 'png',
            'validate' => static function (string $v): void {
                if ($v === 'forbidden') {
                    throw new RuntimeException('value rejected');
                }
            },
        ]);
        $hSvg = $this->makeResShim();
        $handle(['params' => ['value' => 'hello%20world'], 'query' => ['format' => 'svg', 'size' => '128', 'errorCorrection' => 'H', 'margin' => '1']], $hSvg['res']);
        $hPng = $this->makeResShim();
        $handle(['params' => ['value' => 'hello'], 'query' => []], $hPng['res']);
        $hBad = $this->makeResShim();
        $handle(['params' => ['value' => 'hello'], 'query' => ['size' => '999']], $hBad['res']);
        $hMissing = $this->makeResShim();
        $handle(['params' => ['value' => ''], 'query' => []], $hMissing['res']);
        $hVal = $this->makeResShim();
        $handle(['params' => ['value' => 'forbidden'], 'query' => []], $hVal['res']);
        $hFmt = $this->makeResShim();
        $handle(['params' => ['value' => 'ok'], 'query' => ['format' => 'gif']], $hFmt['res']);

        $errs = [];
        try {
            QrCode::buildMatrix('');
        } catch (RuntimeException $e) {
            $errs['empty'] = $e->getMessage();
        }
        try {
            QrCode::buildMatrix('x', 'M', -1);
        } catch (RuntimeException $e) {
            $errs['negMargin'] = $e->getMessage();
        }
        try {
            QrCode::parseColor('red');
        } catch (RuntimeException $e) {
            $errs['badColor'] = $e->getMessage();
        }
        try {
            QrCode::generateQrCode('x', ['format' => 'bmp']);
        } catch (RuntimeException $e) {
            $errs['badFormat'] = $e->getMessage();
        }

        self::assertSame($ref['contentTypes'], ['svg' => QrCode::SVG_CONTENT_TYPE, 'png' => QrCode::PNG_CONTENT_TYPE]);
        self::assertSame($ref['parseColor'], [QrCode::parseColor('#0f8'), QrCode::parseColor('#123456')]);
        self::assertSame($ref['m1Count'], $m1['moduleCount']);
        self::assertSame($ref['grid1'], $grid1);
        self::assertSame($ref['m2Count'], $m2['moduleCount']);
        self::assertSame($ref['m2Path'], QrCode::buildSvgPath($m2));
        self::assertSame($ref['svg'], $svg);
        self::assertSame($ref['dataUrl'], $dataUrl);
        self::assertSame($ref['pngWidth'], $ihdr['w']);
        self::assertSame($ref['pngHeight'], $ihdr['h']);
        self::assertSame($ref['pngSig'], bin2hex(substr($png, 0, 8)));
        self::assertSame($ref['handlers']['svg'], $hSvg['out']);
        self::assertSame($ref['handlers']['pngStatus'], $hPng['out']['status']);
        self::assertSame($ref['handlers']['pngHeaders']['Content-Type'], $hPng['out']['headers']['Content-Type']);
        self::assertSame($ref['handlers']['bad'], $hBad['out']);
        self::assertSame($ref['handlers']['missing'], $hMissing['out']);
        self::assertSame($ref['handlers']['val'], $hVal['out']);
        self::assertSame($ref['handlers']['fmt'], $hFmt['out']);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_image_compositor(): void
    {
        $ref = $this->reference('image-compositor');

        $colors = [
            'transparent' => ImageCompositor::parseCssColor('transparent'),
            'black' => ImageCompositor::parseCssColor('black'),
            'white' => ImageCompositor::parseCssColor('white'),
            'hex3' => ImageCompositor::parseCssColor('#f80'),
            'hex4' => ImageCompositor::parseCssColor('#f808'),
            'hex6' => ImageCompositor::parseCssColor('#112233'),
            'hex8' => ImageCompositor::parseCssColor('#11223380'),
            'rgb' => ImageCompositor::parseCssColor('rgb(10, 20, 30)'),
            'rgba' => ImageCompositor::parseCssColor('rgba(100%, 50%, 0%, 0.5)'),
            'invalid' => ImageCompositor::parseCssColor('not-a-color'),
        ];
        $blends = [
            'normal' => ImageCompositor::blendChannel('normal', 100, 200),
            'multiply' => ImageCompositor::blendChannel('multiply', 128, 200),
            'screen' => ImageCompositor::blendChannel('screen', 128, 200),
            'overlayDark' => ImageCompositor::blendChannel('overlay', 100, 64),
            'overlayLight' => ImageCompositor::blendChannel('overlay', 100, 200),
        ];
        $lerped = ImageCompositor::lerpRgba(['r' => 0, 'g' => 100, 'b' => 200, 'a' => 255], ['r' => 200, 'g' => 0, 'b' => 100, 'a' => 0], 0.25);

        $fakeCodec = new class implements RasterCodec
        {
            public function decode(string $buffer): array
            {
                return ['data' => $buffer, 'width' => 2, 'height' => 2];
            }

            public function encode(array $raw, string $format, ?int $quality = null): string
            {
                return json_encode([
                    'format' => $format,
                    'quality' => $quality,
                    'width' => $raw['width'],
                    'height' => $raw['height'],
                    'hex' => bin2hex($raw['data']),
                ], JSON_THROW_ON_ERROR);
            }

            public function resizeRaw(array $raw, int $width, int $height): array
            {
                $out = str_repeat("\x00", $width * $height * 4);
                for ($y = 0; $y < $height; $y++) {
                    $sy = min($raw['height'] - 1, (int) floor(($y / $height) * $raw['height']));
                    for ($x = 0; $x < $width; $x++) {
                        $sx = min($raw['width'] - 1, (int) floor(($x / $width) * $raw['width']));
                        $sOff = ($sy * $raw['width'] + $sx) * 4;
                        $dOff = ($y * $width + $x) * 4;
                        for ($c = 0; $c < 4; $c++) {
                            $out[$dOff + $c] = $raw['data'][$sOff + $c];
                        }
                    }
                }

                return ['data' => $out, 'width' => $width, 'height' => $height];
            }
        };

        $img2x2 = pack('C*', 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 128, 0, 255, 0, 128);
        $mask2x2 = pack('C*', 255, 128, 64, 0);

        $doc = [
            'width' => 4,
            'height' => 4,
            'background' => '#204060',
            'layers' => [
                ['kind' => 'fill', 'color' => 'rgba(255, 0, 0, 0.5)', 'position' => ['x' => 0, 'y' => 0, 'width' => 3, 'height' => 3], 'blendMode' => 'normal', 'opacity' => 0.8],
                [
                    'kind' => 'gradient',
                    'gradient' => ['type' => 'linear', 'x0' => 0, 'y0' => 0, 'x1' => 1, 'y1' => 0, 'stops' => [['offset' => 0, 'color' => '#000000'], ['offset' => 1, 'color' => '#ffffff']]],
                    'position' => ['x' => 1, 'y' => 1, 'width' => 3, 'height' => 2],
                    'blendMode' => 'multiply',
                    'opacity' => 0.5,
                ],
                [
                    'kind' => 'gradient',
                    'gradient' => ['type' => 'radial', 'cx' => 0.5, 'cy' => 0.5, 'r' => 0.5, 'stops' => [['offset' => 0, 'color' => '#ff00ff'], ['offset' => 1, 'color' => 'transparent']]],
                    'position' => ['x' => 0, 'y' => 2, 'width' => 2, 'height' => 2],
                    'blendMode' => 'screen',
                ],
                [
                    'kind' => 'image',
                    'src' => $img2x2,
                    'position' => ['x' => 2, 'y' => 2, 'width' => 2, 'height' => 2],
                    'blendMode' => 'overlay',
                    'mask' => ['data' => $mask2x2, 'width' => 2, 'height' => 2],
                ],
            ],
        ];

        $rgba = ImageCompositor::compositeRgba($doc, $fakeCodec);
        $encoded = ImageCompositor::compositeImage($doc, ['format' => 'webp', 'quality' => 85, 'resize' => ['width' => 2, 'height' => 2]], ['raster' => $fakeCodec]);

        // Also test built-in pure-PHP PNG round-trip (zero GD)
        $pureCodec = ImageCompositor::createPurePhpPngCodec();
        $realPng = ImageCompositor::compositeImage(['width' => 4, 'height' => 4, 'background' => '#112233', 'layers' => []], ['format' => 'png'], ['raster' => $pureCodec]);
        self::assertStringStartsWith("\x89PNG\r\n\x1A\n", $realPng);
        $decodedReal = $pureCodec->decode($realPng);
        self::assertSame(4, $decodedReal['width']);
        self::assertSame(4, $decodedReal['height']);

        $handler = ImageCompositor::createImageCompositeHandler(['filename' => 'banner', 'deps' => ['raster' => $fakeCodec]]);
        $hOk = $this->makeResShim();
        $handler([
            'body' => [
                'doc' => [
                    'width' => 2,
                    'height' => 2,
                    'background' => '#ffffff',
                    'layers' => [['kind' => 'fill', 'color' => '#ff0000', 'position' => ['x' => 0, 'y' => 0, 'width' => 1, 'height' => 2]]],
                ],
                'options' => ['format' => 'jpeg', 'quality' => 90],
            ],
        ], $hOk['res']);
        $hBad = $this->makeResShim();
        $handler(['body' => ['doc' => ['width' => 2, 'height' => 2, 'layers' => [['kind' => 'bogus', 'position' => ['x' => 0, 'y' => 0]]]]]], $hBad['res']);

        $bonds = new Bonds;
        $bondErrs = [];
        try {
            ImageCompositor::getRasterCodec($bonds);
        } catch (RuntimeException $e) {
            $bondErrs['unbonded'] = $e->getMessage();
        }
        $bonds->bond('image', new \stdClass);
        try {
            ImageCompositor::getRasterCodec($bonds);
        } catch (RuntimeException $e) {
            $bondErrs['missingMethods'] = $e->getMessage();
        }

        self::assertSame($ref['colors'], $colors);
        self::assertSame($ref['blends'], $blends);
        self::assertSame($ref['lerped'], $lerped);
        self::assertSame($ref['clamp'], [ImageCompositor::clamp(-5, 0, 10), ImageCompositor::clamp(5, 0, 10), ImageCompositor::clamp(15, 0, 10)]);
        self::assertSame($ref['rgbaHex'], bin2hex($rgba['data']));
        self::assertSame($ref['encodedJson'], json_decode($encoded, true, 512, JSON_THROW_ON_ERROR));
        self::assertSame($ref['formats'], [
            'ct' => [ImageCompositor::contentTypeForFormat('png'), ImageCompositor::contentTypeForFormat('jpeg'), ImageCompositor::contentTypeForFormat('webp')],
            'ext' => [ImageCompositor::extensionForFormat('png'), ImageCompositor::extensionForFormat('jpeg'), ImageCompositor::extensionForFormat('webp')],
        ]);
        self::assertSame($ref['isCodec'], [ImageCompositor::isRasterCodec($fakeCodec), ImageCompositor::isRasterCodec([]), ImageCompositor::isRasterCodec(null)]);
        self::assertSame($ref['hOk'], $hOk['out']);
        self::assertSame($ref['hBad'], $hBad['out']);
        self::assertSame($ref['bondErrs'], $bondErrs);
    }

    public function test_canvas_render(): void
    {
        $ref = $this->reference('canvas-render');
        $samplePngB64 = (string) $ref['samplePngB64'];

        $doc = [
            'width' => 200,
            'height' => 100,
            'background' => '#f0f4f8',
            'layers' => [
                ['kind' => 'rect', 'x' => 10, 'y' => 12, 'width' => 60, 'height' => 30, 'radius' => 6, 'fill' => '#2563eb', 'stroke' => '#1e3a8a', 'strokeWidth' => 2, 'opacity' => 0.9],
                ['kind' => 'ellipse', 'x' => 80, 'y' => 20, 'width' => 40, 'height' => 20, 'fill' => '#16a34a'],
                ['kind' => 'line', 'x1' => 5, 'y1' => 5, 'x2' => 195, 'y2' => 95, 'stroke' => '#dc2626', 'strokeWidth' => 1.5],
                ['kind' => 'path', 'd' => 'M10 80 L50 80 h20 v10 H10 Z', 'fill' => '#f59e0b', 'stroke' => '#000'],
                ['kind' => 'text', 'x' => 100, 'y' => 50, 'text' => 'Hello & <World>', 'fontFamily' => 'Inter', 'fontSize' => 18, 'fontWeight' => 'bold', 'italic' => true, 'fill' => '#111111', 'stroke' => '#ffffff', 'strokeWidth' => 0.5, 'align' => 'center', 'baseline' => 'middle'],
                ['kind' => 'image', 'x' => 150, 'y' => 10, 'width' => 24, 'height' => 24, 'data' => "data:image/png;base64,{$samplePngB64}"],
                [
                    'kind' => 'group',
                    'x' => 5,
                    'y' => 10,
                    'rotation' => 15,
                    'scaleX' => 1.5,
                    'scaleY' => 0.5,
                    'opacity' => 0.75,
                    'children' => [['kind' => 'rect', 'x' => 0, 'y' => 0, 'width' => 10, 'height' => 10, 'fill' => '#000']],
                ],
            ],
        ];

        $svgRes = CanvasRender::renderCanvasDocument($doc, ['format' => 'svg', 'width' => 400, 'height' => 200]);
        $pdfRes = CanvasRender::renderCanvasDocument($doc, ['format' => 'pdf']);

        // Default pure-PHP PNG rasterizer test
        CanvasRender::setCanvasModule(null);
        $realPng = CanvasRender::renderCanvasDocument($doc, ['format' => 'png', 'dpi' => 2]);
        self::assertStringStartsWith("\x89PNG\r\n\x1A\n", $realPng['buffer']);
        $ihdr = unpack('Nw/Nh', substr($realPng['buffer'], 16, 8));
        self::assertSame(['w' => 400, 'h' => 200], $ihdr);

        // Spy CanvasModule test verifying exact 2D call sequence parity with JS
        $trace = [];
        CanvasRender::setCanvasModule([
            'createCanvas' => static function (int $w, int $h) use (&$trace): array {
                $trace[] = ['createCanvas', $w, $h];
                $ctx = new class($trace)
                {
                    /** @param list<list<mixed>> $trace */
                    public function __construct(public array &$trace) {}

                    public function __set(string $name, mixed $value): void
                    {
                        $this->trace[] = [$name, $value];
                    }

                    public function save(): void
                    {
                        $this->trace[] = ['save'];
                    }

                    public function restore(): void
                    {
                        $this->trace[] = ['restore'];
                    }

                    public function translate(float $x, float $y): void
                    {
                        $this->trace[] = ['translate', $x, $y];
                    }

                    public function rotate(float $a): void
                    {
                        $this->trace[] = ['rotate', round($a, 6)];
                    }

                    public function scale(float $x, float $y): void
                    {
                        $this->trace[] = ['scale', $x, $y];
                    }

                    public function beginPath(): void
                    {
                        $this->trace[] = ['beginPath'];
                    }

                    public function closePath(): void
                    {
                        $this->trace[] = ['closePath'];
                    }

                    public function rect(float $x, float $y, float $w, float $h): void
                    {
                        $this->trace[] = ['rect', $x, $y, $w, $h];
                    }

                    public function moveTo(float $x, float $y): void
                    {
                        $this->trace[] = ['moveTo', $x, $y];
                    }

                    public function lineTo(float $x, float $y): void
                    {
                        $this->trace[] = ['lineTo', $x, $y];
                    }

                    public function ellipse(float $x, float $y, float $rx, float $ry, float $rot, float $s, float $e): void
                    {
                        $this->trace[] = ['ellipse', $x, $y, $rx, $ry, $rot, $s, round($e, 6)];
                    }

                    public function fill(): void
                    {
                        $this->trace[] = ['fill'];
                    }

                    public function stroke(): void
                    {
                        $this->trace[] = ['stroke'];
                    }

                    public function fillText(string $t, float $x, float $y): void
                    {
                        $this->trace[] = ['fillText', $t, $x, $y];
                    }

                    public function strokeText(string $t, float $x, float $y): void
                    {
                        $this->trace[] = ['strokeText', $t, $x, $y];
                    }

                    public function fillRect(float $x, float $y, float $w, float $h): void
                    {
                        $this->trace[] = ['fillRect', $x, $y, $w, $h];
                    }

                    public function drawImage(mixed $img, float $x, float $y, float $w, float $h): void
                    {
                        $this->trace[] = ['drawImage', is_string($img) ? 'string' : gettype($img), $x, $y, $w, $h];
                    }
                };

                return [
                    'getContext' => static fn (): object => $ctx,
                    'toBuffer' => static fn (): string => 'FAKEPNG',
                ];
            },
            'loadImage' => static function (string $src) use (&$trace): string {
                $trace[] = ['loadImage', substr($src, 0, 22)];

                return 'IMG_HANDLE';
            },
        ]);
        try {
            $pngSpyRes = CanvasRender::renderCanvasDocument($doc, ['format' => 'png', 'dpi' => 2]);
        } finally {
            CanvasRender::setCanvasModule(null);
        }

        $handler = CanvasRender::createCanvasRenderHandler(['filename' => 'poster']);
        $hSvg = $this->makeResShim();
        $handler(['body' => ['doc' => $doc, 'options' => ['format' => 'svg']]], $hSvg['res']);
        $hBad = $this->makeResShim();
        $handler(['body' => ['doc' => $doc, 'options' => ['format' => 'gif']]], $hBad['res']);

        $errs = [];
        try {
            CanvasRender::renderPng(['width' => 40000, 'height' => 100, 'layers' => []], ['format' => 'png']);
        } catch (RangeException $e) {
            $errs['limit'] = $e->getMessage();
        }
        try {
            CanvasRender::createCanvasRenderHandler(['filename' => '../bad']);
        } catch (TypeError $e) {
            $errs['badFile'] = $e->getMessage();
        }

        self::assertSame($ref['contentTypes'], ['png' => CanvasRender::PNG_CONTENT_TYPE, 'svg' => CanvasRender::SVG_CONTENT_TYPE, 'pdf' => CanvasRender::PDF_CONTENT_TYPE]);
        self::assertSame($ref['svg'], $svgRes['buffer']);
        self::assertSame($ref['svgMeta'], ['contentType' => $svgRes['contentType'], 'extension' => $svgRes['extension']]);
        self::assertSame($ref['pdfB64'], base64_encode($pdfRes['buffer']));
        self::assertSame($ref['pdfMeta'], ['contentType' => $pdfRes['contentType'], 'extension' => $pdfRes['extension']]);
        self::assertSame($ref['pngSpyBuf'], $pngSpyRes['buffer']);
        self::assertEquals($ref['trace'], $trace);
        self::assertSame($ref['hSvg'], $hSvg['out']);
        self::assertSame($ref['hBad'], $hBad['out']);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_animation_renderer(): void
    {
        $ref = $this->reference('animation-renderer');

        $doc = [
            'width' => 320,
            'height' => 180,
            'fps' => 10,
            'duration' => 0.5,
            'background' => '#111111',
            'layers' => [
                [
                    'id' => 'box',
                    'kind' => 'rect',
                    'shape' => ['x' => 0, 'y' => 0, 'width' => 40, 'height' => 20, 'fill' => '#000000'],
                    'transform' => ['x' => 10, 'y' => 20, 'opacity' => 1],
                    'tracks' => [
                        'transform.x' => [
                            ['time' => 0, 'value' => 0, 'easing' => 'ease-in'],
                            ['time' => 0.5, 'value' => 100],
                        ],
                        'transform.opacity' => [
                            ['time' => 0, 'value' => 1, 'easing' => 'ease-out'],
                            ['time' => 0.5, 'value' => 0],
                        ],
                        'fill' => [
                            ['time' => 0, 'value' => '#000000', 'easing' => 'linear'],
                            ['time' => 0.5, 'value' => '#ff8040'],
                        ],
                    ],
                ],
                [
                    'id' => 'lbl',
                    'kind' => 'text',
                    'shape' => ['x' => 5, 'y' => 5, 'text' => 'Hi'],
                    'tracks' => [
                        'transform.rotation' => [
                            ['time' => 0, 'value' => 0, 'easing' => 'step'],
                            ['time' => 0.25, 'value' => 90, 'easing' => 'ease-in-out'],
                            ['time' => 0.5, 'value' => 180],
                        ],
                    ],
                ],
            ],
        ];

        $easings = [
            'linear' => AnimationRenderer::applyEasing(0.25, 'linear'),
            'step' => AnimationRenderer::applyEasing(0.75, 'step'),
            'easeIn' => AnimationRenderer::applyEasing(0.5, 'ease-in'),
            'easeOut' => AnimationRenderer::applyEasing(0.5, 'ease-out'),
            'easeInOutLow' => AnimationRenderer::applyEasing(0.25, 'ease-in-out'),
            'easeInOutHigh' => AnimationRenderer::applyEasing(0.75, 'ease-in-out'),
            'clampLow' => AnimationRenderer::applyEasing(-1, 'linear'),
            'clampHigh' => AnimationRenderer::applyEasing(2, 'linear'),
        ];
        $colors = [
            'rgb' => AnimationRenderer::lerpColor('#000000', '#ff8040', 0.5),
            'rgba' => AnimationRenderer::lerpColor('#00000000', '#ff0000ff', 0.5),
            'nonHex' => AnimationRenderer::lerpColor('red', 'blue', 0.25),
        ];

        $renderedFrames = [];
        $renderer = AnimationRenderer::createAnimationRenderer([
            'canvas' => [
                'renderFrame' => static function (array $snapshot, array $opts) use (&$renderedFrames): array {
                    $layers = is_array($snapshot['layers'] ?? null) ? $snapshot['layers'] : [];
                    $renderedFrames[] = ['opts' => $opts, 'layerCount' => count($layers)];

                    return ['buffer' => 'FRAME-'.count($renderedFrames)];
                },
            ],
            'ffmpeg' => [
                'encodeMp4' => static fn (array $frames, array $opts): string => "MP4:{$opts['fps']}:{$opts['width']}x{$opts['height']}:".count($frames),
                'encodeGif' => static fn (array $frames, array $opts): string => "GIF:{$opts['fps']}:{$opts['width']}x{$opts['height']}:".count($frames),
            ],
        ]);

        $lottieJob = $renderer->submitAnimation($doc, ['format' => 'lottie', 'jobId' => 'job-lottie']);
        $mp4Job = $renderer->submitAnimation($doc, ['format' => 'mp4', 'jobId' => 'job-mp4']);
        $mp4Snap = $renderer->status('job-mp4');
        $cancelFinished = $renderer->cancel('job-mp4');

        AnimationRenderer::configureAnimationRenderer();
        $hPost = $this->makeResShim();
        (AnimationRenderer::createAnimationRenderHandler())(['body' => ['doc' => $doc, 'options' => ['format' => 'lottie', 'jobId' => 'http-1']]], $hPost['res']);
        $hStatus = $this->makeResShim();
        (AnimationRenderer::createAnimationStatusHandler())(['params' => ['id' => 'http-1']], $hStatus['res']);
        $hDl = $this->makeResShim();
        (AnimationRenderer::createAnimationStatusHandler())(['params' => ['id' => 'http-1'], 'query' => ['download' => '1']], $hDl['res']);
        $hCancel409 = $this->makeResShim();
        (AnimationRenderer::createAnimationCancelHandler())(['params' => ['id' => 'http-1']], $hCancel409['res']);
        $h404 = $this->makeResShim();
        (AnimationRenderer::createAnimationStatusHandler())(['params' => ['id' => 'nope']], $h404['res']);

        self::assertEquals($ref['easings'], $easings);
        self::assertEquals($ref['lerp'], AnimationRenderer::lerp(10, 30, 0.25));
        self::assertSame($ref['colors'], $colors);
        self::assertEquals($ref['snap0'], AnimationRenderer::snapshotAtTime($doc, 0));
        self::assertEquals($ref['snapMid'], AnimationRenderer::snapshotAtTime($doc, 0.25));
        self::assertEquals($ref['lottie'], AnimationRenderer::toLottie($doc, ['fps' => 10, 'width' => 320, 'height' => 180]));

        $lottieResult = $lottieJob['result'] ?? null;
        self::assertIsArray($lottieResult);
        self::assertSame($ref['lottieRes']['contentType'], $lottieResult['contentType']);
        self::assertSame($ref['lottieRes']['extension'], $lottieResult['extension']);
        self::assertSame($ref['lottieRes']['frameCount'], $lottieResult['frameCount']);
        self::assertEquals($ref['lottieRes']['json'], json_decode($lottieResult['buffer'], true, 512, JSON_THROW_ON_ERROR));

        $mp4Result = $mp4Job['result'] ?? null;
        self::assertIsArray($mp4Result);
        self::assertSame($ref['mp4Res'], [
            'contentType' => $mp4Result['contentType'],
            'extension' => $mp4Result['extension'],
            'frameCount' => $mp4Result['frameCount'],
            'body' => $mp4Result['buffer'],
        ]);
        self::assertSame($ref['mp4Snap'], $mp4Snap);
        self::assertSame($ref['cancelFinished'], $cancelFinished);
        self::assertSame($ref['renderedFrames'], $renderedFrames);
        self::assertSame(202, $hPost['out']['status']);
        self::assertSame($ref['hStatus'], $hStatus['out']);
        self::assertSame($ref['hDlHeaders'], $hDl['out']['headers']);
        self::assertSame($ref['hDlStatus'], $hDl['out']['status']);
        self::assertSame($ref['hCancel409'], $hCancel409['out']);
        self::assertSame($ref['h404'], $h404['out']);
    }

    public function test_export_pptx(): void
    {
        $ref = $this->reference('export-pptx');
        $samplePng = base64_decode((string) $ref['samplePngB64'], true);
        self::assertIsString($samplePng);

        $deck = [
            'title' => 'Q1 Report: /Bad*Chars?',
            'author' => 'Alice',
            'subject' => 'Quarterly',
            'company' => 'Molecule Dev, Inc.',
            'slides' => [
                [
                    'layout' => 'widescreen',
                    'background' => '#ffffff',
                    'notes' => 'Speaker note for slide 1',
                    'elements' => [
                        ['kind' => 'text', 'x' => 0.5, 'y' => 0.5, 'w' => 8, 'h' => 1, 'body' => "Hello\nWorld", 'fontFace' => 'Arial', 'fontSize' => 24, 'color' => '#1f2937', 'bold' => true, 'align' => 'center', 'valign' => 'middle'],
                        ['kind' => 'shape', 'shape' => 'roundedRect', 'x' => 1, 'y' => 2, 'w' => 3, 'h' => 1.5, 'fill' => '#2563eb', 'line' => '#1e40af', 'lineWidth' => 2, 'rectRadius' => 0.2],
                        ['kind' => 'image', 'x' => 5, 'y' => 2, 'w' => 2, 'h' => 2, 'data' => 'data:image/png;base64,'.$ref['samplePngB64'], 'altText' => 'QR'],
                    ],
                ],
                [
                    'elements' => [
                        [
                            'kind' => 'chart',
                            'chart' => 'bar',
                            'x' => 1,
                            'y' => 1,
                            'w' => 8,
                            'h' => 4,
                            'title' => 'Sales',
                            'series' => [['name' => '2026', 'data' => [['label' => 'Q1', 'value' => 10], ['label' => 'Q2', 'value' => 25]]]],
                        ],
                        ['kind' => 'image', 'x' => 9.5, 'y' => 1, 'w' => 2, 'h' => 2, 'src' => 'logo.png'],
                    ],
                ],
            ],
        ];

        $exported = ExportPptx::exportPptx($deck, ['resolveImage' => static fn (): string => $samplePng]);

        // Verify valid OOXML ZIP structure
        $tmpZip = tempnam(sys_get_temp_dir(), 'pptx-verify-');
        self::assertIsString($tmpZip);
        try {
            file_put_contents($tmpZip, $exported['buffer']);
            $zip = new ZipArchive;
            self::assertTrue($zip->open($tmpZip) === true);
            self::assertNotFalse($zip->getFromName('[Content_Types].xml'));
            self::assertNotFalse($zip->getFromName('ppt/presentation.xml'));
            self::assertNotFalse($zip->getFromName('ppt/slides/slide1.xml'));
            self::assertNotFalse($zip->getFromName('ppt/slides/slide2.xml'));
            self::assertNotFalse($zip->getFromName('ppt/notesSlides/notesSlide1.xml'));
            self::assertNotFalse($zip->getFromName('ppt/charts/chart1.xml'));
            self::assertSame($samplePng, $zip->getFromName('ppt/media/image1.png'));
            self::assertSame($samplePng, $zip->getFromName('ppt/media/image2.png'));
            $core = (string) $zip->getFromName('docProps/core.xml');
            self::assertStringContainsString('Alice', $core);
            $zip->close();
        } finally {
            @unlink($tmpZip);
        }

        $handler = ExportPptx::createPptxExportHandler();
        $hOk = $this->makeResShim();
        $handler([
            'body' => [
                'deck' => ['title' => 'Simple', 'slides' => [['elements' => [['kind' => 'text', 'x' => 1, 'y' => 1, 'w' => 4, 'h' => 1, 'body' => 'Hi']]]]],
                'options' => ['filename' => 'custom-name'],
            ],
        ], $hOk['res']);
        $hNoResolver = $this->makeResShim();
        $handler([
            'body' => ['slides' => [['elements' => [['kind' => 'image', 'x' => 1, 'y' => 1, 'w' => 2, 'h' => 2, 'src' => '/etc/passwd']]]]],
        ], $hNoResolver['res']);

        $errs = [];
        try {
            ExportPptx::assertSafeImageFormat(['bytes' => "icns\x00\x00\x00\x08"]);
        } catch (RuntimeException $e) {
            $errs['icns'] = $e->getMessage();
        }
        try {
            ExportPptx::assertSafeImageFormat(['bytes' => "\xFF\x0A\x00\x00"]);
        } catch (RuntimeException $e) {
            $errs['jxl'] = $e->getMessage();
        }
        try {
            ExportPptx::assertSafeImageFormat(['bytes' => "\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"]);
        } catch (RuntimeException $e) {
            $errs['heif'] = $e->getMessage();
        }
        try {
            ExportPptx::exportPptx(['slides' => [['elements' => [['kind' => 'image', 'x' => 0, 'y' => 0, 'w' => 1, 'h' => 1, 'src' => 'a.png']]]]]);
        } catch (RuntimeException $e) {
            $errs['noResolver'] = $e->getMessage();
        }

        self::assertSame($ref['contentType'], ExportPptx::PPTX_CONTENT_TYPE);
        self::assertSame($ref['filenames'], [
            ExportPptx::sanitizeFilename('Q1 Report: /Bad*Chars?'),
            ExportPptx::sanitizeFilename('already.pptx'),
            ExportPptx::sanitizeFilename('   '),
        ]);
        self::assertSame($ref['blocked'], [
            ExportPptx::sniffBlockedFormat('icns1234'),
            ExportPptx::sniffBlockedFormat("\xFF\x0A\x01\x02"),
            ExportPptx::sniffBlockedFormat("\x00\x00\x00\x14ftypjxl "),
            ExportPptx::sniffBlockedFormat("\x00\x00\x00\x14ftypheic"),
            ExportPptx::sniffBlockedFormat($samplePng),
        ]);
        self::assertSame($ref['blockedLabels'], [
            ExportPptx::blockedFormatFromLabel('icon.icns'),
            ExportPptx::blockedFormatFromLabel('image/jxl'),
            ExportPptx::blockedFormatFromLabel('photo.heic'),
            ExportPptx::blockedFormatFromLabel('image/png'),
        ]);
        self::assertSame($ref['mimes'], [
            ExportPptx::sniffImageMime($samplePng),
            ExportPptx::sniffImageMime("\xFF\xD8\xFF\xE0"),
            ExportPptx::sniffImageMime('GIF89a'),
            ExportPptx::sniffImageMime("RIFF\x00\x00\x00\x00WEBP"),
            ExportPptx::sniffImageMime("BM\x00\x00"),
            ExportPptx::sniffImageMime('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
            ExportPptx::sniffImageMime('plain text'),
        ]);
        self::assertSame($ref['exportedMeta'], [
            'filename' => $exported['filename'],
            'contentType' => $exported['contentType'],
            'startsPk' => substr($exported['buffer'], 0, 2),
        ]);
        self::assertSame($ref['hOkStatus'], $hOk['out']['status']);
        self::assertSame($ref['hOkHeaders'], ['ct' => $hOk['out']['headers']['Content-Type'], 'cd' => $hOk['out']['headers']['Content-Disposition']]);
        self::assertSame($ref['hNoResolver'], $hNoResolver['out']);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_wallet_pass(): void
    {
        $ref = $this->reference('wallet-pass');

        $zipBuf = WalletPass::buildZipBuffer([
            ['name' => 'hello.txt', 'data' => 'Hello World'],
            ['name' => 'café.txt', 'data' => 'utf8 name'],
        ]);

        $privateKey = (string) $ref['privateKey'];
        $publicKey = (string) $ref['publicKey'];

        $jwtEvent = WalletPass::createGoogleWalletJwt(
            ['id' => '123.event-cls'],
            ['id' => '123.event-obj', 'classId' => '123.event-cls', 'state' => 'ACTIVE'],
            ['clientEmail' => 'issuer@example.iam.gserviceaccount.com', 'privateKey' => $privateKey],
            ['https://example.com'],
            'eventTicket',
            (int) $ref['jwtEventDecoded']['payload']['iat']
        );
        $jwtCoupon = WalletPass::createGoogleWalletJwt(
            ['id' => '123.coupon-cls'],
            ['id' => '123.coupon-obj', 'classId' => '123.coupon-cls', 'state' => 'ACTIVE'],
            ['clientEmail' => 'issuer@example.iam.gserviceaccount.com', 'privateKey' => $privateKey],
            null,
            'coupon',
            (int) $ref['jwtCouponDecoded']['payload']['iat']
        );

        // Verify RS256 signature with OpenSSL
        $parts = explode('.', $jwtEvent);
        self::assertCount(3, $parts);
        $sigBin = base64_decode(strtr($parts[2], '-_', '+/'), true);
        self::assertIsString($sigBin);
        self::assertSame(1, openssl_verify($parts[0].'.'.$parts[1], $sigBin, $publicKey, OPENSSL_ALGO_SHA256));

        $decodeJwt = static function (string $tok): array {
            $p = explode('.', $tok);

            return [
                'header' => json_decode((string) base64_decode(strtr($p[0], '-_', '+/'), true), true, 512, JSON_THROW_ON_ERROR),
                'payload' => json_decode((string) base64_decode(strtr($p[1], '-_', '+/'), true), true, 512, JSON_THROW_ON_ERROR),
            ];
        };

        // Generate self-signed cert + WWDR cert via OpenSSL to exercise real Apple .pkpass CMS signing
        $pkeyRes = openssl_pkey_get_private($privateKey);
        self::assertNotFalse($pkeyRes);
        $csr = openssl_csr_new(['commonName' => 'pass.com.example.test'], $pkeyRes);
        self::assertInstanceOf(\OpenSSLCertificateSigningRequest::class, $csr);
        $x509 = openssl_csr_sign($csr, null, $pkeyRes, 1);
        self::assertNotFalse($x509);
        $certPem = '';
        openssl_x509_export($x509, $certPem);

        $pkpass = WalletPass::createApplePass(
            [
                'formatVersion' => 1,
                'passTypeIdentifier' => 'pass.com.example.test',
                'teamIdentifier' => 'ABCDE12345',
                'serialNumber' => 'ticket-1',
                'organizationName' => 'Example',
                'description' => 'Event Pass',
            ],
            [
                'signerCertPem' => $certPem,
                'signerKeyPem' => $privateKey,
                'wwdrCertPem' => $certPem,
            ],
            ['icon.png' => "\x89PNG\r\n\x1A\n"]
        );

        $tmpPk = tempnam(sys_get_temp_dir(), 'pkpass-verify-');
        self::assertIsString($tmpPk);
        try {
            file_put_contents($tmpPk, $pkpass);
            $z = new ZipArchive;
            self::assertTrue($z->open($tmpPk) === true);
            $passJson = $z->getFromName('pass.json');
            $manifestJson = $z->getFromName('manifest.json');
            $sigDer = $z->getFromName('signature');
            $icon = $z->getFromName('icon.png');
            $z->close();
            self::assertIsString($passJson);
            self::assertIsString($manifestJson);
            self::assertIsString($sigDer);
            self::assertSame("\x89PNG\r\n\x1A\n", $icon);
            $manifest = json_decode($manifestJson, true, 512, JSON_THROW_ON_ERROR);
            self::assertSame(sha1($passJson), $manifest['pass.json']);
            self::assertSame(sha1("\x89PNG\r\n\x1A\n"), $manifest['icon.png']);
            self::assertGreaterThan(100, strlen($sigDer));
        } finally {
            @unlink($tmpPk);
        }

        $gHandler = WalletPass::createGoogleWalletPassHandler([
            'saveUrlPrefix' => 'https://pay.test/save/',
            'resolve' => static fn (string $id): ?array => $id === 'p1' ? [
                'passClass' => ['id' => '123.cls'],
                'passObject' => ['id' => '123.obj', 'classId' => '123.cls'],
                'serviceAccount' => ['clientEmail' => 'issuer@example.iam.gserviceaccount.com', 'privateKey' => $privateKey],
                'passType' => 'loyalty',
            ] : null,
        ]);
        $hGoogleOk = $this->makeResShim();
        $gHandler(['params' => ['passId' => 'p1']], $hGoogleOk['res']);
        $hGoogle404 = $this->makeResShim();
        $gHandler(['params' => ['passId' => 'missing']], $hGoogle404['res']);
        $hGoogle400 = $this->makeResShim();
        $gHandler(['params' => ['passId' => '']], $hGoogle400['res']);

        $errs = [];
        try {
            WalletPass::createGoogleWalletJwt(['id' => '1'], ['id' => '2', 'classId' => '1'], ['clientEmail' => 'a@b.com', 'privateKey' => 'not-a-key']);
        } catch (RuntimeException $e) {
            $errs['badGoogleKey'] = $e->getMessage();
        }
        try {
            WalletPass::createApplePass(
                ['formatVersion' => 1, 'passTypeIdentifier' => 'p', 'teamIdentifier' => 't', 'serialNumber' => 's', 'organizationName' => 'o', 'description' => 'd'],
                ['signerCertPem' => 'bad', 'signerKeyPem' => 'bad', 'wwdrCertPem' => 'bad'],
                ['../escape.png' => 'x']
            );
        } catch (RuntimeException $e) {
            $errs['badAsset'] = $e->getMessage();
        }
        try {
            WalletPass::createApplePass(
                ['formatVersion' => 1, 'passTypeIdentifier' => 'p', 'teamIdentifier' => 't', 'serialNumber' => 's', 'organizationName' => 'o', 'description' => 'd'],
                ['signerCertPem' => 'bad', 'signerKeyPem' => 'bad', 'wwdrCertPem' => 'bad']
            );
        } catch (RuntimeException $e) {
            $errs['badCert'] = $e->getMessage();
        }

        self::assertSame($ref['contentType'], WalletPass::PKPASS_CONTENT_TYPE);
        self::assertSame($ref['crc32'], WalletPass::crc32('123456789'));
        self::assertSame($ref['sha1Hex'], WalletPass::sha1Hex('hello'));
        self::assertSame($ref['zipB64'], base64_encode($zipBuf));
        self::assertSame($ref['jwtEventDecoded'], $decodeJwt($jwtEvent));
        self::assertSame($ref['jwtCouponDecoded'], $decodeJwt($jwtCoupon));
        self::assertIsString($hGoogleOk['out']['redirect']);
        self::assertSame($ref['hGoogleOkPrefix'], substr($hGoogleOk['out']['redirect'], 0, strlen('https://pay.test/save/')));
        $hGooglePayload = $decodeJwt(substr($hGoogleOk['out']['redirect'], strlen('https://pay.test/save/')))['payload'];
        $hGooglePayload['iat'] = $ref['hGoogleOkPayload']['iat'];
        self::assertSame($ref['hGoogleOkPayload'], $hGooglePayload);
        self::assertSame($ref['hGoogle404'], $hGoogle404['out']);
        self::assertSame($ref['hGoogle400'], $hGoogle400['out']);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_audio_render(): void
    {
        $ref = $this->reference('audio-render');

        $session = [
            'duration' => 12,
            'masterVolume' => 0.9,
            'channels' => [
                [
                    'id' => 'drums',
                    'volume' => 0.8,
                    'pan' => -0.25,
                    'effects' => [
                        ['kind' => 'gain', 'params' => ['gain' => 1.5]],
                        ['kind' => 'lowpass', 'params' => ['frequency' => 8000]],
                        ['kind' => 'highpass', 'params' => ['f' => 80]],
                        ['kind' => 'reverb', 'params' => ['delays' => '40', 'decays' => '0.3']],
                        ['kind' => 'unknown-fx'],
                    ],
                    'clips' => [
                        ['audioUrl' => '/media/kick.wav', 'startTime' => 0, 'duration' => 4],
                        ['audioUrl' => '/media/snare.wav', 'startTime' => 1.5, 'duration' => 2, 'sourceOffset' => 0.25],
                    ],
                ],
                [
                    'id' => 'muted_ch',
                    'muted' => true,
                    'clips' => [['audioUrl' => '/media/ignored.wav', 'startTime' => 0, 'duration' => 1]],
                ],
                [
                    'id' => 'vox',
                    'clips' => [['audioUrl' => '/media/vox.wav', 'startTime' => 2, 'duration' => 5]],
                ],
            ],
        ];

        $cmdMp3 = AudioRender::buildFfmpegArgs($session, ['format' => 'mp3', 'sampleRate' => 48000, 'channels' => 2, 'bitrate' => '256k'], '/out/mix.mp3');
        $cmdSilentWav = AudioRender::buildFfmpegArgs(['duration' => 3, 'channels' => []], ['format' => 'wav', 'sampleRate' => 44100, 'channels' => 1], '/out/silent.wav');
        $cmdRemoteFlac = AudioRender::buildFfmpegArgs(
            ['duration' => 2, 'channels' => [['id' => 'c1', 'clips' => [['audioUrl' => 'https://cdn.example.com/a.wav', 'startTime' => 0, 'duration' => 2]]]]],
            ['format' => 'flac', 'sampleRate' => 44100, 'channels' => 2, 'allowRemoteSources' => true],
            '/out/r.flac'
        );

        $dir = sys_get_temp_dir().'/audio-php-'.bin2hex(random_bytes(6));
        $mediaRoot = $dir.'/media';
        $outputDir = $dir.'/out';
        mkdir($mediaRoot, 0755, true);
        mkdir($outputDir, 0755, true);
        file_put_contents($mediaRoot.'/clip.wav', 'RIFF');

        $bonds = new Bonds;
        $bonds->bond('queue', new QueueProvider);
        AudioRender::resetJobStore();

        try {
            $routes = AudioRender::createAudioRenderRoutes(['mediaRoot' => $mediaRoot, 'outputDir' => $outputDir], $bonds);
            $hEnq = $this->makeResShim();
            $routes['enqueue']([
                'body' => [
                    'session' => ['duration' => 4, 'channels' => [['id' => 'ch1', 'clips' => [['audioUrl' => 'clip.wav', 'startTime' => 0, 'duration' => 4]]]]],
                    'options' => ['format' => 'wav', 'sampleRate' => 44100, 'channels' => 2],
                ],
            ], $hEnq['res']);
            self::assertIsArray($hEnq['out']['json']);
            $jobId = (string) $hEnq['out']['json']['id'];

            $hStat = $this->makeResShim();
            $routes['status'](['params' => ['id' => $jobId]], $hStat['res']);
            $hCancel1 = $this->makeResShim();
            $routes['cancel'](['params' => ['id' => $jobId]], $hCancel1['res']);
            $hCancel2 = $this->makeResShim();
            $routes['cancel'](['params' => ['id' => $jobId]], $hCancel2['res']);
            $hBadUrl = $this->makeResShim();
            $routes['enqueue']([
                'body' => [
                    'session' => ['duration' => 4, 'channels' => [['id' => 'ch1', 'clips' => [['audioUrl' => 'http://169.254.169.254/a', 'startTime' => 0, 'duration' => 4]]]]],
                ],
            ], $hBadUrl['res']);

            // Worker processAudioRenderJob with fake spawn
            $workerOut = $outputDir.'/mixed.wav';
            $workerJob = AudioRender::renderAudio(
                ['duration' => 2, 'channels' => []],
                ['format' => 'wav', 'outputPath' => $workerOut],
                $bonds
            );
            $procResult = AudioRender::processAudioRenderJob(
                [
                    'jobId' => (string) $workerJob['id'],
                    'session' => ['duration' => 2, 'channels' => []],
                    'options' => ['format' => 'wav'],
                    'outputPath' => $workerOut,
                    'format' => 'wav',
                ],
                [
                    'spawn' => static function (string $bin, array $args): array {
                        $staged = $args[count($args) - 1];
                        file_put_contents($staged, 'RIFF-WAV-OUT');

                        return ['exitCode' => 0];
                    },
                ]
            );
            self::assertSame('completed', $procResult['status']);
            self::assertSame('RIFF-WAV-OUT', file_get_contents($workerOut));

            $errs = [];
            try {
                AudioRender::sanitizeAudioPath('-evil', 'path');
            } catch (RuntimeException $e) {
                $errs['dash'] = $e->getMessage();
            }
            try {
                AudioRender::sanitizeAudioPath("a\nb", 'path');
            } catch (RuntimeException $e) {
                $errs['ctrl'] = $e->getMessage();
            }
            try {
                AudioRender::sanitizeAudioPath('../a', 'path');
            } catch (RuntimeException $e) {
                $errs['trav'] = $e->getMessage();
            }
            try {
                AudioRender::assertSafeChannelId('bad id!');
            } catch (RuntimeException $e) {
                $errs['badCh'] = $e->getMessage();
            }
            try {
                AudioRender::assertAllowedAudioFormat('ogg');
            } catch (RuntimeException $e) {
                $errs['badFmt'] = $e->getMessage();
            }

            self::assertSame($ref['defaultQueue'], AudioRender::DEFAULT_AUDIO_RENDER_QUEUE);
            self::assertSame($ref['cmdMp3'], $cmdMp3);
            self::assertSame($ref['cmdSilentWav'], $cmdSilentWav);
            self::assertSame($ref['cmdRemoteFlac'], $cmdRemoteFlac);
            self::assertSame($ref['describeEnoent'], AudioRender::describeSpawnFailure(['code' => 'ENOENT', 'message' => 'spawn ffmpeg ENOENT'], '/usr/bin/ffmpeg'));
            self::assertSame($ref['describeOther'], AudioRender::describeSpawnFailure(new RuntimeException('boom'), '/usr/bin/ffmpeg'));
            self::assertSame($ref['hasTrav'], [AudioRender::hasTraversalSegment('a/../b'), AudioRender::hasTraversalSegment('a/b.wav')]);
            self::assertSame($ref['hEnqStatus'], $hEnq['out']['status']);
            self::assertSame($ref['hStatStatus'], $hStat['out']['status']);
            self::assertIsArray($hStat['out']['json']);
            self::assertSame($ref['hStatJobStatus'], $hStat['out']['json']['status']);
            self::assertSame($ref['hCancel1Status'], $hCancel1['out']['status']);
            self::assertIsArray($hCancel1['out']['json']);
            self::assertSame($ref['hCancel1JobStatus'], $hCancel1['out']['json']['status']);
            self::assertSame($ref['hCancel2'], $hCancel2['out']);
            self::assertSame($ref['hBadUrl'], $hBadUrl['out']);
            self::assertSame($ref['errs'], $errs);
        } finally {
            AudioRender::resetJobStore();
            @unlink($mediaRoot.'/clip.wav');
            @unlink($outputDir.'/mixed.wav');
            @rmdir($mediaRoot);
            @rmdir($outputDir);
            @rmdir($dir);
        }
    }

    public function test_video_render(): void
    {
        $ref = $this->reference('video-render');

        $timeline = [
            'duration' => 10,
            'resolution' => ['width' => 1280, 'height' => 720],
            'fps' => 30,
            'tracks' => [
                [
                    'id' => 'v1',
                    'kind' => 'video',
                    'clips' => [
                        ['id' => 'c1', 'source' => '/media/intro.mp4', 'start' => 0, 'duration' => 5, 'sourceStart' => 1.5],
                        ['id' => 'c2', 'source' => '/media/main.mp4', 'start' => 5, 'duration' => 5],
                    ],
                    'effects' => [
                        ['id' => 'e1', 'kind' => 'fade-in', 'start' => 0, 'duration' => 1],
                        ['id' => 'e2', 'kind' => 'fade-out', 'start' => 9, 'duration' => 1],
                        ['id' => 'e3', 'kind' => 'crop', 'start' => 0, 'duration' => 10, 'params' => ['width' => 640, 'height' => 360, 'x' => 10, 'y' => 20]],
                        ['id' => 'e4', 'kind' => 'scale', 'start' => 0, 'duration' => 10, 'params' => ['width' => 1280, 'height' => 720]],
                        ['id' => 'e5', 'kind' => 'volume', 'start' => 0, 'duration' => 10, 'params' => ['level' => 0.8]],
                    ],
                ],
            ],
        ];

        $argvMp4 = VideoRender::buildFfmpegArgs([
            'jobId' => 'vrj_test1',
            'timeline' => $timeline,
            'options' => ['format' => 'mp4', 'codec' => 'libx264', 'crf' => 23, 'outputPath' => '/out/final.mp4'],
        ]);
        $argvWebmRemote = VideoRender::buildFfmpegArgs([
            'jobId' => 'vrj_test2',
            'timeline' => [
                'duration' => 4,
                'resolution' => ['width' => 640, 'height' => 480],
                'fps' => 24,
                'tracks' => [['id' => 'v1', 'kind' => 'video', 'clips' => [['id' => 'c1', 'source' => 'https://cdn.example.com/v.mp4', 'start' => 0, 'duration' => 4]]]],
            ],
            'options' => ['format' => 'webm', 'codec' => 'libvpx-vp9', 'resolution' => ['width' => 320, 'height' => 240], 'fps' => 15, 'allowRemoteSources' => true, 'outputPath' => '/out/out.webm'],
        ]);

        $dir = sys_get_temp_dir().'/video-php-'.bin2hex(random_bytes(6));
        $mediaRoot = $dir.'/media';
        $outputDir = $dir.'/out';
        mkdir($mediaRoot, 0755, true);
        mkdir($outputDir, 0755, true);
        file_put_contents($mediaRoot.'/clip.mp4', 'mp4');

        $bonds = new Bonds;
        $bonds->bond('queue', new QueueProvider);
        VideoRender::setJobStore(VideoRender::createMemoryJobStore());

        try {
            $enqueue = VideoRender::createEnqueueRenderHandler(['mediaRoot' => $mediaRoot, 'outputDir' => $outputDir], $bonds);
            $getStatus = VideoRender::createGetRenderStatusHandler();
            $cancel = VideoRender::createCancelRenderHandler();

            $hEnq = $this->makeResShim();
            $enqueue([
                'body' => [
                    'timeline' => [
                        'duration' => 5,
                        'resolution' => ['width' => 640, 'height' => 360],
                        'fps' => 30,
                        'tracks' => [['id' => 'v1', 'kind' => 'video', 'clips' => [['id' => 'c1', 'source' => 'clip.mp4', 'start' => 0, 'duration' => 5]]]],
                    ],
                    'options' => ['format' => 'mp4', 'crf' => 20],
                ],
            ], $hEnq['res']);
            self::assertIsArray($hEnq['out']['json']);
            $jobId = (string) $hEnq['out']['json']['jobId'];

            $hStat = $this->makeResShim();
            $getStatus(['params' => ['id' => $jobId]], $hStat['res']);
            $hCancel = $this->makeResShim();
            $cancel(['params' => ['id' => $jobId]], $hCancel['res']);
            $h404 = $this->makeResShim();
            $getStatus(['params' => ['id' => 'missing-id']], $h404['res']);
            $hBadTrav = $this->makeResShim();
            $enqueue([
                'body' => [
                    'timeline' => [
                        'duration' => 5,
                        'resolution' => ['width' => 640, 'height' => 360],
                        'fps' => 30,
                        'tracks' => [['id' => 'v1', 'kind' => 'video', 'clips' => [['id' => 'c1', 'source' => '../secret.mp4', 'start' => 0, 'duration' => 5]]]],
                    ],
                ],
            ], $hBadTrav['res']);

            // Worker processRenderJob with fake runner
            $store = VideoRender::createMemoryJobStore();
            $store->set('vrj_worker1', ['status' => 'queued']);
            $workerOut = $outputDir.'/worker-result.mp4';
            $workerFinal = VideoRender::processRenderJob(
                [
                    'jobId' => 'vrj_worker1',
                    'timeline' => [
                        'duration' => 10,
                        'resolution' => ['width' => 640, 'height' => 360],
                        'fps' => 30,
                        'tracks' => [['id' => 'v1', 'kind' => 'video', 'clips' => [['id' => 'c1', 'source' => $mediaRoot.'/clip.mp4', 'start' => 0, 'duration' => 5]]]],
                    ],
                    'options' => ['format' => 'mp4', 'codec' => 'libx264', 'outputPath' => $workerOut],
                ],
                [
                    'jobStore' => $store,
                    'ffmpegRunner' => static function (array $args): array {
                        $staged = $args[count($args) - 1];
                        file_put_contents($staged, 'RENDERED-MP4');

                        return ['exitCode' => 0, 'stderr' => 'frame=100 time=00:00:05.00 bitrate=1000kbits/s'];
                    },
                ]
            );
            self::assertSame('RENDERED-MP4', file_get_contents($workerOut));

            $errs = [];
            try {
                VideoRender::assertSafePath('-i', 'clip.source');
            } catch (Throwable $e) {
                $errs['dash'] = $e->getMessage();
            }
            try {
                VideoRender::assertSafePath('bad space.mp4', 'clip.source');
            } catch (Throwable $e) {
                $errs['chars'] = $e->getMessage();
            }
            try {
                VideoRender::assertEvenDimension(641, 'width');
            } catch (Throwable $e) {
                $errs['odd'] = $e->getMessage();
            }
            try {
                VideoRender::assertAllowedFormat('avi');
            } catch (Throwable $e) {
                $errs['fmt'] = $e->getMessage();
            }
            try {
                VideoRender::assertAllowedCodec('mpeg2');
            } catch (Throwable $e) {
                $errs['codec'] = $e->getMessage();
            }

            self::assertSame($ref['argvMp4'], $argvMp4);
            self::assertSame($ref['argvWebmRemote'], $argvWebmRemote);
            self::assertEquals($ref['progress'], [
                VideoRender::parseFfmpegProgressSeconds('frame=10 time=00:00:02.50 speed=1x'),
                VideoRender::parseFfmpegProgressSeconds("time=00:00:01.00\ntime=01:02:03.25"),
                VideoRender::parseFfmpegProgressSeconds('no time here'),
            ]);
            self::assertSame($ref['actionableEnoent'], VideoRender::toActionableSpawnError(['code' => 'ENOENT', 'message' => 'spawn ffmpeg ENOENT'], '/opt/ffmpeg')->getMessage());
            self::assertSame($ref['hEnqStatus'], $hEnq['out']['status']);
            self::assertSame($ref['hStat'], $hStat['out']);
            self::assertSame($ref['hCancelStatus'], $hCancel['out']['status']);
            self::assertIsArray($hCancel['out']['json']);
            self::assertSame($ref['hCancelState'], $hCancel['out']['json']['status']);
            self::assertSame($ref['h404'], $h404['out']);
            self::assertSame($ref['hBadTrav'], $hBadTrav['out']);
            self::assertSame($ref['workerFinalStatus'], $workerFinal['status']);
            self::assertSame($ref['workerFinalProgress'], $workerFinal['progress']);
            self::assertSame($ref['errs'], $errs);
        } finally {
            VideoRender::setJobStore(null);
            @unlink($mediaRoot.'/clip.mp4');
            @unlink($outputDir.'/worker-result.mp4');
            @rmdir($mediaRoot);
            @rmdir($outputDir);
            @rmdir($dir);
        }
    }
}
