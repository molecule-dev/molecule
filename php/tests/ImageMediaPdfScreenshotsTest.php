<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\HlsStreaming;
use Molecule\Providers\JimpImage;
use Molecule\Providers\PdfKitProvider;
use Molecule\Providers\PuppeteerPdf;
use Molecule\Providers\PuppeteerScreenshots;
use Molecule\Providers\SharpImage;
use PHPUnit\Framework\TestCase;
use RangeException;
use RuntimeException;
use Symfony\Component\Process\Process;

final class ImageMediaPdfScreenshotsTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/image-media-pdf-screenshots.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_image_jimp(): void
    {
        $ref = $this->reference('image-jimp');
        $png = base64_decode((string) $ref['pngB64'], true);
        self::assertIsString($png);

        $jimp = new JimpImage(['defaultJpegQuality' => 85]);
        $pickDims = static fn (array $m): array => [
            'width' => $m['width'],
            'height' => $m['height'],
            'format' => $m['format'],
            'hasAlpha' => $m['hasAlpha'],
        ];

        $meta = $pickDims($jimp->getMetadata($png));
        $resized = $pickDims($jimp->getMetadata($jimp->resize($png, ['width' => 8, 'height' => 4])));
        $cropped = $pickDims($jimp->getMetadata($jimp->crop($png, ['left' => 2, 'top' => 1, 'width' => 6, 'height' => 4])));
        $thumb = $pickDims($jimp->getMetadata($jimp->thumbnail($png, 6)));
        $rotated = $pickDims($jimp->getMetadata($jimp->rotate($png, ['angle' => 90])));
        $flipped = $pickDims($jimp->getMetadata($jimp->flip($png)));
        $flopped = $pickDims($jimp->getMetadata($jimp->flop($png)));
        $jpeg = $pickDims($jimp->getMetadata($jimp->convert($png, 'jpeg', 85)));
        $tiff = $pickDims($jimp->getMetadata($jimp->convert($png, 'tiff')));
        $opt = $pickDims($jimp->getMetadata($jimp->optimize($png, ['format' => 'png', 'quality' => 75])));

        $errs = [];
        try {
            $jimp->convert($png, 'webp');
        } catch (RuntimeException $e) {
            $errs['outWebp'] = $e->getMessage();
        }
        try {
            $jimp->optimize($png, ['format' => 'avif']);
        } catch (RuntimeException $e) {
            $errs['outAvif'] = $e->getMessage();
        }
        try {
            $jimp->getMetadata("RIFF\x10\x00\x00\x00WEBPVP8 ");
        } catch (RuntimeException $e) {
            $errs['inWebp'] = $e->getMessage();
        }
        try {
            $jimp->getMetadata("\x00\x00\x00\x14ftypavif\x00\x00\x00\x00");
        } catch (RuntimeException $e) {
            $errs['inAvif'] = $e->getMessage();
        }

        self::assertSame($ref['supportedFormats'], JimpImage::SUPPORTED_FORMATS);
        self::assertSame($ref['getSupportedFormats'], JimpImage::getSupportedFormats());
        self::assertSame($ref['meta'], $meta);
        self::assertSame($ref['resizedMeta'], $resized);
        self::assertSame($ref['croppedMeta'], $cropped);
        self::assertSame($ref['thumbMeta'], $thumb);
        self::assertSame($ref['rotatedMeta'], $rotated);
        self::assertSame($ref['flippedDims'], $flipped);
        self::assertSame($ref['floppedDims'], $flopped);
        self::assertSame($ref['jpegMeta'], $jpeg);
        self::assertSame($ref['tiffMeta'], $tiff);
        self::assertSame($ref['optMeta'], $opt);
        self::assertSame($ref['errs'], $errs);
    }

    public function test_image_sharp(): void
    {
        $ref = $this->reference('image-sharp');
        $png = base64_decode((string) $ref['pngB64'], true);
        self::assertIsString($png);

        $sharp = new SharpImage(['defaultJpegQuality' => 82, 'defaultWebpQuality' => 78]);
        $pick = static fn (array $m): array => [
            'width' => $m['width'],
            'height' => $m['height'],
            'format' => $m['format'],
            'hasAlpha' => $m['hasAlpha'],
        ];

        $meta = $sharp->getMetadata($png);
        $cover = $pick($sharp->getMetadata($sharp->resize($png, ['width' => 8, 'height' => 8, 'fit' => 'cover'])));
        $inside = $pick($sharp->getMetadata($sharp->resize($png, ['width' => 10, 'height' => 10, 'fit' => 'inside'])));
        $noEnlarge = $pick($sharp->getMetadata($sharp->resize($png, ['width' => 100, 'height' => 50, 'withoutEnlargement' => true])));
        $cropped = $pick($sharp->getMetadata($sharp->crop($png, ['left' => 2, 'top' => 2, 'width' => 6, 'height' => 4])));
        $thumb = $pick($sharp->getMetadata($sharp->thumbnail($png, 6)));
        $rotated = $pick($sharp->getMetadata($sharp->rotate($png, ['angle' => 90])));
        $flipped = $pick($sharp->getMetadata($sharp->flip($png)));
        $flopped = $pick($sharp->getMetadata($sharp->flop($png)));
        $webp = $pick($sharp->getMetadata($sharp->convert($png, 'webp', 75)));
        $jpeg = $pick($sharp->getMetadata($sharp->convert($png, 'jpeg', 80)));
        $tiff = $pick($sharp->getMetadata($sharp->convert($png, 'tiff')));
        $opt = $pick($sharp->getMetadata($sharp->optimize($png, ['format' => 'png'])));

        $limitErr = false;
        try {
            (new SharpImage(['limitInputPixels' => 50]))->resize($png, ['width' => 4, 'height' => 4]);
        } catch (RuntimeException) {
            $limitErr = true;
        }

        self::assertSame($ref['meta'], [
            'width' => $meta['width'],
            'height' => $meta['height'],
            'format' => $meta['format'],
            'hasAlpha' => $meta['hasAlpha'],
            'channels' => $meta['channels'],
        ]);
        self::assertSame($ref['cover'], $cover);
        self::assertSame($ref['inside'], $inside);
        self::assertSame($ref['noEnlarge'], $noEnlarge);
        self::assertSame($ref['cropped'], $cropped);
        self::assertSame($ref['thumb'], $thumb);
        self::assertSame($ref['rotated'], $rotated);
        self::assertSame($ref['flipped'], $flipped);
        self::assertSame($ref['flopped'], $flopped);
        self::assertSame($ref['webp'], $webp);
        self::assertSame($ref['jpeg'], $jpeg);
        self::assertSame($ref['tiff'], $tiff);
        self::assertSame($ref['opt'], $opt);
        self::assertSame($ref['limitErr'], $limitErr);
    }

    public function test_media_streaming_hls(): void
    {
        $ref = $this->reference('media-streaming-hls');

        $segments = [
            ['index' => 0, 'duration' => 6, 'uri' => '/s1/seg-000.ts'],
            ['index' => 1, 'duration' => 4.5, 'uri' => '/s1/seg-001.ts'],
        ];
        $mediaPlaylist = HlsStreaming::generateMediaPlaylist($segments, ['version' => 3, 'playlistType' => 'vod']);
        $masterPlaylist = HlsStreaming::generateMasterPlaylist([
            ['profile' => '720p', 'uri' => '/s1/720p/index.m3u8', 'width' => 1280, 'height' => 720, 'bitrate' => 2800000],
            ['profile' => '480p', 'uri' => '/s1/480p/index.m3u8', 'width' => 854, 'height' => 480, 'bitrate' => 1400000],
        ]);

        $dir = sys_get_temp_dir().'/hls-php-'.bin2hex(random_bytes(6));
        mkdir($dir.'/stream-1', 0755, true);
        try {
            file_put_contents($dir.'/stream-1/seg-000.ts', 'ts-packet-0');
            $hls = new HlsStreaming(['outputBasePath' => $dir, 'segmentDuration' => 6, 'hlsVersion' => 3]);
            $manifest = $hls->generateManifest($segments, ['segmentDuration' => 6]);
            $seg0 = $hls->getSegment('stream-1', 0);

            $errs = [];
            try {
                HlsStreaming::assertSafePathComponent('../etc', 'stream id');
            } catch (RuntimeException $e) {
                $errs['badComp'] = $e->getMessage();
            }
            try {
                HlsStreaming::assertSafePathComponent('..', 'profile name');
            } catch (RuntimeException $e) {
                $errs['dotDot'] = $e->getMessage();
            }
            try {
                HlsStreaming::assertSegmentIndex(-1);
            } catch (RuntimeException $e) {
                $errs['negIdx'] = $e->getMessage();
            }
            try {
                HlsStreaming::resolveWithinBase('/tmp/hls', '../escape');
            } catch (RuntimeException $e) {
                $errs['escape'] = $e->getMessage();
            }
            try {
                $hls->createStream('http://169.254.169.254/latest');
            } catch (RuntimeException $e) {
                $errs['ssrfUrl'] = $e->getMessage();
            }
            try {
                $hls->createStream('relative/video.mp4');
            } catch (RuntimeException $e) {
                $errs['relPath'] = $e->getMessage();
            }

            self::assertSame($ref['mediaPlaylist'], $mediaPlaylist);
            self::assertSame($ref['masterPlaylist'], $masterPlaylist);
            self::assertSame($ref['manifest'], $manifest);
            self::assertSame($ref['seg0'], $seg0);
            self::assertSame($ref['validComp'], HlsStreaming::assertSafePathComponent('stream_1-a.b', 'stream id'));
            self::assertSame($ref['validIdx'], HlsStreaming::assertSegmentIndex(0));
            self::assertSame($ref['resolvedWithin'], HlsStreaming::resolveWithinBase('/tmp/hls', 'stream-1', 'seg-000.ts'));
            self::assertSame($ref['errs'], $errs);
        } finally {
            @unlink($dir.'/stream-1/seg-000.ts');
            @rmdir($dir.'/stream-1');
            @rmdir($dir);
        }
    }

    public function test_pdf_pdfkit(): void
    {
        $ref = $this->reference('pdf-pdfkit');
        $pdf = new PdfKitProvider(['defaultFont' => 'Helvetica', 'defaultFontSize' => 12]);

        $p1 = $pdf->fromHTML('<h1>Invoice</h1><p>Hello <b>World</b> &amp; friends</p><ul><li>One</li><li>Two</li></ul>', ['format' => 'A4']);
        $p2 = $pdf->fromTemplate('<h2>Hi {{user.name}}</h2><p>Note: {{note}}</p>', [
            'user' => ['name' => 'Alice'],
            'note' => '<script>alert(1)</script>',
        ], ['format' => 'Letter', 'landscape' => true, 'margin' => ['top' => '1in', 'left' => '20mm']]);
        $merged = $pdf->merge([$p1, $p2]);
        $watermarked = $pdf->addWatermark($p1, 'CONFIDENTIAL', ['fontSize' => 36, 'rotation' => -45, 'opacity' => 0.2, 'color' => '#ff0000']);

        self::assertSame($ref['p1Pages'], $pdf->getPageCount($p1));
        self::assertSame($ref['p2Pages'], $pdf->getPageCount($p2));
        self::assertSame($ref['mergedPages'], $pdf->getPageCount($merged));
        self::assertSame($ref['wmPages'], $pdf->getPageCount($watermarked));
        self::assertSame($ref['p1MetaPageCount'], $pdf->getMetadata($p1)['pageCount']);
        self::assertSame($ref['p1StartsPdf'], substr($p1, 0, 5));
        self::assertSame($ref['mergedStartsPdf'], substr($merged, 0, 5));
        self::assertSame($ref['wmStartsPdf'], substr($watermarked, 0, 5));
    }

    public function test_pdf_puppeteer(): void
    {
        $ref = $this->reference('pdf-puppeteer');
        $samplePdf = base64_decode((string) $ref['samplePdfB64'], true);
        self::assertIsString($samplePdf);

        $calls = [];
        $provider = new PuppeteerPdf(['reuseBrowser' => false], static function (string $html, array $opts) use (&$calls, $samplePdf): string {
            $calls[] = ['kind' => 'setContent', 'html' => $html];
            unset($opts['timeout'], $opts['allowPrivateNetworks']);
            $calls[] = ['kind' => 'pdf', 'opts' => $opts];

            return $samplePdf;
        });

        $out1 = $provider->fromHTML('<p>Hello</p>', [
            'format' => 'Letter',
            'landscape' => true,
            'margin' => ['top' => '10mm', 'bottom' => '10mm'],
            'headerTemplate' => '<div>Header</div>',
            'printBackground' => true,
            'scale' => 0.9,
        ]);
        $out2 = $provider->fromTemplate('<p>{{user.name}}</p>', [
            'user' => ['name' => '<img src="http://169.254.169.254/">'],
        ]);
        $merged = $provider->merge([$out1, $out2]);
        $wm = $provider->addWatermark($out1, 'DRAFT');

        $dpiErr = '';
        try {
            $provider->toImages($out1, ['dpi' => 2000]);
        } catch (RangeException $e) {
            $dpiErr = $e->getMessage();
        }
        $qualityErr = '';
        try {
            $provider->toImages($out1, ['format' => 'jpeg', 'quality' => 120]);
        } catch (RangeException $e) {
            $qualityErr = $e->getMessage();
        }

        self::assertSame($ref['calls'], $calls);
        self::assertSame($ref['out1Pages'], $provider->getPageCount($out1));
        self::assertSame($ref['mergedPages'], $provider->getPageCount($merged));
        self::assertSame($ref['wmPages'], $provider->getPageCount($wm));
        self::assertSame($ref['metaPageCount'], $provider->getMetadata($merged)['pageCount']);
        self::assertSame($ref['dpiErr'], $dpiErr);
        self::assertSame($ref['qualityErr'], $qualityErr);
        self::assertFalse(PuppeteerPdf::isRequestAllowed('http://127.0.0.1/internal'));
        self::assertTrue(PuppeteerPdf::isRequestAllowed('data:image/png;base64,AA=='));
    }

    public function test_screenshots_puppeteer(): void
    {
        $ref = $this->reference('screenshots-puppeteer');
        $png = base64_decode((string) $ref['pngB64'], true);
        $jpeg = base64_decode((string) $ref['jpegB64'], true);
        self::assertIsString($png);
        self::assertIsString($jpeg);

        $shot = new PuppeteerScreenshots(['reuseBrowser' => false], static fn (): string => $png);

        $errs = [];
        $tryCap = static function (string $key, array $src, ?array $opts = null) use ($shot, &$errs): void {
            try {
                $shot->capture($src, $opts);
            } catch (RuntimeException $e) {
                $errs[$key] = $e->getMessage();
            }
        };
        $tryCap('neither', []);
        $tryCap('both', ['url' => 'https://example.com', 'html' => '<p>a</p>']);
        $tryCap('badScheme', ['url' => 'file:///etc/passwd']);
        $tryCap('emptyHtml', ['html' => '']);
        $tryCap('badWidth', ['html' => '<p>a</p>'], ['width' => 10]);
        $tryCap('badScale', ['html' => '<p>a</p>'], ['scale' => 5]);
        $tryCap('badFormat', ['html' => '<p>a</p>'], ['format' => 'gif']);
        $tryCap('badQuality', ['html' => '<p>a</p>'], ['quality' => 101]);
        $tryCap('badDelay', ['html' => '<p>a</p>'], ['delayMs' => 6000]);
        $tryCap('overBudget', ['html' => '<p>a</p>'], ['width' => 3840, 'height' => 2160, 'scale' => 3]);
        $tryCap('privateLoopback', ['url' => 'http://127.0.0.1:8080/secret']);
        $tryCap('privateMetadata', ['url' => 'http://169.254.169.254/latest/meta-data/']);

        $captured = $shot->capture(['html' => '<h1>Hello</h1>'], ['width' => 320, 'height' => 200, 'format' => 'png']);

        self::assertSame($ref['limits'], PuppeteerScreenshots::SCREENSHOT_LIMITS);
        self::assertSame($ref['pngDims'], PuppeteerScreenshots::imageDimensions($png));
        self::assertSame($ref['jpegDims'], PuppeteerScreenshots::imageDimensions($jpeg));
        self::assertSame($ref['invalidDims'], PuppeteerScreenshots::imageDimensions('not-an-image'));
        self::assertSame($ref['errs'], $errs);
        self::assertSame($ref['capturedDims'], PuppeteerScreenshots::imageDimensions($captured));
    }
}
