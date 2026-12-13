<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use Closure;
use DateTimeImmutable;
use DateTimeZone;
use Molecule\Bonds;
use Molecule\Core\Queue;
use Molecule\Providers\ReceivedMessage;
use RuntimeException;
use Throwable;
use TypeError;

/**
 * Queue-driven offline multi-track audio mixdown renderer (WAV/MP3/FLAC), safe ffmpeg argv builder, job store, worker, and HTTP routes.
 */
final class AudioRender
{
    public const string DEFAULT_AUDIO_RENDER_QUEUE = 'audio-render';

    private const string LOCAL_PROTOCOLS = 'file';

    private const string REMOTE_PROTOCOLS = 'file,http,https,tcp,tls,crypto';

    /** @var array<string,bool> */
    private const array AUDIO_RENDER_FORMATS = ['wav' => true, 'mp3' => true, 'flac' => true];

    private static ?AudioJobStore $activeStore = null;

    /** @var array<string,bool> */
    private static array $runningAudioJobs = [];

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

    public static function sanitizeAudioPath(mixed $value, string $label): string
    {
        if (! is_string($value) || $value === '') {
            throw new RuntimeException("{$label}: must be a non-empty string");
        }
        if (preg_match('/[\x00-\x1f\x7f]/', $value) === 1) {
            throw new RuntimeException("{$label}: contains a control character");
        }
        if (str_starts_with($value, '-')) {
            throw new RuntimeException("{$label}: must not start with '-'");
        }
        if (self::hasTraversalSegment($value)) {
            throw new RuntimeException("{$label}: must not contain '..' path segments");
        }

        return $value;
    }

    public static function assertSafeChannelId(mixed $value): string
    {
        if (! is_string($value) || preg_match('/^[A-Za-z0-9_-]{1,64}$/', $value) !== 1) {
            throw new RuntimeException('channel id must be 1-64 characters of [A-Za-z0-9_-]');
        }

        return $value;
    }

    public static function assertAllowedAudioFormat(mixed $value): string
    {
        if (! is_string($value) || ! isset(self::AUDIO_RENDER_FORMATS[$value])) {
            throw new RuntimeException('options.format must be one of: wav, mp3, flac');
        }

        return $value;
    }

    /**
     * @param  array<string,mixed>  $session
     * @param  array{format:string,sampleRate:int|float,channels:int,bitrate?:string|null,allowRemoteSources?:bool}  $options
     * @return array{args:list<string>,filterGraph:string,outputStreamLabel:string}
     */
    public static function buildFfmpegArgs(array $session, array $options, string $outputPath): array
    {
        $safeOutput = self::sanitizeAudioPath($outputPath, 'outputPath');
        $protocols = ($options['allowRemoteSources'] ?? false) === true ? self::REMOTE_PROTOCOLS : self::LOCAL_PROTOCOLS;

        $args = ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error'];
        $inputIndex = 0;
        $filterFragments = [];
        $activeChannelLabels = [];

        $channels = is_array($session['channels'] ?? null) ? $session['channels'] : [];
        foreach ($channels as $channel) {
            if (! is_array($channel) || ! empty($channel['muted'])) {
                continue;
            }
            $clips = is_array($channel['clips'] ?? null) ? $channel['clips'] : [];
            if ($clips === []) {
                continue;
            }
            $chId = self::assertSafeChannelId($channel['id'] ?? null);

            foreach ($clips as $clip) {
                $audioUrl = is_array($clip) ? ($clip['audioUrl'] ?? null) : null;
                $args[] = '-protocol_whitelist';
                $args[] = $protocols;
                $args[] = '-i';
                $args[] = self::sanitizeAudioPath($audioUrl, "channel {$chId} clip audioUrl");
            }

            $built = self::buildChannelFilters($channel, $chId, $inputIndex);
            $inputIndex += $built['inputCount'];
            foreach ($built['filters'] as $f) {
                $filterFragments[] = $f;
            }
            if ($built['outLabel'] !== '') {
                $activeChannelLabels[] = '['.$built['outLabel'].']';
            }
        }

        if ($activeChannelLabels === []) {
            $duration = is_int($session['duration'] ?? null) || is_float($session['duration'] ?? null) ? $session['duration'] : 0;
            $layout = $options['channels'] === 1 ? 'mono' : 'stereo';
            $args[] = '-f';
            $args[] = 'lavfi';
            $args[] = '-t';
            $args[] = self::escapeFilterValue($duration);
            $args[] = '-i';
            $args[] = 'anullsrc=channel_layout='.$layout.':sample_rate='.self::escapeFilterValue($options['sampleRate']);
            $filterFragments[] = "[{$inputIndex}:a]anull[silent]";
            $outputLabel = 'silent';
        } elseif (count($activeChannelLabels) === 1) {
            $outputLabel = substr($activeChannelLabels[0], 1, -1);
        } else {
            $outputLabel = 'mix';
            $cnt = count($activeChannelLabels);
            $filterFragments[] = implode('', $activeChannelLabels)."amix=inputs={$cnt}:duration=longest:dropout_transition=0[{$outputLabel}]";
        }

        $masterVol = $session['masterVolume'] ?? null;
        if ((is_int($masterVol) || is_float($masterVol)) && (float) $masterVol !== 1.0) {
            $next = "{$outputLabel}_master";
            $filterFragments[] = "[{$outputLabel}]volume=".self::escapeFilterValue($masterVol)."[{$next}]";
            $outputLabel = $next;
        }

        $filterGraph = implode(';', $filterFragments);
        if ($filterGraph !== '') {
            $args[] = '-filter_complex';
            $args[] = $filterGraph;
            $args[] = '-map';
            $args[] = "[{$outputLabel}]";
        }

        $args[] = '-ar';
        $args[] = self::escapeFilterValue($options['sampleRate']);
        $args[] = '-ac';
        $args[] = self::escapeFilterValue($options['channels']);

        $format = $options['format'];
        if ($format === 'wav') {
            $args[] = '-c:a';
            $args[] = 'pcm_s16le';
            $args[] = '-f';
            $args[] = 'wav';
        } elseif ($format === 'mp3') {
            $args[] = '-c:a';
            $args[] = 'libmp3lame';
            $args[] = '-f';
            $args[] = 'mp3';
            if (isset($options['bitrate']) && $options['bitrate'] !== '') {
                $args[] = '-b:a';
                $args[] = self::escapeFilterValue($options['bitrate']);
            }
        } elseif ($format === 'flac') {
            $args[] = '-c:a';
            $args[] = 'flac';
            $args[] = '-f';
            $args[] = 'flac';
        }
        $args[] = $safeOutput;

        return [
            'args' => $args,
            'filterGraph' => $filterGraph,
            'outputStreamLabel' => $outputLabel,
        ];
    }

