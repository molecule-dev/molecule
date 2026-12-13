<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Queue;
use RuntimeException;
use Throwable;
use TypeError;

/**
 * Queue-driven timeline video renderer (MP4/WebM), safe allow-listed ffmpeg argv builder, job store, worker, and HTTP handlers.
 */
final class VideoRender
{
    private const string DEFAULT_QUEUE_NAME = 'video-render';

    private const string DEFAULT_FORMAT = 'mp4';

    private const string LOCAL_PROTOCOLS = 'file';

    private const string REMOTE_PROTOCOLS = 'file,http,https,tcp,tls,crypto';

    /** @var list<string> */
    private const array ALLOWED_FORMATS = ['mp4', 'webm'];

    /** @var list<string> */
    private const array ALLOWED_CODECS = ['libx264', 'libx265', 'libvpx', 'libvpx-vp9', 'libaom-av1'];

    /** @var array<string,string> */
    private const array CODEC_DEFAULTS = [
        'mp4' => 'libx264',
        'webm' => 'libvpx-vp9',
    ];

    private static ?string $configuredBinaryPath = null;

    /** @var (callable(list<string>):array{exitCode?:int|null,stderr?:string|null,error?:string|null})|null */
    private static $activeRunner = null;

    private static ?VideoJobStore $activeStore = null;

    /** @var array<string,bool> */
    private static array $runningJobs = [];

    public function __construct(private readonly ?Bonds $bonds = null) {}

    public static function hasTraversalSegment(string $value): bool
    {
        $segments = preg_split('/[\\\\\/]/', $value);
        if ($segments === false) {
            return false;
        }

        return in_array('..', $segments, true);
    }

    public static function resolveMediaSource(mixed $source, string $mediaRoot, string $label): string
    {
        if (! is_string($source) || $source === '') {
            throw new TypeError("{$label} must be a non-empty string");
        }
        if (preg_match('/^[A-Za-z][A-Za-z0-9+.-]*:/', $source) === 1) {
            throw new TypeError("{$label} must be a path inside the media root, not a URL");
        }
        if (self::hasTraversalSegment($source)) {
            throw new TypeError("{$label} must not contain '..' segments");
        }

        $root = self::normalizeAbsolutePath($mediaRoot);
        $resolved = str_starts_with($source, '/')
            ? self::normalizeAbsolutePath($source)
            : self::normalizeAbsolutePath($root.'/'.$source);
        if (! self::isStrictlyInside($root, $resolved)) {
            throw new TypeError("{$label} must resolve to a file inside the media root");
        }

        $realRoot = realpath($root);
        $realTarget = realpath($resolved);
        if ($realRoot === false || $realTarget === false) {
            throw new TypeError("{$label} must be an existing file inside the media root");
        }
        if (! self::isStrictlyInside($realRoot, $realTarget)) {
            throw new TypeError("{$label} must resolve to a file inside the media root");
        }

        return $realTarget;
    }

    public static function createOutputPath(string $outputDir, string $extension): string
    {
        return rtrim(self::normalizeAbsolutePath($outputDir), '/').'/'.self::uuidV4().'.'.$extension;
    }

    public static function assertSafePath(mixed $value, string $label): string
    {
        if (! is_string($value)) {
            throw new TypeError("{$label} must be a string");
        }
        $len = strlen($value);
        if ($len === 0 || $len > 2048) {
            throw new TypeError("{$label} length out of range");
        }
        if (str_starts_with($value, '-')) {
            throw new TypeError("{$label} must not start with '-' (would be parsed as ffmpeg option)");
        }
        if (preg_match('/^[A-Za-z0-9_.\/:\-+@%]+$/', $value) !== 1) {
            throw new TypeError("{$label} contains characters outside the safe set [A-Za-z0-9_./:\\-+@%]");
        }
        if (in_array('..', explode('/', $value), true)) {
            throw new TypeError("{$label} must not contain '..' path segments");
        }

        return $value;
    }

