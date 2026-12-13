<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use RuntimeException;
use stdClass;
use Throwable;
use TypeError;

/**
 * Keyframe interpolation, canvas frame snapshots, Lottie 5.x serialization, render queue, and HTTP handlers.
 *
 * @phpstan-type Keyframe array{time:int|float,value:int|float|string,easing?:string}
 * @phpstan-type AnimationTransform array{x?:int|float,y?:int|float,rotation?:int|float,scaleX?:int|float,scaleY?:int|float,opacity?:int|float}
 * @phpstan-type AnimationLayer array{
 *   id:string,
 *   kind:string,
 *   shape:array<string,mixed>,
 *   tracks?:array<string,list<Keyframe>>,
 *   transform?:AnimationTransform,
 *   children?:list<array<string,mixed>>
 * }
 * @phpstan-type AnimationDocument array{
 *   width:int|float,
 *   height:int|float,
 *   fps?:int|float,
 *   duration:int|float,
 *   background?:string,
 *   layers:list<AnimationLayer>
 * }
 * @phpstan-type RenderAnimationOptions array{
 *   format?:string,
 *   resolution?:array{width:int|float,height:int|float},
 *   fps?:int|float,
 *   jobId?:string
 * }
 * @phpstan-type RendererConfig array{
 *   canvas?:array{renderFrame:callable(array<string,mixed>,array{format:string,width:int|float,height:int|float,dpi?:int|float}):array{buffer:string}},
 *   ffmpeg?:array{
 *     encodeMp4:callable(list<string>,array{fps:int|float,width:int|float,height:int|float}):string,
 *     encodeGif:callable(list<string>,array{fps:int|float,width:int|float,height:int|float}):string
 *   },
 *   concurrency?:int,
 *   defer?:bool
 * }
 */
final class AnimationRenderer
{
    private const string LOTTIE_VERSION = '5.7.6';

    private const int DEFAULT_FPS = 30;

    private static ?self $defaultRenderer = null;

    private static int $counter = 0;

    private readonly RenderQueue $queue;

    /** @param RendererConfig $config */
    public function __construct(array $config = [])
    {
        $this->queue = new RenderQueue([
            'concurrency' => $config['concurrency'] ?? 1,
            'defer' => $config['defer'] ?? false,
            'runner' => self::makeStandardRunner([
                'canvas' => $config['canvas'] ?? null,
                'ffmpeg' => $config['ffmpeg'] ?? null,
                'toLottie' => self::toLottie(...),
                'snapshotAtTime' => self::snapshotAtTime(...),
            ]),
        ]);
    }

    /** @param RendererConfig $config */
    public static function createAnimationRenderer(array $config = []): self
    {
        return new self($config);
    }

    /** @param RendererConfig $config */
    public static function configureAnimationRenderer(array $config = []): self
    {
        self::$defaultRenderer = new self($config);

        return self::$defaultRenderer;
    }