    public static function createInMemoryAudioJobStore(): AudioJobStore
    {
        return new class implements AudioJobStore
        {
            /** @var array<string,array<string,mixed>> */
            private array $jobs = [];

            public function register(array $job): void
            {
                $id = is_string($job['id'] ?? null) ? $job['id'] : '';
                $this->jobs[$id] = $job;
            }

            public function get(string $jobId): ?array
            {
                return $this->jobs[$jobId] ?? null;
            }

            public function update(string $jobId, array $patch): ?array
            {
                if (! isset($this->jobs[$jobId])) {
                    return null;
                }
                $this->jobs[$jobId] = array_merge($this->jobs[$jobId], $patch);

                return $this->jobs[$jobId];
            }

            public function reset(): void
            {
                $this->jobs = [];
            }

            public function ids(): array
            {
                return array_keys($this->jobs);
            }

            public function remove(string $jobId): void
            {
                unset($this->jobs[$jobId]);
            }
        };
    }

    public static function getAudioJobStore(): AudioJobStore
    {
        return self::$activeStore ??= self::createInMemoryAudioJobStore();
    }

    public static function setAudioJobStore(?AudioJobStore $store): void
    {
        self::$activeStore = $store ?? self::createInMemoryAudioJobStore();
    }

    /** @param array<string,mixed> $job */
    public static function registerJob(array $job): void
    {
        self::getAudioJobStore()->register($job);
    }