    public static function assertAllowedFormat(mixed $value): string
    {
        if (! is_string($value) || ! in_array($value, self::ALLOWED_FORMATS, true)) {
            throw new TypeError('options.format must be one of: '.implode(', ', self::ALLOWED_FORMATS));
        }

        return $value;
    }

    public static function assertAllowedCodec(mixed $value): string
    {
        if (! is_string($value) || ! in_array($value, self::ALLOWED_CODECS, true)) {
            throw new TypeError('options.codec must be one of: '.implode(', ', self::ALLOWED_CODECS));
        }

        return $value;
    }

    public static function assertFiniteNonNegative(mixed $value, string $label, int|float $max = 86_400): int|float
    {
        if (! (is_int($value) || is_float($value)) || ! is_finite((float) $value) || $value < 0) {
            throw new TypeError("{$label} must be a finite non-negative number");
        }
        if ($value > $max) {
            throw new TypeError("{$label} exceeds maximum of {$max}");
        }

        return $value;
    }

    public static function assertEvenDimension(mixed $value, string $label): int
    {
        if (! (is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value)) || $value <= 0) {
            throw new TypeError("{$label} must be a positive integer");
        }
        $intVal = (int) $value;
        if ($intVal % 2 !== 0) {
            throw new TypeError("{$label} must be even");
        }
        if ($intVal > 8192) {
            throw new TypeError("{$label} exceeds maximum of 8192");
        }

