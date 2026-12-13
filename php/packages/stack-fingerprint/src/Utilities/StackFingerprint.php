<?php

declare(strict_types=1);

namespace Molecule\Utilities;

final class StackFingerprint
{
    /** @return list<array<string,mixed>> */
    public static function parseStackFrames(?string $stack): array
    {
        $frames = [];
        $lines = array_values(array_filter(array_map('trim', explode("\n", $stack ?? '')), static fn (string $line) => $line !== ''));
        foreach ($lines as $i => $raw) {
            if ($i === 0 && ! str_contains($raw, '@') && ! preg_match('/^at\b/', $raw)) {
                continue;
            }
            $isEval = false;
            $isNative = false;
            $function = '<anonymous>';
            if ($raw === 'at <anonymous>') {
                $file = '';
            } elseif (str_starts_with($raw, 'at ') && preg_match('/^at\s+(?:(.+?)\s+\()?(.*?)\)?$/', $raw, $m)) {
                $function = trim($m[1]) ?: '<anonymous>';
                $file = (string) preg_replace('/^\(/', '', trim($m[2]));
                $isEval = $function === 'eval' || preg_match('/\beval at\b/', $file) === 1;
                if ($isEval && preg_match('/eval at .+?, (.+)$/', $file, $eval)) {
                    $file = $eval[1];
                }
                $function = (string) preg_replace('/\s+\[as\s+[^\]]+\]\s*$/', '', $function);
                if ($file === '' && str_contains($function, ':')) {
                    $file = $function;
                    $function = '<anonymous>';
                }
                if (str_ends_with($function, '.<anonymous>')) {
                    $function = '<anonymous>';
                }
                $isNative = str_contains($raw, '(native)');
            } elseif (preg_match('/^(.*?)@(.+?)$/', $raw, $m)) {
                $function = trim($m[1]) ?: '<anonymous>';
                $file = trim($m[2]);
                if (preg_match('/>\s*(?:eval|Function)(?:\s+|:)(.+)$/', $file, $eval)) {
                    $file = $eval[1];
                    $isEval = true;
                }
            } else {
                $frames[] = ['function' => '<unknown>', 'file' => $raw, 'isEval' => false, 'isNative' => false, 'raw' => $raw];

                continue;
            }
            $location = [];
            if (preg_match('/^(.*?):(\d+)(?::(\d+))?$/', trim($file), $loc)) {
                $file = $loc[1];
                $location['line'] = (int) $loc[2];
                if (isset($loc[3])) {
                    $location['column'] = (int) $loc[3];
                }
            }
            $isNative = $isNative || str_starts_with($file, 'node:') || $file === 'native';
            $frames[] = compact('function', 'file') + $location + compact('isEval', 'isNative', 'raw');
        }

        return $frames;
    }

    /** @param array<string,mixed> $frame
     * @param array<string,mixed> $options
     * @return array{function:string,file:string} */
    public static function normalizeFrame(array $frame, array $options = []): array
    {
        if ($frame['isEval']) {
            return ['function' => '<eval>', 'file' => '<eval>'];
        }
        $function = preg_replace(['/\s+\[as\s+[^\]]+\]\s*$/', '/^(?:Object|Module)\.(?=\S)/'], '', trim($frame['function'])) ?: '<anonymous>';
        $file = $function === '<unknown>' ? $frame['raw'] : $frame['file'];
        $file = str_replace('\\', '/', (string) preg_replace('#^file://#', '', $file));
        $file = (string) preg_replace(['#^[a-zA-Z]:/#', '#^/(?:private/)?var/folders/[^/]+/[^/]+/T/#'], ['/', '/tmp/'], $file);
        foreach (['/node_modules/', '/src/', '/dist/', '/lib/', '/build/', '/app/'] as $marker) {
            $pos = strrpos($file, $marker);
            if ($pos !== false) {
                $file = substr($file, $pos + 1);
                break;
            }
        }
        $file = (string) preg_replace(['/\.[a-f0-9]{6,32}(\.[a-z]+)$/i', '/-[a-f0-9]{6,32}(\.[a-z]+)$/i', '/\?.*$/', '#(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/#i'], ['$1', '$1', '', '$1/'], $file);
        foreach ($options['pathNormalizers'] ?? [] as $normalize) {
            $file = $normalize($file);
        }

        return compact('function', 'file');
    }

    /** @param array<string,mixed> $input
     * @param array<string,mixed> $options */
    public static function fingerprintError(array $input, array $options = []): string
    {
        $parts = [];
        $type = $input['type'] ?? '';
        $message = $input['message'] ?? '';
        if (($options['includeType'] ?? true) && $type !== '') {
            $parts[] = "type:$type";
        }
        if (($options['includeMessage'] ?? false) && $message !== '') {
            $parts[] = "message:$message";
        }
        $frames = array_slice(self::parseStackFrames($input['stack'] ?? null), 0, $options['topFrames'] ?? 5);
        if (! $frames) {
            $parts[] = "bare:$type:$message";
        }
        foreach ($frames as $frame) {
            $n = self::normalizeFrame($frame, $options);
            $parts[] = "frame:{$n['function']}|{$n['file']}";
        }

        return sha1(implode("\n", $parts));
    }

    /** @param iterable<array<string,mixed>> $errors
     * @param array<string,mixed> $options
     * @return list<array{fingerprint:string,count:int,sampleError:array<string,mixed>}> */
    public static function groupErrors(iterable $errors, array $options = []): array
    {
        $groups = [];
        foreach ($errors as $error) {
            $fingerprint = self::fingerprintError($error, $options);
            $groups[$fingerprint] ??= ['fingerprint' => $fingerprint, 'count' => 0, 'sampleError' => $error];
            $groups[$fingerprint]['count']++;
        }
        usort($groups, static fn ($a, $b) => $b['count'] <=> $a['count']);

        return $groups;
    }
}