    /** @return array<string,mixed>|null */
    public static function getJob(string $jobId): ?array
    {
        return self::getAudioJobStore()->get($jobId);
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>|null
     */
    public static function updateJob(string $jobId, array $patch): ?array
    {
        return self::getAudioJobStore()->update($jobId, $patch);
    }

    public static function resetJobStore(): void
    {
        self::getAudioJobStore()->reset();
    }

    /** @return list<string> */
    public static function listJobIds(): array
    {
        return self::getAudioJobStore()->ids();
    }

    public static function resolveFfmpegPath(?string $explicit = null): string
    {
        if ($explicit !== null && $explicit !== '') {
            return $explicit;
        }
        $fromEnv = getenv('FFMPEG_PATH');
        if (is_string($fromEnv) && $fromEnv !== '') {
            return $fromEnv;
        }

        return 'ffmpeg';
    }

    public static function describeSpawnFailure(mixed $error, string $ffmpegPath): string
    {
        $code = null;
        $message = '';
        if ($error instanceof Throwable) {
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
            return "ffmpeg not found at '{$ffmpegPath}'. Install ffmpeg (e.g. `apt-get install -y ffmpeg`) "
                .'or set the FFMPEG_PATH environment variable (or pass ffmpegPath) to its absolute path.';
        }

        return $message;
    }

    /**
     * @param  array<string,mixed>  $session
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public static function renderAudio(array $session, array $options = [], ?Bonds $bonds = null): array
    {
        self::validateSession($session);
        $format = self::assertAllowedAudioFormat($options['format'] ?? 'mp3');
        $sampleRate = is_int($options['sampleRate'] ?? null) || is_float($options['sampleRate'] ?? null) ? $options['sampleRate'] : 44100;
        $channels = is_int($options['channels'] ?? null) ? $options['channels'] : 2;
        $bitrate = isset($options['bitrate']) && is_string($options['bitrate'])
            ? $options['bitrate']
            : ($format === 'mp3' ? '192k' : null);
        $queueName = is_string($options['queueName'] ?? null) && $options['queueName'] !== ''
            ? $options['queueName']
            : self::DEFAULT_AUDIO_RENDER_QUEUE;

        $outId = self::uuidV4();
        $outputPath = isset($options['outputPath']) && is_string($options['outputPath']) && $options['outputPath'] !== ''
            ? self::sanitizeAudioPath($options['outputPath'], 'options.outputPath')
            : rtrim(sys_get_temp_dir(), '/')."/audio-render-{$outId}.{$format}";

        $enqueuedAt = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $jobId = self::uuidV4();
        $payload = [
            'jobId' => $jobId,
            'session' => $session,
            'options' => $options,
            'outputPath' => $outputPath,
            'format' => $format,
        ];

        $resolvedOpts = [
            'format' => $format,
            'sampleRate' => $sampleRate,
            'channels' => $channels,
        ];
        if ($bitrate !== null) {
            $resolvedOpts['bitrate'] = $bitrate;
        }

        $job = [
            'id' => $jobId,
            'status' => 'queued',
            'queueName' => $queueName,
            'outputPath' => $outputPath,
            'format' => $format,
            'session' => $session,
            'options' => $resolvedOpts,
            'enqueuedAt' => $enqueuedAt,
        ];

        $store = self::getAudioJobStore();
        $store->register($job);
        try {
            $queue = new Queue($bonds ?? new Bonds);
            $queue->send($queueName, ['id' => $jobId, 'body' => $payload]);
        } catch (Throwable $error) {
            $store->remove($jobId);
            throw $error;
        }

        return $job;
    }

    /**
     * Instance helper forwarding the bound {@see Bonds} container.
     *
     * @param  array<string,mixed>  $session
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public function render(array $session, array $options = []): array
    {
        return self::renderAudio($session, $options, $this->bonds);
    }

    /** @return array<string,mixed>|null */
    public static function getRenderStatus(string $jobId): ?array
    {
        return self::getJob($jobId);
    }

    public static function cancelRender(string $jobId): bool
    {
        $job = self::getJob($jobId);
        if ($job === null) {
            return false;
        }
        $status = is_string($job['status'] ?? null) ? $job['status'] : '';
        if ($status === 'completed' || $status === 'failed' || $status === 'cancelled') {
            return false;
        }
        self::updateJob($jobId, [
            'status' => 'cancelled',
            'finishedAt' => new DateTimeImmutable('now', new DateTimeZone('UTC')),
        ]);

        return true;
    }

    /**
     * @param  array{jobId:string,session:array<string,mixed>,options?:array<string,mixed>,outputPath:string,format:string}  $payload
     * @param  array{
     *   ffmpegPath?:string,
     *   spawn?:callable(string,list<string>):array{exitCode?:int|null,error?:string|null},
     *   timeoutMs?:int
     * }  $processOptions
     * @return array{jobId:string,status:string,outputPath?:string,exitCode?:int|null,error?:string,ffmpegArgs:list<string>}
     */
    public static function processAudioRenderJob(array $payload, array $processOptions = []): array
    {
        $ffmpegPath = self::resolveFfmpegPath($processOptions['ffmpegPath'] ?? null);
        $spawn = $processOptions['spawn'] ?? null;
        $output = self::sanitizeAudioPath($payload['outputPath'], 'outputPath');
        $staged = dirname($output).'/.'.basename($output).'.'.self::uuidV4().'.part';
        $opts = $payload['options'] ?? [];
        $format = $payload['format'];
        $merged = [
            'format' => $format,
            'sampleRate' => is_int($opts['sampleRate'] ?? null) || is_float($opts['sampleRate'] ?? null) ? $opts['sampleRate'] : 44100,
            'channels' => is_int($opts['channels'] ?? null) ? $opts['channels'] : 2,
            'bitrate' => is_string($opts['bitrate'] ?? null) ? $opts['bitrate'] : ($format === 'mp3' ? '192k' : null),
            'allowRemoteSources' => ($opts['allowRemoteSources'] ?? false) === true,
        ];
        $command = self::buildFfmpegArgs($payload['session'], $merged, $staged);
        $jobId = $payload['jobId'];

        $current = self::getJob($jobId);
        if ($current !== null && in_array($current['status'] ?? null, ['cancelled', 'completed', 'failed'], true)) {
            return ['jobId' => $jobId, 'status' => (string) $current['status'], 'ffmpegArgs' => $command['args']];
        }
        if (isset(self::$runningAudioJobs[$jobId])) {
            return ['jobId' => $jobId, 'status' => 'processing', 'ffmpegArgs' => $command['args']];
        }

        self::$runningAudioJobs[$jobId] = true;
        try {
            self::updateJob($jobId, [
                'status' => 'processing',
                'startedAt' => new DateTimeImmutable('now', new DateTimeZone('UTC')),
            ]);

            $exitCode = null;
            $error = null;
            try {
                if ($spawn !== null) {
                    $res = $spawn($ffmpegPath, $command['args']);
                    $exitCode = $res['exitCode'] ?? null;
                    $error = $res['error'] ?? null;
                    if ($error === null && $exitCode !== 0 && $exitCode !== null) {
                        $error = "ffmpeg exited with code {$exitCode}";
                    }
                } else {
                    [$exitCode, $error] = self::spawnFfmpeg($ffmpegPath, $command['args']);
                }
            } catch (Throwable $err) {
                $error = self::describeSpawnFailure($err, $ffmpegPath);
            }

            if ((self::getJob($jobId)['status'] ?? null) === 'cancelled') {
                return ['jobId' => $jobId, 'status' => 'cancelled', 'exitCode' => $exitCode, 'ffmpegArgs' => $command['args']];
            }

            if ($error === null) {
                if (! @rename($staged, $output)) {
                    $error = 'Unable to publish the rendered audio file.';
                }
            }

            $finishedAt = new DateTimeImmutable('now', new DateTimeZone('UTC'));
            if ($error !== null) {
                self::updateJob($jobId, ['status' => 'failed', 'error' => $error, 'finishedAt' => $finishedAt]);

                return [
                    'jobId' => $jobId,
                    'status' => 'failed',
                    'exitCode' => $exitCode,
                    'error' => $error,
                    'ffmpegArgs' => $command['args'],
                ];
            }

            self::updateJob($jobId, ['status' => 'completed', 'finishedAt' => $finishedAt]);

            return [
                'jobId' => $jobId,
                'status' => 'completed',
                'outputPath' => $output,
                'exitCode' => $exitCode,
                'ffmpegArgs' => $command['args'],
            ];
        } finally {
            unset(self::$runningAudioJobs[$jobId]);
            if (is_file($staged)) {
                @unlink($staged);
            }
        }
    }

    /**
     * @param  array{
     *   queueName?:string,
     *   ffmpegPath?:string,
     *   spawn?:callable(string,list<string>):array{exitCode?:int|null,error?:string|null},
     *   timeoutMs?:int,
     *   onJobComplete?:callable(array<string,mixed>):void
     * }  $options
     */
    public static function startAudioRenderWorker(array $options = [], ?Bonds $bonds = null): callable
    {
        $queueName = $options['queueName'] ?? self::DEFAULT_AUDIO_RENDER_QUEUE;
        $timeoutMs = $options['timeoutMs'] ?? 600_000;
        $onComplete = $options['onJobComplete'] ?? null;
        $queue = new Queue($bonds ?? new Bonds);

        return $queue->subscribe($queueName, static function (ReceivedMessage $message) use ($options, $timeoutMs, $onComplete): void {
            /** @var array<string,mixed> $body */
            $body = is_array($message->body) ? $message->body : [];
            $jobId = is_string($body['jobId'] ?? null) && $body['jobId'] !== '' ? $body['jobId'] : $message->id;
            $payload = [
                'jobId' => $jobId,
                'session' => is_array($body['session'] ?? null) ? $body['session'] : [],
                'options' => is_array($body['options'] ?? null) ? $body['options'] : [],
                'outputPath' => is_string($body['outputPath'] ?? null) ? $body['outputPath'] : '',
                'format' => is_string($body['format'] ?? null) ? $body['format'] : 'mp3',
            ];
            $procOpts = ['timeoutMs' => $timeoutMs];
            if (isset($options['ffmpegPath'])) {
                $procOpts['ffmpegPath'] = $options['ffmpegPath'];
            }
            if (isset($options['spawn'])) {
                $procOpts['spawn'] = $options['spawn'];
            }
            try {
                $result = self::processAudioRenderJob($payload, $procOpts);
                $message->ack();
                if ($onComplete !== null) {
                    $onComplete($result);
                }
            } catch (Throwable $err) {
                $msg = $err->getMessage();
                self::updateJob($jobId, [
                    'status' => 'failed',
                    'error' => $msg,
                    'finishedAt' => new DateTimeImmutable('now', new DateTimeZone('UTC')),
                ]);
                $message->ack();
                if ($onComplete !== null) {
                    $onComplete(['jobId' => $jobId, 'status' => 'failed', 'error' => $msg, 'ffmpegArgs' => []]);
                }
            }
        }, ['visibilityTimeout' => intdiv($timeoutMs, 1000) + 10]);
    }

    /**
     * @param  array{
     *   mediaRoot?:string,
     *   outputDir?:string,
     *   validate?:callable(array<string,mixed>,array<string,mixed>):void
     * }  $routeOptions
     * @return array{
     *   enqueue:Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void,
     *   status:Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void,
     *   cancel:Closure(array{body?:mixed,params?:array<string,string|null>},array{setStatus:callable(int):void,sendJson:callable(mixed):void}):void
     * }
     */
    public static function createAudioRenderRoutes(array $routeOptions, ?Bonds $bonds = null): array
    {
        $mediaRoot = $routeOptions['mediaRoot'] ?? '';
        $outputDir = $routeOptions['outputDir'] ?? '';
        if ($mediaRoot === '') {
            throw new TypeError('createAudioRenderRoutes requires a mediaRoot directory');
        }
        if ($outputDir === '') {
            throw new TypeError('createAudioRenderRoutes requires an outputDir directory');
        }
        $validate = $routeOptions['validate'] ?? null;

        return [
            'enqueue' => static function (array $req, array $res) use ($mediaRoot, $outputDir, $validate, $bonds): void {
                $parsed = self::parseEnqueueBody($req['body'] ?? null, $mediaRoot, $outputDir);
                if (isset($parsed['error'])) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $parsed['error']]);

                    return;
                }
                try {
                    if ($validate !== null) {
                        $validate($parsed['session'], $parsed['options']);
                    }
                    $job = self::renderAudio($parsed['session'], $parsed['options'], $bonds);
                    $res['setStatus'](202);
                    $res['sendJson'](self::serializeJob($job));
                } catch (Throwable $err) {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => $err->getMessage()]);
                }
            },
            'status' => static function (array $req, array $res): void {
                $id = $req['params']['id'] ?? null;
                if (! is_string($id) || $id === '') {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => 'Missing :id parameter']);

                    return;
                }
                $job = self::getRenderStatus($id);
                if ($job === null) {
                    $res['setStatus'](404);
                    $res['sendJson'](['error' => 'Job not found']);

                    return;
                }
                $res['setStatus'](200);
                $res['sendJson'](self::serializeJob($job));
            },
            'cancel' => static function (array $req, array $res): void {
                $id = $req['params']['id'] ?? null;
                if (! is_string($id) || $id === '') {
                    $res['setStatus'](400);
                    $res['sendJson'](['error' => 'Missing :id parameter']);

                    return;
                }
                $cancelled = self::cancelRender($id);
                if (! $cancelled) {
                    $job = self::getRenderStatus($id);
                    if ($job === null) {
                        $res['setStatus'](404);
                        $res['sendJson'](['error' => 'Job not found']);

                        return;
                    }
                    $status = is_string($job['status'] ?? null) ? $job['status'] : '';
                    $res['setStatus'](409);
                    $res['sendJson'](['error' => "Job already {$status}"]);

                    return;
                }
                $job = self::getRenderStatus($id);
                $res['setStatus'](200);
                $res['sendJson']($job !== null ? self::serializeJob($job) : ['id' => $id, 'status' => 'cancelled']);
            },
        ];
    }

    /**
     * @param  array<string,mixed>  $channel
     * @return array{filters:list<string>,outLabel:string,inputCount:int}
     */
    private static function buildChannelFilters(array $channel, string $chId, int $channelInputIndex): array
    {
        $filters = [];
        $clipLabels = [];
        $clips = is_array($channel['clips'] ?? null) ? $channel['clips'] : [];

        foreach (array_values($clips) as $clipIdx => $clip) {
            if (! is_array($clip)) {
                continue;
            }
            $inputIdx = $channelInputIndex + $clipIdx;
            $clipLabel = "c{$chId}_{$clipIdx}";
            $startTime = is_int($clip['startTime'] ?? null) || is_float($clip['startTime'] ?? null) ? (float) $clip['startTime'] : 0.0;
            $duration = is_int($clip['duration'] ?? null) || is_float($clip['duration'] ?? null) ? $clip['duration'] : 0;
            $startMs = max(0, (int) floor($startTime * 1000.0 + 0.5));
            $durationS = $duration < 0 ? 0 : $duration;

            $parts = [];
            $sourceOffset = $clip['sourceOffset'] ?? null;
            if ((is_int($sourceOffset) || is_float($sourceOffset)) && $sourceOffset > 0) {
                $parts[] = 'atrim=start='.self::escapeFilterValue($sourceOffset);
            }
            $parts[] = 'atrim=duration='.self::escapeFilterValue($durationS);
            $parts[] = 'asetpts=PTS-STARTPTS';
            if ($startMs > 0) {
                $parts[] = "adelay={$startMs}|{$startMs}";
            }
            $filters[] = "[{$inputIdx}:a]".implode(',', $parts)."[{$clipLabel}]";
            $clipLabels[] = "[{$clipLabel}]";
        }

        $channelMixedLabel = "ch{$chId}_mixed";
        $inputCount = count($clips);
        if ($clipLabels === []) {
            return ['filters' => $filters, 'outLabel' => '', 'inputCount' => $inputCount];
        }
        if (count($clipLabels) === 1) {
            $filters[] = $clipLabels[0]."anull[{$channelMixedLabel}]";
        } else {
            $cnt = count($clipLabels);
            $filters[] = implode('', $clipLabels)."amix=inputs={$cnt}:duration=longest:dropout_transition=0[{$channelMixedLabel}]";
        }

        $postFilters = [];
        $vol = $channel['volume'] ?? null;
        if ((is_int($vol) || is_float($vol)) && (float) $vol !== 1.0) {
            $postFilters[] = 'volume='.self::escapeFilterValue($vol);
        }
        $pan = $channel['pan'] ?? null;
        if ((is_int($pan) || is_float($pan)) && (float) $pan !== 0.0) {
            $left = max(0.0, 1.0 - (float) $pan);
            $right = max(0.0, 1.0 + (float) $pan);
            $postFilters[] = 'pan=stereo|c0='.self::escapeFilterValue(number_format($left, 4, '.', ''))
                .'*c0|c1='.self::escapeFilterValue(number_format($right, 4, '.', '')).'*c1';
        }
        $effects = is_array($channel['effects'] ?? null) ? $channel['effects'] : [];
        foreach ($effects as $effect) {
            if (! is_array($effect)) {
                continue;
            }
            $fragment = self::effectToFilter($effect);
            if ($fragment !== null) {
                $postFilters[] = $fragment;
            }
        }

        if ($postFilters === []) {
            return ['filters' => $filters, 'outLabel' => $channelMixedLabel, 'inputCount' => $inputCount];
        }

        $finalLabel = "ch{$chId}_out";
        $filters[] = "[{$channelMixedLabel}]".implode(',', $postFilters)."[{$finalLabel}]";

        return ['filters' => $filters, 'outLabel' => $finalLabel, 'inputCount' => $inputCount];
    }

    /** @param array<string,mixed> $effect */
    private static function effectToFilter(array $effect): ?string
    {
        $kind = is_string($effect['kind'] ?? null) ? $effect['kind'] : '';
        $params = is_array($effect['params'] ?? null) ? $effect['params'] : [];

        return match ($kind) {
            'gain' => isset($params['gain']) || isset($params['value'])
                ? 'volume='.self::escapeFilterValue(self::asFilterScalar($params['gain'] ?? $params['value']))
                : null,
            'lowpass' => 'lowpass=f='.self::escapeFilterValue(self::asFilterScalar($params['frequency'] ?? $params['f'] ?? 1000)),
            'highpass' => 'highpass=f='.self::escapeFilterValue(self::asFilterScalar($params['frequency'] ?? $params['f'] ?? 1000)),
            'reverb' => 'aecho=0.8:0.9:'.self::escapeFilterValue(self::asFilterScalar($params['delays'] ?? '60'))
                .':'.self::escapeFilterValue(self::asFilterScalar($params['decays'] ?? '0.4')),
            default => null,
        };
    }

    private static function asFilterScalar(mixed $v): int|float|string
    {
        return is_int($v) || is_float($v) || is_string($v) ? $v : '';
    }

    private static function escapeFilterValue(int|float|string $value): string
    {
        if (is_int($value) || is_float($value)) {
            if (! is_finite((float) $value)) {
                throw new RuntimeException("Filter value must be finite, received {$value}");
            }

            return (string) $value;
        }
        if (preg_match('/^[A-Za-z0-9._+-]+$/', $value) !== 1) {
            throw new RuntimeException("Filter value must match /^[A-Za-z0-9._+-]+$/, received \"{$value}\"");
        }

        return $value;
    }

    /** @param array<string,mixed> $session */
    private static function validateSession(array $session): void
    {
        if (! isset($session['channels']) || ! is_array($session['channels']) || ! array_is_list($session['channels'])) {
            throw new RuntimeException('session.channels must be an array');
        }
        $dur = $session['duration'] ?? null;
        if (! (is_int($dur) || is_float($dur)) || ! is_finite((float) $dur) || $dur < 0) {
            throw new RuntimeException('session.duration must be a non-negative finite number');
        }
        foreach ($session['channels'] as $channel) {
            if (! is_array($channel) || ! is_string($channel['id'] ?? null) || $channel['id'] === '') {
                throw new RuntimeException('every channel requires a non-empty string id');
            }
            $chId = self::assertSafeChannelId($channel['id']);
            if (! isset($channel['clips']) || ! is_array($channel['clips']) || ! array_is_list($channel['clips'])) {
                throw new RuntimeException("channel {$chId}: clips must be an array");
            }
            foreach ($channel['clips'] as $clip) {
                if (! is_array($clip)) {
                    throw new RuntimeException("channel {$chId} clip audioUrl: must be a non-empty string");
                }
                self::sanitizeAudioPath($clip['audioUrl'] ?? null, "channel {$chId} clip audioUrl");
                $st = $clip['startTime'] ?? null;
                if (! (is_int($st) || is_float($st)) || ! is_finite((float) $st) || $st < 0) {
                    throw new RuntimeException("channel {$chId}: clip.startTime must be non-negative finite");
                }
                $cd = $clip['duration'] ?? null;
                if (! (is_int($cd) || is_float($cd)) || ! is_finite((float) $cd) || $cd < 0) {
                    throw new RuntimeException("channel {$chId}: clip.duration must be non-negative finite");
                }
            }
        }
    }

    /**
     * @param  list<string>  $args
     * @return array{0:int|null,1:string|null}
     */
    private static function spawnFfmpeg(string $ffmpegPath, array $args): array
    {
        $cmd = array_merge([$ffmpegPath], $args);
        $descriptors = [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['pipe', 'w']];
        $proc = @proc_open($cmd, $descriptors, $pipes);
        if (! is_resource($proc)) {
            return [null, self::describeSpawnFailure(['code' => 'ENOENT', 'message' => 'spawn ENOENT'], $ffmpegPath)];
        }
        if (isset($pipes[2])) {
            stream_get_contents($pipes[2]);
            fclose($pipes[2]);
        }
        $code = proc_close($proc);
        if ($code === 127) {
            return [$code, self::describeSpawnFailure(['code' => 'ENOENT', 'message' => 'ENOENT'], $ffmpegPath)];
        }

        return $code === 0 ? [0, null] : [$code, "ffmpeg exited with code {$code}"];
    }

    /** @return array{error:string}|array{session:array<string,mixed>,options:array<string,mixed>} */
    private static function parseEnqueueBody(mixed $body, string $mediaRoot, string $outputDir): array
    {
        if (! self::isPlainObject($body)) {
            return ['error' => 'Request body must be a JSON object'];
        }
        $session = $body['session'] ?? null;
        if (! self::isPlainObject($session)) {
            return ['error' => 'Request body must include `session` (an AudioSession object)'];
        }
        if (! isset($session['channels']) || ! is_array($session['channels']) || ! array_is_list($session['channels'])) {
            return ['error' => 'session.channels must be an array'];
        }
        $rawOptions = $body['options'] ?? [];
        if (! self::isPlainObject($rawOptions)) {
            return ['error' => '`options` must be an object'];
        }
        try {
            $format = array_key_exists('format', $rawOptions) && $rawOptions['format'] !== null
                ? self::assertAllowedAudioFormat($rawOptions['format'])
                : 'mp3';
            $options = ['format' => $format, 'outputPath' => self::createOutputPath($outputDir, $format)];
            $sr = $rawOptions['sampleRate'] ?? null;
            $ch = $rawOptions['channels'] ?? null;
            $br = $rawOptions['bitrate'] ?? null;
            if (
                ($sr !== null && ! self::isFiniteNum($sr))
                || ($ch !== null && ! self::isFiniteNum($ch))
                || ($br !== null && ! is_string($br))
            ) {
                return ['error' => 'options has an invalid sampleRate, channels or bitrate'];
            }
            if ($sr !== null) {
                $options['sampleRate'] = $sr;
            }
            if ($ch !== null) {
                $options['channels'] = $ch;
            }
            if ($br !== null) {
                $options['bitrate'] = $br;
            }

            if (
                ! self::isFiniteNum($session['duration'] ?? null)
                || (isset($session['masterVolume']) && ! self::isFiniteNum($session['masterVolume']))
            ) {
                return ['error' => 'session has an invalid duration, masterVolume, channel or clip'];
            }
            foreach ($session['channels'] as $channel) {
                if (! self::isChannel($channel)) {
                    return ['error' => 'session has an invalid duration, masterVolume, channel or clip'];
                }
            }

            $confinedChannels = [];
            foreach ($session['channels'] as $channel) {
                /** @var array<string,mixed> $channel */
                $chId = is_string($channel['id']) ? $channel['id'] : '';
                $confinedClips = [];
                /** @var list<array<string,mixed>> $clips */
                $clips = $channel['clips'];
                foreach ($clips as $clip) {
                    $clip['audioUrl'] = self::resolveMediaSource($clip['audioUrl'], $mediaRoot, "channel {$chId} clip audioUrl");
                    $confinedClips[] = $clip;
                }
                $channel['clips'] = $confinedClips;
                $confinedChannels[] = $channel;
            }
            $session['channels'] = $confinedChannels;

            return ['session' => $session, 'options' => $options];
        } catch (Throwable $err) {
            return ['error' => $err->getMessage()];
        }
    }

    /** @phpstan-assert-if-true array<string,mixed> $value */
    private static function isPlainObject(mixed $value): bool
    {
        return is_array($value) && ($value === [] || ! array_is_list($value));
    }

    private static function isFiniteNum(mixed $v): bool
    {
        return (is_int($v) || is_float($v)) && is_finite((float) $v);
    }

    private static function isChannel(mixed $value): bool
    {
        if (
            ! self::isPlainObject($value)
            || ! is_string($value['id'] ?? null)
            || ! isset($value['clips'])
            || ! is_array($value['clips'])
            || ! array_is_list($value['clips'])
            || (isset($value['label']) && ! is_string($value['label']))
            || (isset($value['volume']) && ! self::isFiniteNum($value['volume']))
            || (isset($value['pan']) && ! self::isFiniteNum($value['pan']))
            || (array_key_exists('muted', $value) && $value['muted'] !== null && ! is_bool($value['muted']))
        ) {
            return false;
        }
        foreach ($value['clips'] as $clip) {
            if (
                ! self::isPlainObject($clip)
                || ! is_string($clip['audioUrl'] ?? null)
                || ! self::isFiniteNum($clip['startTime'] ?? null)
                || ! self::isFiniteNum($clip['duration'] ?? null)
                || (isset($clip['sourceOffset']) && ! self::isFiniteNum($clip['sourceOffset']))
                || (isset($clip['id']) && ! is_string($clip['id']))
            ) {
                return false;
            }
        }
        if (array_key_exists('effects', $value) && $value['effects'] !== null) {
            if (! is_array($value['effects']) || ! array_is_list($value['effects'])) {
                return false;
            }
            foreach ($value['effects'] as $effect) {
                if (! self::isPlainObject($effect) || ! is_string($effect['kind'] ?? null)) {
                    return false;
                }
                if (array_key_exists('params', $effect) && $effect['params'] !== null) {
                    if (! self::isPlainObject($effect['params'])) {
                        return false;
                    }
                    foreach ($effect['params'] as $p) {
                        if (! self::isFiniteNum($p) && ! is_string($p)) {
                            return false;
                        }
                    }
                }
            }
        }

        return true;
    }

    /**
     * @param  array<string,mixed>  $job
     * @return array<string,mixed>
     */
    private static function serializeJob(array $job): array
    {
        $fmtDate = static fn (mixed $d): ?string => $d instanceof DateTimeImmutable
            ? $d->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z')
            : (is_string($d) ? $d : null);

        $out = [
            'id' => $job['id'],
            'status' => $job['status'],
            'queueName' => $job['queueName'],
            'outputPath' => $job['outputPath'],
            'format' => $job['format'],
            'options' => $job['options'],
            'enqueuedAt' => $fmtDate($job['enqueuedAt'] ?? null),
        ];
        if (($s = $fmtDate($job['startedAt'] ?? null)) !== null) {
            $out['startedAt'] = $s;
        }
        if (($f = $fmtDate($job['finishedAt'] ?? null)) !== null) {
            $out['finishedAt'] = $f;
        }
        if (isset($job['error']) && is_string($job['error'])) {
            $out['error'] = $job['error'];
        }

        return $out;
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