    public function getQueue(): RenderQueue
    {
        return $this->queue;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  RenderAnimationOptions  $options
     * @return array{id:string,status:string,format:string,totalFrames:int,framesRendered:int,result?:array{buffer:string,contentType:string,extension:string,frameCount:int},error?:string}
     */
    public function submitAnimation(array $doc, array $options = []): array
    {
        $resolved = self::resolveOptions($doc, $options);
        $id = $options['jobId'] ?? self::generateJobId();

        return $this->queue->submit($doc, $resolved, $id);
    }

    /** @return array{id:string,status:string,format:string,totalFrames:int,framesRendered:int,contentType?:string,extension?:string,error?:string}|null */
    public function status(string $jobId): ?array
    {
        return $this->queue->snapshot($jobId);
    }

    public function cancel(string $jobId): bool
    {
        return $this->queue->cancel($jobId);
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  RenderAnimationOptions  $options
     * @return array{id:string,status:string,format:string,totalFrames:int,framesRendered:int,result?:array{buffer:string,contentType:string,extension:string,frameCount:int},error?:string}
     */
    public static function renderAnimation(array $doc, array $options = []): array
    {
        return self::getDefaultRenderer()->submitAnimation($doc, $options);
    }

    /** @return array{id:string,status:string,format:string,totalFrames:int,framesRendered:int,contentType?:string,extension?:string,error?:string}|null */
    public static function getRenderStatus(string $jobId): ?array
    {
        return self::getDefaultRenderer()->status($jobId);
    }

    public static function cancelRender(string $jobId): bool
    {
        return self::getDefaultRenderer()->cancel($jobId);
    }

    public static function applyEasing(float $u, ?string $easing = null): float
    {
        if ($u <= 0.0) {
            return 0.0;
        }
        if ($u >= 1.0) {
            return 1.0;
        }

        return match ($easing) {
            null, 'linear' => $u,
            'step' => 0.0,
            'ease-in' => $u * $u,
            'ease-out' => 1.0 - (1.0 - $u) * (1.0 - $u),
            'ease-in-out' => $u < 0.5 ? 2.0 * $u * $u : 1.0 - ((-2.0 * $u + 2.0) ** 2) / 2.0,
            default => throw new RuntimeException("Unknown easing: {$easing}"),
        };
    }

    public static function lerp(float $a, float $b, float $u): float
    {
        return $a + ($b - $a) * $u;
    }

    public static function lerpColor(string $a, string $b, float $u): string
    {
        $ca = self::parseHex($a);
        $cb = self::parseHex($b);
        if ($ca === null || $cb === null) {
            return $u < 0.5 ? $a : $b;
        }
        $r = (int) floor(self::lerp((float) $ca['r'], (float) $cb['r'], $u) + 0.5);
        $g = (int) floor(self::lerp((float) $ca['g'], (float) $cb['g'], $u) + 0.5);
        $bl = (int) floor(self::lerp((float) $ca['b'], (float) $cb['b'], $u) + 0.5);
        $aa = (int) floor(self::lerp((float) $ca['a'], (float) $cb['a'], $u) + 0.5);
        if ($ca['hasAlpha'] || $cb['hasAlpha']) {
            return '#'.self::hexByte($r).self::hexByte($g).self::hexByte($bl).self::hexByte($aa);
        }

        return '#'.self::hexByte($r).self::hexByte($g).self::hexByte($bl);
    }

    /** @param list<Keyframe> $track */
    public static function valueAtTime(array $track, float $t): int|float|string|null
    {
        $cnt = count($track);
        if ($cnt === 0) {
            return null;
        }
        if ($cnt === 1 || $t <= (float) $track[0]['time']) {
            return $track[0]['value'];
        }
        $last = $track[$cnt - 1];
        if ($t >= (float) $last['time']) {
            return $last['value'];
        }
        for ($i = 0; $i < $cnt - 1; $i++) {
            $a = $track[$i];
            $b = $track[$i + 1];
            if ($t >= (float) $a['time'] && $t <= (float) $b['time']) {
                $span = (float) $b['time'] - (float) $a['time'];
                $u = $span <= 0.0 ? 1.0 : self::applyEasing(($t - (float) $a['time']) / $span, $a['easing'] ?? null);
                if ((is_int($a['value']) || is_float($a['value'])) && (is_int($b['value']) || is_float($b['value']))) {
                    return self::lerp((float) $a['value'], (float) $b['value'], $u);
                }
                if (is_string($a['value']) && is_string($b['value'])) {
                    return self::lerpColor($a['value'], $b['value'], $u);
                }

                return $u < 1.0 ? $a['value'] : $b['value'];
            }
        }

        return $last['value'];
    }

    /**
     * @param  array<string,mixed>  $doc
     * @return array{width:int|float,height:int|float,background?:string,layers:list<array<string,mixed>>}
     */
    public static function snapshotAtTime(array $doc, float $t): array
    {
        $layers = [];
        $rawLayers = is_array($doc['layers'] ?? null) ? $doc['layers'] : [];
        foreach ($rawLayers as $layer) {
            if (is_array($layer)) {
                $layers[] = self::snapshotLayer($layer, $t);
            }
        }
        $out = [
            'width' => is_int($doc['width']) || is_float($doc['width']) ? $doc['width'] : 0,
            'height' => is_int($doc['height']) || is_float($doc['height']) ? $doc['height'] : 0,
            'layers' => $layers,
        ];
        if (isset($doc['background']) && is_string($doc['background']) && $doc['background'] !== '') {
            $out['background'] = $doc['background'];
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  array{fps:int|float,width:int|float,height:int|float}  $options
     * @return array<string,mixed>
     */
    public static function toLottie(array $doc, array $options): array
    {
        $duration = is_int($doc['duration']) || is_float($doc['duration']) ? (float) $doc['duration'] : 0.0;
        $fps = (float) $options['fps'];
        $totalFrames = max(1, (int) floor($duration * $fps));
        $layers = [];
        $rawLayers = is_array($doc['layers'] ?? null) ? $doc['layers'] : [];
        foreach (array_values($rawLayers) as $index => $layer) {
            if (is_array($layer)) {
                $layers[] = self::toLottieLayer($layer, $index, $totalFrames, $fps);
            }
        }

        return [
            'v' => self::LOTTIE_VERSION,
            'fr' => $options['fps'],
            'ip' => 0,
            'op' => $totalFrames,
            'w' => $options['width'],
            'h' => $options['height'],
            'nm' => 'molecule-animation',
            'ddd' => 0,
            'assets' => [],
            'layers' => $layers,
        ];
    }

    /**
     * @param  array{
     *   canvas?:array{renderFrame:callable(array<string,mixed>,array{format:string,width:int|float,height:int|float,dpi?:int|float}):array{buffer:string}}|null,
     *   ffmpeg?:array{
     *     encodeMp4:callable(list<string>,array{fps:int|float,width:int|float,height:int|float}):string,
     *     encodeGif:callable(list<string>,array{fps:int|float,width:int|float,height:int|float}):string
     *   }|null,
     *   toLottie:callable(array<string,mixed>,array{fps:int|float,width:int|float,height:int|float}):mixed,
     *   snapshotAtTime:callable(array<string,mixed>,float):array<string,mixed>
     * }  $adapters
     * @return Closure(array<string,mixed>,array{format:string,width:int|float,height:int|float,fps:int|float,totalFrames:int,resolution?:array{width:int|float,height:int|float},jobId?:string},stdClass,callable(int):void):array{buffer:string,contentType:string,extension:string,frameCount:int}
     */
    public static function makeStandardRunner(array $adapters): Closure
    {
        return static function (array $doc, array $options, stdClass $signal, callable $onProgress) use ($adapters): array {
            if ($options['format'] === 'lottie') {
                $json = ($adapters['toLottie'])($doc, [
                    'fps' => $options['fps'],
                    'width' => $options['width'],
                    'height' => $options['height'],
                ]);
                $buffer = json_encode($json, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
                $onProgress($options['totalFrames']);

                return [
                    'buffer' => $buffer,
                    'contentType' => 'application/json',
                    'extension' => 'json',
                    'frameCount' => $options['totalFrames'],
                ];
            }

            $canvas = $adapters['canvas'] ?? null;
            $ffmpeg = $adapters['ffmpeg'] ?? null;
            if ($canvas === null) {
                throw new RuntimeException('Canvas adapter required for mp4/gif formats');
            }
            if ($ffmpeg === null) {
                throw new RuntimeException('Ffmpeg adapter required for mp4/gif formats');
            }

            $frames = [];
            for ($i = 0; $i < $options['totalFrames']; $i++) {
                if (! empty($signal->aborted)) {
                    throw new RuntimeException('cancelled');
                }
                $t = $i / (float) $options['fps'];
                $snapshot = ($adapters['snapshotAtTime'])($doc, $t);
                $res = ($canvas['renderFrame'])($snapshot, [
                    'format' => 'png',
                    'width' => $options['width'],
                    'height' => $options['height'],
                ]);
                $frames[] = $res['buffer'];
                $onProgress($i + 1);
            }

            if (! empty($signal->aborted)) {
                throw new RuntimeException('cancelled');
            }

            $encodeOpts = ['fps' => $options['fps'], 'width' => $options['width'], 'height' => $options['height']];
            $encoded = $options['format'] === 'mp4'
                ? ($ffmpeg['encodeMp4'])($frames, $encodeOpts)
                : ($ffmpeg['encodeGif'])($frames, $encodeOpts);

            return [
                'buffer' => $encoded,
                'contentType' => $options['format'] === 'mp4' ? 'video/mp4' : 'image/gif',
                'extension' => $options['format'],
                'frameCount' => $options['totalFrames'],
            ];
        };
    }

    /**
     * @param  array{validate?:callable(array<string,mixed>,RenderAnimationOptions):void}  $handlerOptions
     * @return Closure(array<string,mixed>,array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void}):void
     */
    public static function createAnimationRenderHandler(array $handlerOptions = []): Closure
    {
        $validate = $handlerOptions['validate'] ?? null;

        return static function (array $req, array $res) use ($validate): void {
            $parsed = self::parseRequestBody($req['body'] ?? null);
            if (isset($parsed['error'])) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $parsed['error']]);

                return;
            }
            $doc = $parsed['doc'];
            $options = $parsed['options'];
            if ($validate !== null) {
                try {
                    $validate($doc, $options);
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);

                    return;
                }
            }

            try {
                $job = self::renderAnimation($doc, $options);
            } catch (Throwable $err) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $err->getMessage()]);

                return;
            }

