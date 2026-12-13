<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;
use Symfony\Component\Process\Process;

/**
 * HLS StreamingProvider matching `@molecule/api-media-streaming-hls`.
 */
final class HlsStreaming
{
    private static int $streamCounter = 0;

    private readonly string $ffmpegPath;

    private readonly string $outputBasePath;

    private readonly int $defaultSegmentDuration;

    private readonly int $hlsVersion;

    /** @var callable(list<string>):void */
    private readonly mixed $exec;

    /** @var array<string,string> */
    private array $segmentStore = [];

    /**
     * @param  array{ffmpegPath?:string,outputBasePath?:string,segmentDuration?:int,hlsVersion?:int}  $config
     * @param  callable(list<string>):void|null  $exec
     */
    public function __construct(array $config = [], ?callable $exec = null)
    {
        $this->ffmpegPath = $config['ffmpegPath'] ?? 'ffmpeg';
        $this->outputBasePath = $config['outputBasePath'] ?? sys_get_temp_dir();
        $this->defaultSegmentDuration = $config['segmentDuration'] ?? 6;
        $this->hlsVersion = $config['hlsVersion'] ?? 3;
        $this->exec = $exec ?? static function (array $argv): void {
            $proc = new Process($argv);
            $proc->mustRun();
        };
    }

    /**
     * @param  list<array{index:int,duration:int|float,uri:string}>  $segments
     * @param  array{version?:int,targetDuration?:int,playlistType?:string,mediaSequence?:int}  $options
     */
    public static function generateMediaPlaylist(array $segments, array $options = []): string
    {
        $version = $options['version'] ?? 3;
        $maxDur = 0.0;
        foreach ($segments as $s) {
            if ($s['duration'] > $maxDur) {
                $maxDur = (float) $s['duration'];
            }
        }
        $targetDuration = $options['targetDuration'] ?? (int) ceil($maxDur);
        $mediaSequence = $options['mediaSequence'] ?? 0;
        $playlistType = strtoupper($options['playlistType'] ?? 'vod');

        $lines = [
            '#EXTM3U',
            "#EXT-X-VERSION:{$version}",
            "#EXT-X-TARGETDURATION:{$targetDuration}",
            "#EXT-X-MEDIA-SEQUENCE:{$mediaSequence}",
            "#EXT-X-PLAYLIST-TYPE:{$playlistType}",
        ];
        foreach ($segments as $segment) {
            $lines[] = sprintf('#EXTINF:%.6f,', (float) $segment['duration']);
            $lines[] = $segment['uri'];
        }
        $lines[] = '#EXT-X-ENDLIST';
        $lines[] = '';

        return implode("\n", $lines);
    }

    /**
     * @param  list<array{profile:string,uri:string,width:int,height:int,bitrate:int}>  $variants
     */
    public static function generateMasterPlaylist(array $variants): string
    {
        $lines = ['#EXTM3U'];
        foreach ($variants as $v) {
            $lines[] = sprintf(
                '#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d,NAME="%s"',
                $v['bitrate'],
                $v['width'],
                $v['height'],
                $v['profile'],
            );
            $lines[] = $v['uri'];
        }
        $lines[] = '';

        return implode("\n", $lines);
    }

    public static function assertSafePathComponent(string $value, string $label): string
    {
        if (
            $value === ''
            || $value === '.'
            || $value === '..'
            || str_contains($value, "\0")
            || ! preg_match('/^[A-Za-z0-9._-]+$/', $value)
        ) {
            throw new RuntimeException(
                "Invalid {$label}: must be a non-empty path component matching [A-Za-z0-9._-] (got ".json_encode($value, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR).')',
            );
        }

        return $value;
    }

    public static function assertSegmentIndex(int $index): int
    {
        if ($index < 0) {
            throw new RuntimeException(
                'Invalid segment index: must be a non-negative integer (got '.json_encode($index, JSON_THROW_ON_ERROR).')',
            );
        }

        return $index;
    }

