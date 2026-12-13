<?php

declare(strict_types=1);

namespace Molecule\Core;

use RuntimeException;

final class PcmAudio
{
    public const int TARGET_SAMPLE_RATE = 16000;

    public static function isWav(string $bytes): bool
    {
        return strlen($bytes) >= 12 && substr($bytes, 0, 4) === 'RIFF' && substr($bytes, 8, 4) === 'WAVE';
    }

    /**
     * @return array{sampleRate:int,channels:int,samples:list<int>}
     */
    public static function decodeWav16(string $bytes): array
    {
        if (! self::isWav($bytes)) {
            throw new RuntimeException('Audio is not a WAV file. This speech server accepts 16-bit PCM WAV only — convert m4a/webm/mp3 to WAV (e.g. with ffmpeg) before transcribing.');
        }
        $len = strlen($bytes);
        $offset = 12;
        $format = 0;
        $channels = 0;
        $sampleRate = 0;
        $bitsPerSample = 0;
        $data = null;
        while ($offset + 8 <= $len) {
            $id = substr($bytes, $offset, 4);
            $uSize = unpack('V', substr($bytes, $offset + 4, 4));
            $size = $uSize !== false ? (int) $uSize[1] : 0;
            $body = $offset + 8;
            if ($id === 'fmt ' && $body + 16 <= $len) {
                $hdr = unpack('vfmt/vch/Vrate/VbyteRate/vblockAlign/vbits', substr($bytes, $body, 16));
                if ($hdr !== false) {
                    $format = (int) $hdr['fmt'];
                    $channels = (int) $hdr['ch'];
                    $sampleRate = (int) $hdr['rate'];
                    $bitsPerSample = (int) $hdr['bits'];
                }
            } elseif ($id === 'data') {
                $data = substr($bytes, $body, min($size, $len - $body));
            }
            $offset = $body + $size + ($size % 2);
        }
        if (($format !== 1 && $format !== 0xFFFE) || $bitsPerSample !== 16 || $channels < 1 || $data === null) {
            throw new RuntimeException("Unsupported WAV encoding (format {$format}, {$bitsPerSample}-bit, {$channels} channel(s)). Only 16-bit PCM WAV is supported.");
        }
        $frames = intdiv(strlen($data), 2 * $channels);
        $samples = [];
        for ($frame = 0; $frame < $frames; $frame++) {
            $sum = 0;
            for ($ch = 0; $ch < $channels; $ch++) {
                $off = ($frame * $channels + $ch) * 2;
                $u = unpack('v', substr($data, $off, 2));
                $v = $u !== false ? (int) $u[1] : 0;
                if ($v >= 0x8000) {
                    $v -= 0x10000;
                }
                $sum += $v;
            }
            $samples[] = (int) round($sum / $channels);
        }

        return ['sampleRate' => $sampleRate, 'channels' => $channels, 'samples' => $samples];
    }

    /**
     * @param  list<int>  $samples
     * @return list<int>
     */
    public static function resample16(array $samples, int $fromRate, int $toRate): array
    {
        if ($fromRate <= 0 || $toRate <= 0) {
            throw new RuntimeException("Invalid sample rate: {$fromRate} -> {$toRate}");
        }
        if ($fromRate === $toRate) {
            return $samples;
        }
        $step = $fromRate / $toRate;
        $count = count($samples);
        $out = [];
        $pos = 0.0;
        while (true) {
            $idx = (int) floor($pos);
            if ($idx + 1 >= $count) {
                break;
            }
            $frac = $pos - $idx;
            $out[] = (int) round($samples[$idx] * (1.0 - $frac) + $samples[$idx + 1] * $frac);
            $pos += $step;
        }
        while ($count > 0 && $pos <= $count - 1) {
            $out[] = $samples[(int) floor($pos)];
            $pos += $step;
        }

        return $out;
    }

    /** @param list<int> $samples */
    public static function samplesToBytes(array $samples): string
    {
        $out = '';
        foreach ($samples as $s) {
            $clamped = max(-32768, min(32767, $s));
            $out .= pack('v', $clamped < 0 ? $clamped + 0x10000 : $clamped);
        }

        return $out;
    }

    /** @param list<int> $samples */
    public static function encodeWav16(array $samples, int $sampleRate): string
    {
        $pcm = self::samplesToBytes($samples);
        $dataLen = strlen($pcm);

        return 'RIFF'
            .pack('V', 36 + $dataLen)
            .'WAVEfmt '
            .pack('VvvVVvv', 16, 1, 1, $sampleRate, $sampleRate * 2, 2, 16)
            .'data'
            .pack('V', $dataLen)
            .$pcm;
    }

    public static function toTargetWav(string $wavBytes): string
    {
        $decoded = self::decodeWav16($wavBytes);
        $resampled = self::resample16($decoded['samples'], $decoded['sampleRate'], self::TARGET_SAMPLE_RATE);

        return self::encodeWav16($resampled, self::TARGET_SAMPLE_RATE);
    }

    public static function wavToTargetPcm(string $wavBytes): string
    {
        $decoded = self::decodeWav16($wavBytes);
        $resampled = self::resample16($decoded['samples'], $decoded['sampleRate'], self::TARGET_SAMPLE_RATE);

        return self::samplesToBytes($resampled);
    }

    /**
     * @param  iterable<string>  $chunks
     * @return list<string>
     */
    public static function toTargetBlocks(iterable $chunks, int $sampleRate, int $blockBytes): array
    {
        $all = '';
        foreach ($chunks as $chunk) {
            $all .= $chunk;
        }
        $usable = strlen($all) - (strlen($all) % 2);
        $all = substr($all, 0, $usable);
        if ($sampleRate !== self::TARGET_SAMPLE_RATE) {
            $samples = [];
            for ($i = 0; $i < $usable; $i += 2) {
                $u = unpack('v', substr($all, $i, 2));
                $v = $u !== false ? (int) $u[1] : 0;
                $samples[] = $v >= 0x8000 ? $v - 0x10000 : $v;
            }
            $all = self::samplesToBytes(self::resample16($samples, $sampleRate, self::TARGET_SAMPLE_RATE));
        }
        if ($all === '') {
            return [];
        }
        $blocks = [];
        $size = max(2, $blockBytes - ($blockBytes % 2));
        for ($off = 0; $off < strlen($all); $off += $size) {
            $blocks[] = substr($all, $off, $size);
        }

        return $blocks;
    }
}