            $res['setStatus'](202);
            $res['sendJson']([
                'id' => $job['id'],
                'status' => $job['status'],
                'format' => $job['format'],
                'totalFrames' => $job['totalFrames'],
            ]);
        };
    }

    /**
     * @return Closure(array<string,mixed>,array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void}):void
     */
    public static function createAnimationStatusHandler(): Closure
    {
        return static function (array $req, array $res): void {
            $id = is_array($req['params'] ?? null) && is_string($req['params']['id'] ?? null) ? $req['params']['id'] : '';
            if ($id === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing job id']);

                return;
            }
            $snapshot = self::getRenderStatus($id);
            if ($snapshot === null) {
                $res['setStatus'](404);
                $res['sendJson'](['error' => 'Job not found']);

                return;
            }
            $res['setStatus'](200);
            $download = is_array($req['query'] ?? null) && ($req['query']['download'] ?? null) === '1';
            $result = $download ? self::getDefaultRenderer()->getQueue()->result($id) : null;
            if ($result !== null) {
                $name = preg_match('/^[a-zA-Z0-9_.-]+$/', $id) === 1 ? $id : 'animation';
                $res['setHeader']('Content-Type', $result['contentType']);
                $res['setHeader']('Content-Length', (string) strlen($result['buffer']));
                $res['setHeader']('Content-Disposition', "attachment; filename=\"{$name}.{$result['extension']}\"");
                $res['sendBuffer']($result['buffer']);

                return;
            }
            $res['sendJson']($snapshot);
        };
    }

    /**
     * @return Closure(array<string,mixed>,array{setHeader:callable(string,string):void,setStatus:callable(int):void,sendBuffer:callable(string):void,sendJson:callable(mixed):void}):void
     */
    public static function createAnimationCancelHandler(): Closure
    {
        return static function (array $req, array $res): void {
            $id = is_array($req['params'] ?? null) && is_string($req['params']['id'] ?? null) ? $req['params']['id'] : '';
            if ($id === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing job id']);

                return;
            }
            $snapshot = self::getRenderStatus($id);
            if ($snapshot === null) {
                $res['setStatus'](404);
                $res['sendJson'](['error' => 'Job not found']);

                return;
            }
            $cancelled = self::cancelRender($id);
            if (! $cancelled) {
                $res['setStatus'](409);
                $res['sendJson'](['error' => 'Job already finished']);

                return;
            }
            $res['setStatus'](200);
            $res['sendJson'](['id' => $id, 'status' => 'cancelled']);
        };
    }

    private static function getDefaultRenderer(): self
    {
        return self::$defaultRenderer ?? self::configureAnimationRenderer();
    }

    private static function generateJobId(): string
    {
        self::$counter = (self::$counter + 1) % 1_000_000;

        return 'anim-'.((int) floor(microtime(true) * 1000)).'-'.self::$counter;
    }

    /**
     * @param  array<string,mixed>  $doc
     * @param  RenderAnimationOptions  $options
     * @return array{format:string,width:int|float,height:int|float,fps:int|float,totalFrames:int,resolution?:array{width:int|float,height:int|float},jobId?:string}
     */
    private static function resolveOptions(array $doc, array $options): array
    {
        if (
            ! (is_int($doc['width'] ?? null) || is_float($doc['width'] ?? null))
            || ! (is_int($doc['height'] ?? null) || is_float($doc['height'] ?? null))
        ) {
            throw new TypeError('renderAnimation: doc.width and doc.height must be numbers');
        }
        $duration = $doc['duration'] ?? null;
        if (! (is_int($duration) || is_float($duration)) || $duration <= 0) {
            throw new TypeError('renderAnimation: doc.duration must be a positive number');
        }
        $format = $options['format'] ?? 'lottie';
        $fps = $options['fps'] ?? (is_int($doc['fps'] ?? null) || is_float($doc['fps'] ?? null) ? $doc['fps'] : self::DEFAULT_FPS);
        if ($fps <= 0) {
            throw new TypeError('renderAnimation: fps must be > 0');
        }
        $width = $options['resolution']['width'] ?? $doc['width'];
        $height = $options['resolution']['height'] ?? $doc['height'];
        foreach ([$fps, $width, $height, $duration] as $n) {
            if (! is_finite((float) $n) || $n <= 0) {
                throw new TypeError('Animation duration, dimensions and fps must be positive finite numbers');
            }
        }
        if ($format !== 'lottie' && $format !== 'mp4' && $format !== 'gif') {
            throw new TypeError('Animation format must be lottie, mp4 or gif');
        }
        $totalFrames = max(1, (int) floor((float) $duration * (float) $fps));
        if ($format !== 'lottie') {
            $wInt = floor((float) $width) === (float) $width;
            $hInt = floor((float) $height) === (float) $height;
            if (! $wInt || ! $hInt || $totalFrames > 10_000) {
                throw new TypeError('Raster animation requires integral dimensions and at most 10,000 frames');
            }
        }

        $resolved = [
            'format' => $format,
            'fps' => $fps,
            'width' => $width,
            'height' => $height,
            'totalFrames' => $totalFrames,
        ];
        if (isset($options['resolution'])) {
            $resolved['resolution'] = $options['resolution'];
        }
        if (isset($options['jobId'])) {
            $resolved['jobId'] = $options['jobId'];
        }

        return $resolved;
    }

    /**
     * @param  array<string,mixed>  $layer
     * @return array<string,mixed>
     */
    private static function snapshotLayer(array $layer, float $t): array
    {
        $shape = is_array($layer['shape'] ?? null) ? $layer['shape'] : [];
        $out = $shape;
        $out['kind'] = $layer['kind'] ?? 'rect';

        if (is_array($layer['transform'] ?? null)) {
            $tr = $layer['transform'];
            foreach (['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity'] as $k) {
                if (array_key_exists($k, $tr) && $tr[$k] !== null) {
                    $out[$k] = $tr[$k];
                }
            }
        }

        if (is_array($layer['tracks'] ?? null)) {
            foreach ($layer['tracks'] as $key => $track) {
                if (! is_string($key) || ! is_array($track) || $track === []) {
                    continue;
                }
                /** @var list<Keyframe> $track */
                $v = self::valueAtTime($track, $t);
                if ($v === null) {
                    continue;
                }
                if (str_starts_with($key, 'transform.')) {
                    $out[substr($key, 10)] = $v;
                } else {
                    $out[$key] = $v;
                }
            }
        }

        if (($layer['kind'] ?? null) === 'group' && is_array($layer['children'] ?? null)) {
            $children = [];
            foreach ($layer['children'] as $child) {
                if (is_array($child)) {
                    $children[] = self::snapshotLayer($child, $t);
                }
            }
            $out['children'] = $children;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $layer
     * @return array<string,mixed>
     */
    private static function toLottieLayer(array $layer, int $index, int $totalFrames, float $fps): array
    {
        $id = is_string($layer['id'] ?? null) ? $layer['id'] : '';
        $kind = is_string($layer['kind'] ?? null) ? $layer['kind'] : 'rect';
        $shape = is_array($layer['shape'] ?? null) ? $layer['shape'] : [];

        return [
            'nm' => $id,
            'ty' => 4,
            'ind' => $index,
            'sr' => 1,
            'ip' => 0,
            'op' => $totalFrames,
            'st' => 0,
            'bm' => 0,
            'ks' => self::toLottieTransform($layer, $fps),
            'shapes' => [[
                'ty' => self::shapeType($kind),
                'nm' => "{$id}-shape",
                'kind' => $kind,
                'payload' => $shape,
            ]],
        ];
    }

    /**
     * @param  array<string,mixed>  $layer
     * @return array<string,mixed>
     */
    private static function toLottieTransform(array $layer, float $fps): array
    {
        $tracks = is_array($layer['tracks'] ?? null) ? $layer['tracks'] : [];
        $t = is_array($layer['transform'] ?? null) ? $layer['transform'] : [];
        $tx = is_int($t['x'] ?? null) || is_float($t['x'] ?? null) ? $t['x'] : 0;
        $ty = is_int($t['y'] ?? null) || is_float($t['y'] ?? null) ? $t['y'] : 0;
        $tScaleX = is_int($t['scaleX'] ?? null) || is_float($t['scaleX'] ?? null) ? $t['scaleX'] : 1;
        $tRot = is_int($t['rotation'] ?? null) || is_float($t['rotation'] ?? null) ? $t['rotation'] : 0;
        $tOpacity = is_int($t['opacity'] ?? null) || is_float($t['opacity'] ?? null) ? $t['opacity'] : 1;

        /** @var list<Keyframe>|null $xTrack */
        $xTrack = is_array($tracks['transform.x'] ?? null) ? $tracks['transform.x'] : null;
        /** @var list<Keyframe>|null $yTrack */
        $yTrack = is_array($tracks['transform.y'] ?? null) ? $tracks['transform.y'] : null;

        if ($xTrack !== null || $yTrack !== null) {
            $times = self::mergeKeyframeTimes($xTrack, $yTrack);
            $keyframes = [];
            foreach ($times as $i => $time) {
                $xVal = $xTrack !== null && $xTrack !== []
                    ? (self::toNumber($xTrack[min($i, count($xTrack) - 1)]['value'] ?? null) ?? $tx)
                    : $tx;
                $yVal = $yTrack !== null && $yTrack !== []
                    ? (self::toNumber($yTrack[min($i, count($yTrack) - 1)]['value'] ?? null) ?? $ty)
                    : $ty;
                $easing = ($xTrack[$i]['easing'] ?? null) ?? ($yTrack[$i]['easing'] ?? null);
                $keyframes[] = array_merge([
                    't' => (int) floor($time * $fps + 0.5),
                    's' => [$xVal, $yVal, 0],
                ], self::easingToLottie($easing));
            }
            $position = ['a' => 1, 'k' => $keyframes];
        } else {
            $position = ['a' => 0, 'k' => [$tx, $ty, 0]];
        }

        /** @var list<Keyframe>|null $scaleTrack */
        $scaleTrack = is_array($tracks['transform.scaleX'] ?? null) ? $tracks['transform.scaleX'] : null;
        /** @var list<Keyframe>|null $rotTrack */
        $rotTrack = is_array($tracks['transform.rotation'] ?? null) ? $tracks['transform.rotation'] : null;
        /** @var list<Keyframe>|null $opTrack */
        $opTrack = is_array($tracks['transform.opacity'] ?? null) ? $tracks['transform.opacity'] : null;

        return [
            'a' => ['a' => 0, 'k' => [0, 0, 0]],
            'p' => $position,
            's' => self::scalarTrack($scaleTrack, $tScaleX * 100, $fps, true),
            'r' => self::scalarTrack($rotTrack, $tRot, $fps, false),
            'o' => self::scalarTrack($opTrack, $tOpacity * 100, $fps, true),
        ];
    }

    /**
     * @param  list<Keyframe>|null  $track
     * @return array<string,mixed>
     */
    private static function scalarTrack(?array $track, int|float $staticValue, float $fps, bool $scale100): array
    {
        if ($track === null || $track === []) {
            return ['a' => 0, 'k' => $staticValue];
        }
        if (count($track) === 1) {
            $v = self::toNumber($track[0]['value']) ?? $staticValue;

            return ['a' => 0, 'k' => $scale100 ? $v * 100 : $v];
        }
        $keyframes = [];
        foreach ($track as $kf) {
            $v = self::toNumber($kf['value']) ?? 0;
            $keyframes[] = array_merge([
                't' => (int) floor((float) $kf['time'] * $fps + 0.5),
                's' => [$scale100 ? $v * 100 : $v],
            ], self::easingToLottie($kf['easing'] ?? null));
        }

        return ['a' => 1, 'k' => $keyframes];
    }

    /** @return array<string,mixed> */
    private static function easingToLottie(?string $easing): array
    {
        return match ($easing) {
            null, 'linear' => ['i' => ['x' => [1], 'y' => [1]], 'o' => ['x' => [0], 'y' => [0]]],
            'step' => ['h' => 1],
            'ease-in' => ['i' => ['x' => [1], 'y' => [1]], 'o' => ['x' => [0.42], 'y' => [0]]],
            'ease-out' => ['i' => ['x' => [0.58], 'y' => [1]], 'o' => ['x' => [0], 'y' => [0]]],
            'ease-in-out' => ['i' => ['x' => [0.58], 'y' => [1]], 'o' => ['x' => [0.42], 'y' => [0]]],
            default => throw new RuntimeException("Unknown easing: {$easing}"),
        };
    }

    private static function shapeType(string $kind): string
    {
        return match ($kind) {
            'rect' => 'rc',
            'ellipse' => 'el',
            'line', 'path' => 'sh',
            'text' => 'tx',
            'image' => 'im',
            'group' => 'gr',
            default => throw new RuntimeException("Unknown shape kind: {$kind}"),
        };
    }

    private static function toNumber(mixed $v): int|float|null
    {
        return is_int($v) || is_float($v) ? $v : null;
    }

    /**
     * @param  list<Keyframe>|null  $a
     * @param  list<Keyframe>|null  $b
     * @return list<float>
     */
    private static function mergeKeyframeTimes(?array $a, ?array $b): array
    {
        $set = [];
        foreach ($a ?? [] as $kf) {
            $t = (float) $kf['time'];
            $set[(string) $t] = $t;
        }
        foreach ($b ?? [] as $kf) {
            $t = (float) $kf['time'];
            $set[(string) $t] = $t;
        }
        $times = array_values($set);
        sort($times);

        return $times;
    }

    /** @return array{r:int,g:int,b:int,a:int,hasAlpha:bool}|null */
    private static function parseHex(string $s): ?array
    {
        if (! str_starts_with($s, '#')) {
            return null;
        }
        $body = substr($s, 1);
        $len = strlen($body);
        if ($len === 3 && ctype_xdigit($body)) {
            return [
                'r' => (int) hexdec($body[0].$body[0]),
                'g' => (int) hexdec($body[1].$body[1]),
                'b' => (int) hexdec($body[2].$body[2]),
                'a' => 255,
                'hasAlpha' => false,
            ];
        }
        if ($len === 6 && ctype_xdigit($body)) {
            return [
                'r' => (int) hexdec(substr($body, 0, 2)),
                'g' => (int) hexdec(substr($body, 2, 2)),
                'b' => (int) hexdec(substr($body, 4, 2)),
                'a' => 255,
                'hasAlpha' => false,
            ];
        }
        if ($len === 8 && ctype_xdigit($body)) {
            return [
                'r' => (int) hexdec(substr($body, 0, 2)),
                'g' => (int) hexdec(substr($body, 2, 2)),
                'b' => (int) hexdec(substr($body, 4, 2)),
                'a' => (int) hexdec(substr($body, 6, 2)),
                'hasAlpha' => true,
            ];
        }

        return null;
    }

    private static function hexByte(int $n): string
    {
        return str_pad(dechex(max(0, min(255, $n))), 2, '0', STR_PAD_LEFT);
    }

    /** @return array{error:string}|array{doc:array<string,mixed>,options:RenderAnimationOptions} */
    private static function parseRequestBody(mixed $body): array
    {
        if (! self::isRecord($body)) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $docRaw = $body['doc'] ?? $body['document'] ?? null;
        if (! self::isRecord($docRaw)) {
            return ['error' => 'Request body must contain `doc` (the animation document)'];
        }
        if (! isset($docRaw['layers']) || ! is_array($docRaw['layers']) || ! array_is_list($docRaw['layers'])) {
            return ['error' => 'doc.layers must be an array'];
        }
        if (
            ! (is_int($docRaw['width'] ?? null) || is_float($docRaw['width'] ?? null))
            || ! (is_int($docRaw['height'] ?? null) || is_float($docRaw['height'] ?? null))
        ) {
            return ['error' => 'doc.width and doc.height must be numbers'];
        }
        $duration = $docRaw['duration'] ?? null;
        if (! (is_int($duration) || is_float($duration)) || $duration <= 0) {
            return ['error' => 'doc.duration must be a positive number'];
        }
        $optionsRaw = self::isRecord($body['options'] ?? null) ? $body['options'] : [];
        $format = $optionsRaw['format'] ?? null;
        if ($format !== null && $format !== 'lottie' && $format !== 'mp4' && $format !== 'gif') {
            return ['error' => 'options.format must be one of: lottie, mp4, gif'];
        }
        $width = $docRaw['width'];
        $height = $docRaw['height'];
        $fps = $docRaw['fps'] ?? null;
        $background = $docRaw['background'] ?? null;
        if (
            ! is_finite((float) $width)
            || ! is_finite((float) $height)
            || ! is_finite((float) $duration)
            || ($fps !== null && ! self::isFinite($fps))
            || ($background !== null && ! is_string($background))
        ) {
            return ['error' => 'doc has invalid dimensions, duration, fps or background'];
        }
        foreach ($docRaw['layers'] as $layer) {
            if (! self::isAnimationLayer($layer, 0)) {
                return ['error' => 'doc.layers contains a malformed animation layer'];
            }
        }
        $resolution = $optionsRaw['resolution'] ?? null;
        $outputFps = $optionsRaw['fps'] ?? null;
        $jobId = $optionsRaw['jobId'] ?? null;
        if (
            ($outputFps !== null && ! self::isFinite($outputFps))
            || ($jobId !== null && ! is_string($jobId))
            || ($resolution !== null && (! self::isRecord($resolution) || ! self::isFinite($resolution['width'] ?? null) || ! self::isFinite($resolution['height'] ?? null)))
        ) {
            return ['error' => 'options has an invalid resolution, fps or jobId'];
        }

        /** @var RenderAnimationOptions $options */
        $options = [];
        if (is_string($format)) {
            $options['format'] = $format;
        }
        if (is_array($resolution)) {
            /** @var array{width:int|float,height:int|float} $resolution */
            $options['resolution'] = $resolution;
        }
        if (is_int($outputFps) || is_float($outputFps)) {
            $options['fps'] = $outputFps;
        }
        if (is_string($jobId)) {
            $options['jobId'] = $jobId;
        }

        return ['doc' => $docRaw, 'options' => $options];
    }

    /** @phpstan-assert-if-true array<string,mixed> $value */
    private static function isRecord(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    /** @phpstan-assert-if-true int|float $value */
    private static function isFinite(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite((float) $value);
    }

    private static function isAnimationLayer(mixed $value, int $depth): bool
    {
        if (
            $depth >= 64
            || ! self::isRecord($value)
            || ! is_string($value['id'] ?? null)
            || ! self::isRecord($value['shape'] ?? null)
        ) {
            return false;
        }
        if (! in_array($value['kind'] ?? null, ['rect', 'ellipse', 'line', 'path', 'text', 'image', 'group'], true)) {
            return false;
        }
        if (array_key_exists('children', $value) && $value['children'] !== null) {
            if (! is_array($value['children']) || ! array_is_list($value['children'])) {
                return false;
            }
            foreach ($value['children'] as $child) {
                if (! self::isAnimationLayer($child, $depth + 1)) {
                    return false;
                }
            }
        }
        if (array_key_exists('transform', $value) && $value['transform'] !== null) {
            if (! self::isRecord($value['transform'])) {
                return false;
            }
            foreach (['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity'] as $k) {
                if (array_key_exists($k, $value['transform']) && $value['transform'][$k] !== null && ! self::isFinite($value['transform'][$k])) {
                    return false;
                }
            }
        }
        if (array_key_exists('tracks', $value) && $value['tracks'] !== null) {
            if (! self::isRecord($value['tracks'])) {
                return false;
            }
            foreach ($value['tracks'] as $track) {
                if (! is_array($track) || ! array_is_list($track)) {
                    return false;
                }
                foreach ($track as $frame) {
                    if (
                        ! self::isRecord($frame)
                        || ! self::isFinite($frame['time'] ?? null)
                        || (! self::isFinite($frame['value'] ?? null) && ! is_string($frame['value'] ?? null))
                        || ! in_array($frame['easing'] ?? null, [null, 'linear', 'step', 'ease-in', 'ease-out', 'ease-in-out'], true)
                    ) {
                        return false;
                    }
                }
            }
        }

        return true;
    }
}