    public static function resolveWithinBase(string $base, string ...$parts): string
    {
        $resolvedBase = self::normalizePath($base);
        $joined = $resolvedBase;
        foreach ($parts as $part) {
            if (str_starts_with($part, '/')) {
                $joined = $part;
            } else {
                $joined = rtrim($joined, '/').'/'.$part;
            }
        }
        $resolved = self::normalizePath($joined);
        if ($resolved !== $resolvedBase && ! str_starts_with($resolved, rtrim($resolvedBase, '/').'/')) {
            throw new RuntimeException(
                'Resolved path escapes the output directory: '.json_encode($resolved, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR),
            );
        }

        return $resolved;
    }

    /**
     * @param  string|array{buffer:string}  $input  Local absolute file path string, or `['buffer' => $rawBytes]`
     * @param  array{segmentDuration?:int,outputPath?:string}|null  $options
     * @return array{id:string,protocol:string,manifestUri:string,duration:int,segments:list<array{index:int,duration:int,uri:string}>}
     */
    public function createStream(string|array $input, ?array $options = null): array
    {
        $streamId = self::generateStreamId();
        $segmentDuration = $options['segmentDuration'] ?? $this->defaultSegmentDuration;
        $base = rtrim($options['outputPath'] ?? $this->outputBasePath, '/');
        $outputDir = $base.'/'.$streamId;
        if (! is_dir($outputDir) && ! mkdir($outputDir, 0755, true) && ! is_dir($outputDir)) {
            throw new RuntimeException("Failed to create stream output directory: {$outputDir}");
        }

        $inputPath = $this->prepareInput($input, $outputDir);

        ($this->exec)([
            $this->ffmpegPath,
            '-protocol_whitelist',
            'file,crypto',
            '-i',
            $inputPath,
            '-codec',
            'copy',
            '-start_number',
            '0',
            '-hls_time',
            (string) $segmentDuration,
            '-hls_list_size',
            '0',
            '-hls_segment_filename',
            $outputDir.'/seg-%03d.ts',
            '-f',
            'hls',
            $outputDir.'/index.m3u8',
        ]);

        $segments = self::parseSegments($outputDir, "/{$streamId}", $segmentDuration);
        foreach ($segments as $segment) {
            $fileName = basename($segment['uri']);
            $data = (string) file_get_contents($outputDir.'/'.$fileName);
            $this->segmentStore["{$streamId}:{$segment['index']}"] = $data;
        }
        $duration = array_sum(array_column($segments, 'duration'));

        return [
            'id' => $streamId,
            'protocol' => 'hls',
            'manifestUri' => "/{$streamId}/index.m3u8",
            'duration' => $duration,
            'segments' => $segments,
        ];
    }

    /**
     * @param  string|array{buffer:string}  $input
     * @param  list<array{name:string,width:int,height:int,videoBitrate:int,audioBitrate:int,codec?:string}>  $profiles
     * @return array{id:string,masterManifestUri:string,variants:list<array{profile:string,uri:string,width:int,height:int,bitrate:int}>}
     */
    public function transcode(string|array $input, array $profiles): array
    {
        $streamId = self::generateStreamId();
        $outputDir = rtrim($this->outputBasePath, '/').'/'.$streamId;
        if (! is_dir($outputDir) && ! mkdir($outputDir, 0755, true) && ! is_dir($outputDir)) {
            throw new RuntimeException("Failed to create transcode directory: {$outputDir}");
        }
        $inputPath = $this->prepareInput($input, $outputDir);
        $variants = [];

        foreach ($profiles as $profile) {
            self::assertSafePathComponent($profile['name'], 'profile name');
            $profileDir = self::resolveWithinBase($outputDir, $profile['name']);
            if (! is_dir($profileDir) && ! mkdir($profileDir, 0755, true) && ! is_dir($profileDir)) {
                throw new RuntimeException("Failed to create profile directory: {$profileDir}");
            }
            $codec = $profile['codec'] ?? 'h264';
            ($this->exec)([
                $this->ffmpegPath,
                '-protocol_whitelist',
                'file,crypto',
                '-i',
                $inputPath,
                '-c:v',
                $codec === 'h264' ? 'libx264' : $codec,
                '-b:v',
                (string) $profile['videoBitrate'],
                '-c:a',
                'aac',
                '-b:a',
                (string) $profile['audioBitrate'],
                '-vf',
                "scale={$profile['width']}:{$profile['height']}",
                '-start_number',
                '0',
                '-hls_time',
                (string) $this->defaultSegmentDuration,
                '-hls_list_size',
                '0',
                '-hls_segment_filename',
                $profileDir.'/seg-%03d.ts',
                '-f',
                'hls',
                $profileDir.'/index.m3u8',
            ]);
            $variants[] = [
                'profile' => $profile['name'],
                'uri' => "/{$streamId}/{$profile['name']}/index.m3u8",
                'width' => $profile['width'],
                'height' => $profile['height'],
                'bitrate' => $profile['videoBitrate'],
            ];
        }

        $masterPlaylist = self::generateMasterPlaylist($variants);
        file_put_contents($outputDir.'/master.m3u8', $masterPlaylist);

        return [
            'id' => $streamId,
            'masterManifestUri' => "/{$streamId}/master.m3u8",
            'variants' => $variants,
        ];
    }