        return $intVal;
    }

    /** @param array<string,mixed> $effect */
    public static function effectToFilter(array $effect): string
    {
        $start = self::assertFiniteNonNegative($effect['start'] ?? null, 'effect.start');
        $duration = self::assertFiniteNonNegative($effect['duration'] ?? null, 'effect.duration');
        $params = is_array($effect['params'] ?? null) ? $effect['params'] : [];
        $kind = is_string($effect['kind'] ?? null) ? $effect['kind'] : '';

        return match ($kind) {
            'fade-in', 'crossfade' => "fade=t=in:st={$start}:d={$duration}",
            'fade-out' => "fade=t=out:st={$start}:d={$duration}",
            'crop' => sprintf(
                'crop=%d:%d:%s:%s',
                self::assertEvenDimension($params['width'] ?? null, 'effect.params.width'),
                self::assertEvenDimension($params['height'] ?? null, 'effect.params.height'),
                self::assertFiniteNonNegative($params['x'] ?? 0, 'effect.params.x', 8192),
                self::assertFiniteNonNegative($params['y'] ?? 0, 'effect.params.y', 8192)
            ),
            'scale' => sprintf(
                'scale=%d:%d',
                self::assertEvenDimension($params['width'] ?? null, 'effect.params.width'),
                self::assertEvenDimension($params['height'] ?? null, 'effect.params.height')
            ),
            'volume' => self::volumeFilter($params['level'] ?? null),
            default => throw new TypeError("Unsupported effect kind: {$kind}"),
        };
    }

    /**
     * @param  array<string,mixed>  $clip
     * @return array<string,mixed>
     */
    public static function assertValidClip(array $clip, string $trackId): array
    {
        $clipId = $clip['id'] ?? null;
        if (! is_string($clipId) || $clipId === '') {
            throw new TypeError("track[{$trackId}].clip.id must be a non-empty string");
        }
        self::assertSafePath($clip['source'] ?? null, "track[{$trackId}].clip[{$clipId}].source");
        self::assertFiniteNonNegative($clip['start'] ?? null, "track[{$trackId}].clip[{$clipId}].start");
        self::assertFiniteNonNegative($clip['duration'] ?? null, "track[{$trackId}].clip[{$clipId}].duration");
        if (array_key_exists('sourceStart', $clip) && $clip['sourceStart'] !== null) {
            self::assertFiniteNonNegative($clip['sourceStart'], "track[{$trackId}].clip[{$clipId}].sourceStart");
        }
        if (array_key_exists('volume', $clip) && $clip['volume'] !== null) {
            $vol = $clip['volume'];
            if (! (is_int($vol) || is_float($vol)) || ! is_finite((float) $vol) || $vol < 0 || $vol > 8) {
                throw new TypeError("track[{$trackId}].clip[{$clipId}].volume must be in [0, 8]");
            }
        }

        return $clip;
    }

    /**
     * @param  array<string,mixed>  $track
     * @return array<string,mixed>
     */
    public static function assertValidTrack(array $track): array
    {
        $trackId = $track['id'] ?? null;
        if (! is_string($trackId) || $trackId === '') {
            throw new TypeError('track.id must be a non-empty string');
        }
        $kind = $track['kind'] ?? null;
        if ($kind !== 'video' && $kind !== 'audio') {
            throw new TypeError("track[{$trackId}].kind must be 'video' or 'audio'");
        }
        if (! isset($track['clips']) || ! is_array($track['clips']) || ! array_is_list($track['clips'])) {
            throw new TypeError("track[{$trackId}].clips must be an array");
        }
        foreach ($track['clips'] as $clip) {
            self::assertValidClip(is_array($clip) ? $clip : [], $trackId);
        }
        if (isset($track['effects']) && is_array($track['effects'])) {
            foreach ($track['effects'] as $effect) {
                self::effectToFilter(is_array($effect) ? $effect : []);
            }
        }

        return $track;
    }

    /**
     * @param  array<string,mixed>  $timeline
     * @return array<string,mixed>
     */
    public static function assertValidTimeline(array $timeline): array
    {
        self::assertFiniteNonNegative($timeline['duration'] ?? null, 'timeline.duration');
        $res = is_array($timeline['resolution'] ?? null) ? $timeline['resolution'] : [];
        self::assertEvenDimension($res['width'] ?? null, 'timeline.resolution.width');
        self::assertEvenDimension($res['height'] ?? null, 'timeline.resolution.height');
        $fps = $timeline['fps'] ?? null;
        if (! (is_int($fps) || is_float($fps)) || ! is_finite((float) $fps) || $fps <= 0 || $fps > 240) {
            throw new TypeError('timeline.fps must be a finite positive number ≤ 240');
        }
        if (! isset($timeline['tracks']) || ! is_array($timeline['tracks']) || ! array_is_list($timeline['tracks'])) {
            throw new TypeError('timeline.tracks must be an array');
        }
        foreach ($timeline['tracks'] as $track) {
            self::assertValidTrack(is_array($track) ? $track : []);
        }

        return $timeline;
    }

    /**
     * @param  array{jobId?:string,timeline:array<string,mixed>,options:array<string,mixed>}  $message
     * @return list<string>
     */
    public static function buildFfmpegArgs(array $message): array
    {
        $timeline = $message['timeline'];
        $options = $message['options'];
        self::assertValidTimeline($timeline);
        $outputPath = self::assertSafePath($options['outputPath'] ?? null, 'options.outputPath');
        $format = self::assertAllowedFormat($options['format'] ?? null);
        $codec = self::assertAllowedCodec($options['codec'] ?? null);

        $args = ['-nostdin'];
        $protocols = ($options['allowRemoteSources'] ?? false) === true ? self::REMOTE_PROTOCOLS : self::LOCAL_PROTOCOLS;

        $inputCount = 0;
        /** @var list<array<string,mixed>> $tracks */
        $tracks = $timeline['tracks'];
        foreach ($tracks as $track) {
            /** @var list<array<string,mixed>> $clips */
            $clips = $track['clips'];
            foreach ($clips as $clip) {
                $ss = $clip['sourceStart'] ?? null;
                if ((is_int($ss) || is_float($ss)) && $ss > 0) {
                    $args[] = '-ss';
                    $args[] = (string) $ss;
                }
                $dur = is_int($clip['duration']) || is_float($clip['duration']) ? (string) $clip['duration'] : '0';
                $src = is_string($clip['source']) ? $clip['source'] : '';
                $args[] = '-t';
                $args[] = $dur;
                $args[] = '-protocol_whitelist';
                $args[] = $protocols;
                $args[] = '-i';
                $args[] = $src;
                $inputCount++;
            }
        }

        $filterTokens = [];
        foreach ($tracks as $track) {
            $effects = is_array($track['effects'] ?? null) ? $track['effects'] : [];
            foreach ($effects as $effect) {
                if (is_array($effect)) {
                    $filterTokens[] = self::effectToFilter($effect);
                }
            }
        }
        if ($filterTokens !== []) {
            $args[] = '-filter_complex';
            $args[] = implode(',', $filterTokens);
        }

        $args[] = '-c:v';
        $args[] = $codec;
        $fps = $options['fps'] ?? $timeline['fps'];
        $args[] = '-r';
        $args[] = (string) (is_int($fps) || is_float($fps) ? $fps : 30);

        $optRes = is_array($options['resolution'] ?? null) ? $options['resolution'] : [];
        /** @var array{width:int|float,height:int|float} $tlRes */
        $tlRes = $timeline['resolution'];
        $w = $optRes['width'] ?? $tlRes['width'];
        $h = $optRes['height'] ?? $tlRes['height'];
        $args[] = '-s';
        $args[] = (string) (is_int($w) || is_float($w) ? $w : 0).'x'.(string) (is_int($h) || is_float($h) ? $h : 0);

        if (array_key_exists('crf', $options) && $options['crf'] !== null) {
            $crf = $options['crf'];
            if (! (is_int($crf) || is_float($crf)) || ! is_finite((float) $crf) || $crf < 0 || $crf > 63) {
                throw new TypeError('options.crf must be a finite number in [0, 63]');
            }
            $args[] = '-crf';
            $args[] = (string) $crf;
        }

        $args[] = '-f';
        $args[] = $format;
        $args[] = '-y';
        $args[] = $outputPath;

        $iFlagCount = count(array_filter($args, static fn (string $a): bool => $a === '-i'));
        if ($iFlagCount !== $inputCount) {
            throw new RuntimeException("internal: argv has {$iFlagCount} -i flags, expected {$inputCount}");
        }

        return $args;
    }

    public static function setFfmpegBinaryPath(?string $path): void
    {
        self::$configuredBinaryPath = $path;
    }

    public static function getFfmpegBinaryPath(): string
    {
        if (self::$configuredBinaryPath !== null && self::$configuredBinaryPath !== '') {
            return self::$configuredBinaryPath;
        }
        $fromEnv = getenv('FFMPEG_PATH');
        if (is_string($fromEnv) && $fromEnv !== '') {
            return $fromEnv;
        }

        return 'ffmpeg';
    }

    public static function toActionableSpawnError(mixed $error, string $binaryPath): RuntimeException
    {
        $code = null;
        $message = '';
        $prev = null;
        if ($error instanceof Throwable) {
            $prev = $error;
            $message = $error->getMessage();
            if (property_exists($error, 'errnoCode') && is_string($error->errnoCode)) {
                $code = $error->errnoCode;
            } elseif (str_contains($message, 'ENOENT')) {
                $code = 'ENOENT';
            }
        } elseif (is_array($error)) {
            $code = is_string($error['code'] ?? null) ? $error['code'] : null;
            $message = is_string($error['message'] ?? null) ? $error['message'] : '';
        } else {
            $message = is_scalar($error) ? (string) $error : '';
        }

        if ($code === 'ENOENT') {
            return new RuntimeException(
                "ffmpeg not found at '{$binaryPath}'. Install ffmpeg (e.g. `apt-get install -y ffmpeg`) "
                .'or set the FFMPEG_PATH environment variable to its absolute path.',
                previous: $prev
            );
        }

        return $error instanceof RuntimeException ? $error : new RuntimeException($message, previous: $prev);
    }

    /**
     * @param  list<string>  $args
     * @return array{exitCode:int|null,stderr:string,error?:string}
     */
    public static function defaultFfmpegRunner(array $args): array
    {
        $binaryPath = self::getFfmpegBinaryPath();
        $cmd = array_merge([$binaryPath], $args);
        $descriptors = [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['pipe', 'w']];
        $proc = @proc_open($cmd, $descriptors, $pipes);
        if (! is_resource($proc)) {
            throw self::toActionableSpawnError(['code' => 'ENOENT', 'message' => 'spawn ENOENT'], $binaryPath);
        }
        $stderr = isset($pipes[2]) ? (string) stream_get_contents($pipes[2]) : '';
        if (isset($pipes[2])) {
            fclose($pipes[2]);
        }
        $code = proc_close($proc);
        if ($code === 127) {
            throw self::toActionableSpawnError(['code' => 'ENOENT', 'message' => 'ENOENT'], $binaryPath);
        }

        return ['exitCode' => $code, 'stderr' => $stderr];
    }

    /** @return callable(list<string>):array{exitCode?:int|null,stderr?:string|null,error?:string|null} */
    public static function getFfmpegRunner(): callable
    {
        return self::$activeRunner ?? self::defaultFfmpegRunner(...);
    }

    /** @param (callable(list<string>):array{exitCode?:int|null,stderr?:string|null,error?:string|null})|null $runner */
    public static function setFfmpegRunner(?callable $runner): void
    {
        self::$activeRunner = $runner;
    }

    public static function parseFfmpegProgressSeconds(string $chunk): ?float
    {
        $count = preg_match_all('/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/', $chunk, $matches, PREG_SET_ORDER);
        if ($count === false || $count === 0) {
            return null;
        }
        $last = $matches[$count - 1];
        $hours = (float) $last[1];
        $minutes = (float) $last[2];
        $seconds = (float) $last[3];

        return $hours * 3600.0 + $minutes * 60.0 + $seconds;
    }

    public static function createMemoryJobStore(): VideoJobStore
    {
        return new class implements VideoJobStore
        {
            /** @var array<string,array<string,mixed>> */
            private array $data = [];

            public function get(string $jobId): ?array
            {
                return $this->data[$jobId] ?? null;
            }

            public function set(string $jobId, array $status): void
            {
                $this->data[$jobId] = $status;
            }

            public function patch(string $jobId, array $patch): array
            {
                $next = array_merge($this->data[$jobId] ?? ['status' => 'queued'], $patch);
                $this->data[$jobId] = $next;

                return $next;
            }

            public function delete(string $jobId): void
            {
                unset($this->data[$jobId]);
            }
        };
    }

    public static function getJobStore(): VideoJobStore
    {
        return self::$activeStore ??= self::createMemoryJobStore();
    }

    public static function setJobStore(?VideoJobStore $store): void
    {
        self::$activeStore = $store ?? self::createMemoryJobStore();
    }

    public static function generateJobId(): string
    {
        return 'vrj_'.bin2hex(random_bytes(8));
    }

    /**
     * @param  array<string,mixed>  $timeline
     * @param  array<string,mixed>  $options
     * @return array{jobId:string,status:string,queueName:string}
     */
    public static function renderVideo(array $timeline, array $options, ?Bonds $bonds = null): array
    {
        self::assertValidTimeline($timeline);
        if (! is_string($options['outputPath'] ?? null)) {
            throw new TypeError('options.outputPath is required');
        }
        self::assertSafePath($options['outputPath'], 'options.outputPath');

        $format = self::assertAllowedFormat($options['format'] ?? self::DEFAULT_FORMAT);
        $codec = self::assertAllowedCodec($options['codec'] ?? self::CODEC_DEFAULTS[$format]);
        $queueName = is_string($options['queueName'] ?? null) && $options['queueName'] !== ''
            ? $options['queueName']
            : self::DEFAULT_QUEUE_NAME;
        $jobId = array_key_exists('jobId', $options) ? $options['jobId'] : self::generateJobId();
        if (! is_string($jobId) || $jobId === '') {
            throw new TypeError('jobId must be a non-empty string');
        }

        $message = [
            'jobId' => $jobId,
            'timeline' => $timeline,
            'options' => array_merge($options, [
                'format' => $format,
                'codec' => $codec,
                'queueName' => $queueName,
                'jobId' => $jobId,
            ]),
        ];

        $store = self::getJobStore();
        if ($store->get($jobId) !== null) {
            throw new RuntimeException('Video render job id is already in use');
        }
        $store->set($jobId, ['status' => 'queued']);

        try {
            $queue = new Queue($bonds ?? new Bonds);
            $queue->send($queueName, ['id' => $jobId, 'body' => $message]);
        } catch (Throwable $error) {
            $store->delete($jobId);
            throw $error;
        }

        return ['jobId' => $jobId, 'status' => 'queued', 'queueName' => $queueName];
    }

    /**
     * Instance helper forwarding the bound {@see Bonds} container.
     *
     * @param  array<string,mixed>  $timeline
     * @param  array<string,mixed>  $options
     * @return array{jobId:string,status:string,queueName:string}
     */
    public function render(array $timeline, array $options): array
    {
        return self::renderVideo($timeline, $options, $this->bonds);
    }

    /** @return array<string,mixed> */
    public static function getRenderStatus(string $jobId): array
    {
        if ($jobId === '') {
            throw new TypeError('jobId must be a non-empty string');
        }

        return self::getJobStore()->get($jobId) ?? ['status' => 'failed', 'error' => 'Unknown jobId'];
    }

    /** @return array<string,mixed> */
    public static function cancelRender(string $jobId): array
    {
        if ($jobId === '') {
            throw new TypeError('jobId must be a non-empty string');
        }
        $store = self::getJobStore();
        $current = $store->get($jobId);
        if ($current === null) {
            return ['status' => 'failed', 'error' => 'Unknown jobId'];
        }
        if (self::isTerminal($current)) {
            return $current;
        }

        return $store->patch($jobId, [
            'status' => 'cancelled',
            'finishedAt' => new DateTimeImmutable('now', new DateTimeZone('UTC')),
        ]);
    }

    /**
     * @param  array{jobId:string,timeline:array<string,mixed>,options:array<string,mixed>}  $message
     * @param  array{
     *   jobStore?:VideoJobStore,
     *   ffmpegRunner?:callable(list<string>):array{exitCode?:int|null,stderr?:string|null,error?:string|null}
     * }  $deps
     * @return array<string,mixed>
     */
    public static function processRenderJob(array $message, array $deps = []): array
    {
        $jobStore = $deps['jobStore'] ?? self::getJobStore();
        $ffmpegRunner = $deps['ffmpegRunner'] ?? self::getFfmpegRunner();
        $jobId = $message['jobId'];

        $existing = $jobStore->get($jobId);
        if ($existing !== null && (self::isTerminal($existing) || isset(self::$runningJobs[$jobId]))) {
            return $existing;
        }
        $jobStore->patch($jobId, [
            'status' => 'rendering',
            'startedAt' => new DateTimeImmutable('now', new DateTimeZone('UTC')),
            'progress' => 0,
        ]);
        self::$runningJobs[$jobId] = true;

        $destination = is_string($message['options']['outputPath'] ?? null) ? $message['options']['outputPath'] : '';
        $staged = null;

        try {
            $renderError = null;
            try {
                self::assertSafePath($destination, 'options.outputPath');
                $staged = dirname($destination).'/.'.basename($destination).'.'.self::uuidV4().'.part';
                $stagedMsg = $message;
                $stagedMsg['options']['outputPath'] = $staged;
                $argv = self::buildFfmpegArgs($stagedMsg);

                $res = $ffmpegRunner($argv);
                $stderr = is_string($res['stderr'] ?? null) ? $res['stderr'] : '';
                if ($stderr !== '') {
                    $duration = is_int($message['timeline']['duration'] ?? null) || is_float($message['timeline']['duration'] ?? null)
                        ? (float) $message['timeline']['duration']
                        : 1.0;
                    if ($duration <= 0.0) {
                        $duration = 1.0;
                    }
                    $secs = self::parseFfmpegProgressSeconds($stderr);
                    if ($secs !== null && ($jobStore->get($jobId)['status'] ?? null) === 'rendering') {
                        $jobStore->patch($jobId, ['progress' => max(0.0, min(1.0, $secs / $duration))]);
                    }
                }
                if (isset($res['error']) && $res['error'] !== '') {
                    $renderError = $res['error'];
                } else {
                    $code = $res['exitCode'] ?? 0;
                    if ($code !== 0) {
                        $renderError = 'ffmpeg exited with code '.(string) $code;
                    }
                }
            } catch (Throwable $err) {
                $renderError = $err->getMessage();
            }

            $snapshot = $jobStore->get($jobId);
            if (($snapshot['status'] ?? null) === 'cancelled') {
                return $snapshot;
            }
            if ($renderError === null) {
                if (! @rename($staged, $destination)) {
                    $renderError = 'Unable to publish the rendered video file.';
                }
            }

            $finishedAt = new DateTimeImmutable('now', new DateTimeZone('UTC'));
            if ($renderError !== null) {
                return $jobStore->patch($jobId, [
                    'status' => 'failed',
                    'error' => $renderError,
                    'finishedAt' => $finishedAt,
                ]);
            }

            return $jobStore->patch($jobId, [
                'status' => 'completed',
                'progress' => 1,
                'outputUrl' => $destination,
                'finishedAt' => $finishedAt,
            ]);
        } finally {
            unset(self::$runningJobs[$jobId]);
            if ($staged !== null && is_file($staged)) {
                @unlink($staged);
            }
        }
    }

    /**
     * @param  array{
     *   mediaRoot?:string,
     *   outputDir?:string,
     *   validate?:callable(array<string,mixed>,array<string,mixed>):void
     * }  $handlerOptions
     * @return Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void
     */
    public static function createEnqueueRenderHandler(array $handlerOptions, ?Bonds $bonds = null): Closure
    {
        $mediaRoot = $handlerOptions['mediaRoot'] ?? '';
        $outputDir = $handlerOptions['outputDir'] ?? '';
        if ($mediaRoot === '') {
            throw new TypeError('createEnqueueRenderHandler requires a mediaRoot directory');
        }
        if ($outputDir === '') {
            throw new TypeError('createEnqueueRenderHandler requires an outputDir directory');
        }
        $validate = $handlerOptions['validate'] ?? null;

        return static function (array $req, array $res) use ($mediaRoot, $outputDir, $validate, $bonds): void {
            $parsed = self::parseEnqueueBody($req['body'] ?? null, $mediaRoot, $outputDir);
            if (isset($parsed['error'])) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $parsed['error']]);

                return;
            }
            if ($validate !== null) {
                try {
                    $validate($parsed['timeline'], $parsed['options']);
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);

                    return;
                }
            }
            try {
                $job = self::renderVideo($parsed['timeline'], $parsed['options'], $bonds);
                $res['setStatus'](202);
                $res['sendJson']($job);
            } catch (Throwable $err) {
                $res['setStatus'](400);
                $res['sendJson'](['error' => $err->getMessage()]);
            }
        };
    }

    /**
     * @return Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void
     */
    public static function createGetRenderStatusHandler(): Closure
    {
        return static function (array $req, array $res): void {
            $id = $req['params']['id'] ?? null;
            if (! is_string($id) || $id === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing :id path parameter']);

                return;
            }
            $status = self::getRenderStatus($id);
            if (($status['status'] ?? null) === 'failed' && ($status['error'] ?? null) === 'Unknown jobId') {
                $res['setStatus'](404);
                $res['sendJson']($status);

                return;
            }
            $res['setStatus'](200);
            $res['sendJson']($status);
        };
    }

    /**
     * @return Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void
     */
    public static function createCancelRenderHandler(): Closure
    {
        return static function (array $req, array $res): void {
            $id = $req['params']['id'] ?? null;
            if (! is_string($id) || $id === '') {
                $res['setStatus'](400);
                $res['sendJson'](['error' => 'Missing :id path parameter']);

                return;
            }
            $status = self::cancelRender($id);
            $isNotFound = ($status['status'] ?? null) === 'failed' && ($status['error'] ?? null) === 'Unknown jobId';
            $res['setStatus']($isNotFound ? 404 : 200);
            $res['sendJson']($status);
        };
    }

    private static function volumeFilter(mixed $level): string
    {
        if (! (is_int($level) || is_float($level)) || ! is_finite((float) $level) || $level < 0 || $level > 8) {
            throw new TypeError('effect.params.level must be a finite number in [0, 8]');
        }

        return "volume={$level}";
    }

    /** @param array<string,mixed> $status */
    private static function isTerminal(array $status): bool
    {
        return in_array($status['status'] ?? null, ['completed', 'failed', 'cancelled'], true);
    }

    /** @return array{error:string}|array{timeline:array<string,mixed>,options:array<string,mixed>} */
    private static function parseEnqueueBody(mixed $body, string $mediaRoot, string $outputDir): array
    {
        if (! is_array($body) || ($body !== [] && array_is_list($body))) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $timelineRaw = $body['timeline'] ?? $body['video'] ?? null;
        if (! is_array($timelineRaw) || ($timelineRaw !== [] && array_is_list($timelineRaw))) {
            return ['error' => 'Request body must contain `timeline`'];
        }
        $optionsRaw = $body['options'] ?? [];
        if (! is_array($optionsRaw) || ($optionsRaw !== [] && array_is_list($optionsRaw))) {
            return ['error' => '`options` must be an object'];
        }
        try {
            $format = array_key_exists('format', $optionsRaw) && $optionsRaw['format'] !== null
                ? self::assertAllowedFormat($optionsRaw['format'])
                : 'mp4';
            $options = ['format' => $format, 'outputPath' => self::createOutputPath($outputDir, $format)];
            foreach (['resolution', 'fps', 'codec', 'crf'] as $k) {
                if (array_key_exists($k, $optionsRaw) && $optionsRaw[$k] !== null) {
                    $options[$k] = $optionsRaw[$k];
                }
            }

            if (isset($timelineRaw['tracks']) && is_array($timelineRaw['tracks']) && array_is_list($timelineRaw['tracks'])) {
                $confinedTracks = [];
                foreach ($timelineRaw['tracks'] as $track) {
                    if (! is_array($track) || ! isset($track['clips']) || ! is_array($track['clips']) || ! array_is_list($track['clips'])) {
                        $confinedTracks[] = $track;

                        continue;
                    }
                    $tId = is_string($track['id'] ?? null) ? $track['id'] : '';
                    $confinedClips = [];
                    foreach ($track['clips'] as $clip) {
                        if (! is_array($clip)) {
                            $confinedClips[] = $clip;

                            continue;
                        }
                        $cId = is_string($clip['id'] ?? null) ? $clip['id'] : '';
                        $clip['source'] = self::resolveMediaSource($clip['source'] ?? null, $mediaRoot, "track[{$tId}].clip[{$cId}].source");
                        $confinedClips[] = $clip;
                    }
                    $track['clips'] = $confinedClips;
                    $confinedTracks[] = $track;
                }
                $timelineRaw['tracks'] = $confinedTracks;
            }

            return ['timeline' => $timelineRaw, 'options' => $options];
        } catch (Throwable $err) {
            return ['error' => $err->getMessage()];
        }
    }

    private static function normalizeAbsolutePath(string $path): string
    {
        if (! str_starts_with($path, '/')) {
            $cwd = getcwd();
            $path = ($cwd !== false ? $cwd : '').'/'.$path;
        }
        $parts = [];
        foreach (explode('/', $path) as $seg) {
            if ($seg === '' || $seg === '.') {
                continue;
            }
            if ($seg === '..') {
                array_pop($parts);
            } else {
                $parts[] = $seg;
            }
        }

        return '/'.implode('/', $parts);
    }

    private static function isStrictlyInside(string $root, string $target): bool
    {
        $root = rtrim($root, '/');
        if ($target === $root) {
            return false;
        }

        return str_starts_with($target, $root.'/');
    }

    private static function uuidV4(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0F) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