    /**
     * @param  list<array{index:int,duration:int|float,uri:string}>  $segments
     * @param  array{segmentDuration?:int}|null  $options
     */
    public function generateManifest(array $segments, ?array $options = null): string
    {
        return self::generateMediaPlaylist($segments, [
            'version' => $this->hlsVersion,
            'targetDuration' => $options['segmentDuration'] ?? $this->defaultSegmentDuration,
        ]);
    }

    public function getSegment(string $streamId, int $segmentIndex): string
    {
        self::assertSafePathComponent($streamId, 'stream id');
        self::assertSegmentIndex($segmentIndex);

        $key = "{$streamId}:{$segmentIndex}";
        if (isset($this->segmentStore[$key])) {
            return $this->segmentStore[$key];
        }
        $segmentPath = self::resolveWithinBase(
            $this->outputBasePath,
            $streamId,
            sprintf('seg-%03d.ts', $segmentIndex),
        );
        if (! is_file($segmentPath)) {
            throw new RuntimeException("Segment not found: {$segmentPath}");
        }

        return (string) file_get_contents($segmentPath);
    }

    /** @param string|array{buffer:string} $input */
    private function prepareInput(string|array $input, string $dir): string
    {
        if (is_array($input)) {
            $inputPath = $dir.'/input.tmp';
            file_put_contents($inputPath, $input['buffer']);

            return $inputPath;
        }

        return self::assertLocalInputPath($input);
    }

    private static function assertLocalInputPath(string $inputPath): string
    {
        if (str_contains($inputPath, '://') || preg_match('/^[a-z][a-z0-9+.-]*:/i', $inputPath) || ! str_starts_with($inputPath, '/')) {
            throw new RuntimeException(
                'Invalid media input: string inputs must be local absolute file paths (got '.json_encode($inputPath, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR).'). '.
                'Fetch remote media yourself (with an SSRF guard) and pass a Buffer instead — ffmpeg URLs are rejected to prevent server-side request forgery.',
            );
        }

        return $inputPath;
    }

    private static function generateStreamId(): string
    {
        self::$streamCounter++;

        return 'hls-'.(int) floor(microtime(true) * 1000).'-'.self::$streamCounter;
    }

    /** @return list<array{index:int,duration:int,uri:string}> */
    private static function parseSegments(string $dir, string $baseUri, int $segmentDuration): array
    {
        $entries = scandir($dir) ?: [];
        $ts = array_values(array_filter($entries, static fn (string $f): bool => str_ends_with($f, '.ts')));
        sort($ts);
        $segments = [];
        foreach ($ts as $idx => $file) {
            $segments[] = [
                'index' => $idx,
                'duration' => $segmentDuration,
                'uri' => "{$baseUri}/{$file}",
            ];
        }

        return $segments;
    }

    private static function normalizePath(string $path): string
    {
        $isAbs = str_starts_with($path, '/');
        $parts = [];
        foreach (explode('/', $path) as $seg) {
            if ($seg === '' || $seg === '.') {
                continue;
            }
            if ($seg === '..') {
                if ($parts !== [] && end($parts) !== '..') {
                    array_pop($parts);
                } elseif (! $isAbs) {
                    $parts[] = '..';
                }
            } else {
                $parts[] = $seg;
            }
        }

        return ($isAbs ? '/' : '').implode('/', $parts);
    }
}
