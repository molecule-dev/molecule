<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use InvalidArgumentException;
use RuntimeException;

/**
 * Pure-PHP ISO/IEC 18004 QR Code encoder (versions 1-40, byte mode, EC levels L/M/Q/H).
 *
 * Matches Kazuhiko Arase's `qrcode-generator` matrix layout, Reed-Solomon blocks,
 * and mask penalty selection bit-for-bit.
 */
final class QrEncoder
{
    private const int PAD0 = 0xEC;

    private const int PAD1 = 0x11;

    private const int MODE_8BIT_BYTE = 4;

    private const int G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;

    private const int G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;

    private const int G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);

    /** @var array<string,int> */
    private const array EC_LEVELS = [
        'L' => 1,
        'M' => 0,
        'Q' => 3,
        'H' => 2,
    ];

    /** @var list<list<int>> */
    private const array PATTERN_POSITION_TABLE = [
        [],
        [6, 18],
        [6, 22],
        [6, 26],
        [6, 30],
        [6, 34],
        [6, 22, 38],
        [6, 24, 42],
        [6, 26, 46],
        [6, 28, 50],
        [6, 30, 54],
        [6, 32, 58],
        [6, 34, 62],
        [6, 26, 46, 66],
        [6, 26, 48, 70],
        [6, 26, 50, 74],
        [6, 30, 54, 78],
        [6, 30, 56, 82],
        [6, 30, 58, 86],
        [6, 34, 62, 90],
        [6, 28, 50, 72, 94],
        [6, 26, 50, 74, 98],
        [6, 30, 54, 78, 102],
        [6, 28, 54, 80, 106],
        [6, 32, 58, 84, 110],
        [6, 30, 58, 86, 114],
        [6, 34, 62, 90, 118],
        [6, 26, 50, 74, 98, 122],
        [6, 30, 54, 78, 102, 126],
        [6, 26, 52, 78, 104, 130],
        [6, 30, 56, 82, 108, 134],
        [6, 34, 60, 86, 112, 138],
        [6, 30, 58, 86, 114, 142],
        [6, 34, 62, 90, 118, 146],
        [6, 30, 54, 78, 102, 126, 150],
        [6, 24, 50, 76, 102, 128, 154],
        [6, 28, 54, 80, 106, 132, 158],
        [6, 32, 58, 84, 110, 136, 162],
        [6, 26, 54, 82, 110, 138, 166],
        [6, 30, 58, 86, 114, 142, 170],
    ];

    /** @var list<list<int>> */
    private const array RS_BLOCK_TABLE = [
        // 1: L, M, Q, H
        [1, 26, 19], [1, 26, 16], [1, 26, 13], [1, 26, 9],
        // 2
        [1, 44, 34], [1, 44, 28], [1, 44, 22], [1, 44, 16],
        // 3
        [1, 70, 55], [1, 70, 44], [2, 35, 17], [2, 35, 13],
        // 4
        [1, 100, 80], [2, 50, 32], [2, 50, 24], [4, 25, 9],
        // 5
        [1, 134, 108], [2, 67, 43], [2, 33, 15, 2, 34, 16], [2, 33, 11, 2, 34, 12],
        // 6
        [2, 86, 68], [4, 43, 27], [4, 43, 19], [4, 43, 15],
        // 7
        [2, 98, 78], [4, 49, 31], [2, 32, 14, 4, 33, 15], [4, 39, 13, 1, 40, 14],
        // 8
        [2, 121, 97], [2, 60, 38, 2, 61, 39], [4, 40, 18, 2, 41, 19], [4, 40, 14, 2, 41, 15],
        // 9
        [2, 146, 116], [3, 58, 36, 2, 59, 37], [4, 36, 16, 4, 37, 17], [4, 36, 12, 4, 37, 13],
        // 10
        [2, 86, 68, 2, 87, 69], [4, 69, 43, 1, 70, 44], [6, 43, 19, 2, 44, 20], [6, 43, 15, 2, 44, 16],
        // 11
        [4, 101, 81], [1, 80, 50, 4, 81, 51], [4, 50, 22, 4, 51, 23], [3, 36, 12, 8, 37, 13],
        // 12
        [2, 116, 92, 2, 117, 93], [6, 58, 36, 2, 59, 37], [4, 46, 20, 6, 47, 21], [7, 42, 14, 4, 43, 15],
        // 13
        [4, 133, 107], [8, 59, 37, 1, 60, 38], [8, 44, 20, 4, 45, 21], [12, 33, 11, 4, 34, 12],
        // 14
        [3, 145, 115, 1, 146, 116], [4, 64, 40, 5, 65, 41], [11, 36, 16, 5, 37, 17], [11, 36, 12, 5, 37, 13],
        // 15
        [5, 109, 87, 1, 110, 88], [5, 65, 41, 5, 66, 42], [5, 54, 24, 7, 55, 25], [11, 36, 12, 7, 37, 13],
        // 16
        [5, 122, 98, 1, 123, 99], [7, 73, 45, 3, 74, 46], [15, 43, 19, 2, 44, 20], [3, 45, 15, 13, 46, 16],
        // 17
        [1, 135, 107, 5, 136, 108], [10, 74, 46, 1, 75, 47], [1, 50, 22, 15, 51, 23], [2, 42, 14, 17, 43, 15],
        // 18
        [5, 150, 120, 1, 151, 121], [9, 69, 43, 4, 70, 44], [17, 50, 22, 1, 51, 23], [2, 42, 14, 19, 43, 15],
        // 19
        [3, 141, 113, 4, 142, 114], [3, 70, 44, 11, 71, 45], [17, 47, 21, 4, 48, 22], [9, 39, 13, 16, 40, 14],
        // 20
        [3, 135, 107, 5, 136, 108], [3, 67, 41, 13, 68, 42], [15, 54, 24, 5, 55, 25], [15, 43, 15, 10, 44, 16],
        // 21
        [4, 144, 116, 4, 145, 117], [17, 68, 42], [17, 50, 22, 6, 51, 23], [19, 46, 16, 6, 47, 17],
        // 22
        [2, 139, 111, 7, 140, 112], [17, 74, 46], [7, 54, 24, 16, 55, 25], [34, 37, 13],
        // 23
        [4, 151, 121, 5, 152, 122], [4, 75, 47, 14, 76, 48], [11, 54, 24, 14, 55, 25], [16, 45, 15, 14, 46, 16],
        // 24
        [6, 147, 117, 4, 148, 118], [6, 73, 45, 14, 74, 46], [11, 54, 24, 16, 55, 25], [30, 46, 16, 2, 47, 17],
        // 25
        [8, 132, 106, 4, 133, 107], [8, 75, 47, 13, 76, 48], [7, 54, 24, 22, 55, 25], [22, 45, 15, 13, 46, 16],
        // 26
        [10, 142, 114, 2, 143, 115], [19, 74, 46, 4, 75, 47], [28, 50, 22, 6, 51, 23], [33, 46, 16, 4, 47, 17],
        // 27
        [8, 152, 122, 4, 153, 123], [22, 73, 45, 3, 74, 46], [8, 53, 23, 26, 54, 24], [12, 45, 15, 28, 46, 16],
        // 28
        [3, 147, 117, 10, 148, 118], [3, 73, 45, 23, 74, 46], [4, 54, 24, 31, 55, 25], [11, 45, 15, 31, 46, 16],
        // 29
        [7, 146, 116, 7, 147, 117], [21, 73, 45, 7, 74, 46], [1, 53, 23, 37, 54, 24], [19, 45, 15, 26, 46, 16],
        // 30
        [5, 145, 115, 10, 146, 116], [19, 75, 47, 10, 76, 48], [15, 54, 24, 25, 55, 25], [23, 45, 15, 25, 46, 16],
        // 31
        [13, 145, 115, 3, 146, 116], [2, 74, 46, 29, 75, 47], [42, 54, 24, 1, 55, 25], [23, 45, 15, 28, 46, 16],
        // 32
        [17, 145, 115], [10, 74, 46, 23, 75, 47], [10, 54, 24, 35, 55, 25], [19, 45, 15, 35, 46, 16],
        // 33
        [17, 145, 115, 1, 146, 116], [14, 74, 46, 21, 75, 47], [29, 54, 24, 19, 55, 25], [11, 45, 15, 46, 46, 16],
        // 34
        [13, 145, 115, 6, 146, 116], [14, 74, 46, 23, 75, 47], [44, 54, 24, 7, 55, 25], [59, 46, 16, 1, 47, 17],
        // 35
        [12, 151, 121, 7, 152, 122], [12, 75, 47, 26, 76, 48], [39, 54, 24, 14, 55, 25], [22, 45, 15, 41, 46, 16],
        // 36
        [6, 151, 121, 14, 152, 122], [6, 75, 47, 34, 76, 48], [46, 54, 24, 10, 55, 25], [2, 45, 15, 64, 46, 16],
        // 37
        [17, 152, 122, 4, 153, 123], [29, 74, 46, 14, 75, 47], [49, 54, 24, 10, 55, 25], [24, 45, 15, 46, 46, 16],
        // 38
        [4, 152, 122, 18, 153, 123], [13, 74, 46, 32, 75, 47], [48, 54, 24, 14, 55, 25], [42, 45, 15, 32, 46, 16],
        // 39
        [20, 147, 117, 4, 148, 118], [40, 75, 47, 7, 76, 48], [43, 54, 24, 22, 55, 25], [10, 45, 15, 67, 46, 16],
        // 40
        [19, 148, 118, 6, 149, 119], [18, 75, 47, 31, 76, 48], [34, 54, 24, 34, 55, 25], [20, 45, 15, 61, 46, 16],
    ];

    /** @var array<int,int>|null */
    private static ?array $expTable = null;

    /** @var array<int,int>|null */
    private static ?array $logTable = null;

    /**
     * Encode string in 8-bit byte mode, automatically selecting the smallest QR version 1..40.
     *
     * @return array{moduleCount:int,modules:list<list<bool>>}
     */
    public static function encode(string $value, string $errorCorrection = 'M'): array
    {
        if (! isset(self::EC_LEVELS[$errorCorrection])) {
            throw new InvalidArgumentException("Unsupported error correction level: {$errorCorrection}");
        }
        $ecLevel = self::EC_LEVELS[$errorCorrection];
        $bytes = self::stringToBytes($value);
        $byteLen = count($bytes);

        $typeNumber = 1;
        for (; $typeNumber < 40; $typeNumber++) {
            $rsBlocks = self::getRsBlocks($typeNumber, $ecLevel);
            $totalDataCount = 0;
            foreach ($rsBlocks as $b) {
                $totalDataCount += $b['dataCount'];
            }
            $bitsNeeded = 4 + self::getLengthInBits($typeNumber) + ($byteLen * 8);
            if ($bitsNeeded <= $totalDataCount * 8) {
                break;
            }
        }

        $dataCache = self::createData($typeNumber, $ecLevel, $bytes);
        $moduleCount = $typeNumber * 4 + 17;

        $bestMask = 0;
        $minLostPoint = PHP_FLOAT_MAX;
        for ($mask = 0; $mask < 8; $mask++) {
            $modules = self::makeImpl($typeNumber, $ecLevel, $dataCache, true, $mask);
            $lost = self::getLostPoint($modules, $moduleCount);
            if ($mask === 0 || $lost < $minLostPoint) {
                $minLostPoint = $lost;
                $bestMask = $mask;
            }
        }

        $finalModules = self::makeImpl($typeNumber, $ecLevel, $dataCache, false, $bestMask);

        return [
            'moduleCount' => $moduleCount,
            'modules' => $finalModules,
        ];
    }

    /** @return list<int> */
    private static function stringToBytes(string $value): array
    {
        // Match qrcode-generator default stringToBytes: low 8 bits of each UTF-16 code unit.
        $utf16 = mb_convert_encoding($value, 'UTF-16LE', 'UTF-8');
        $len = strlen($utf16);
        $out = [];
        for ($i = 0; $i < $len; $i += 2) {
            $out[] = ord($utf16[$i]);
        }

        return $out;
    }

    /**
     * @param  list<int>  $dataCache
     * @return list<list<bool>>
     */
    private static function makeImpl(int $typeNumber, int $ecLevel, array $dataCache, bool $test, int $maskPattern): array
    {
        $moduleCount = $typeNumber * 4 + 17;
        /** @var array<int,array<int,bool|null>> $modules */
        $modules = array_fill(0, $moduleCount, array_fill(0, $moduleCount, null));

        self::setupPositionProbePattern($modules, $moduleCount, 0, 0);
        self::setupPositionProbePattern($modules, $moduleCount, $moduleCount - 7, 0);
        self::setupPositionProbePattern($modules, $moduleCount, 0, $moduleCount - 7);
        self::setupPositionAdjustPattern($modules, $typeNumber);
        self::setupTimingPattern($modules, $moduleCount);
        self::setupTypeInfo($modules, $moduleCount, $ecLevel, $test, $maskPattern);

        if ($typeNumber >= 7) {
            self::setupTypeNumber($modules, $moduleCount, $typeNumber, $test);
        }

        self::mapData($modules, $moduleCount, $dataCache, $maskPattern);

        /** @var list<list<bool>> $out */
        $out = [];
        for ($r = 0; $r < $moduleCount; $r++) {
            $row = [];
            for ($c = 0; $c < $moduleCount; $c++) {
                $row[] = (bool) $modules[$r][$c];
            }
            $out[] = $row;
        }

        return $out;
    }

    /** @param array<int,array<int,bool|null>> $modules */
    private static function setupPositionProbePattern(array &$modules, int $moduleCount, int $row, int $col): void
    {
        for ($r = -1; $r <= 7; $r++) {
            if ($row + $r <= -1 || $moduleCount <= $row + $r) {
                continue;
            }
            for ($c = -1; $c <= 7; $c++) {
                if ($col + $c <= -1 || $moduleCount <= $col + $c) {
                    continue;
                }
                if (
                    ($r >= 0 && $r <= 6 && ($c === 0 || $c === 6))
                    || ($c >= 0 && $c <= 6 && ($r === 0 || $r === 6))
                    || ($r >= 2 && $r <= 4 && $c >= 2 && $c <= 4)
                ) {
                    $modules[$row + $r][$col + $c] = true;
                } else {
                    $modules[$row + $r][$col + $c] = false;
                }
            }
        }
    }

    /** @param array<int,array<int,bool|null>> $modules */
    private static function setupTimingPattern(array &$modules, int $moduleCount): void
    {
        for ($r = 8; $r < $moduleCount - 8; $r++) {
            if ($modules[$r][6] !== null) {
                continue;
            }
            $modules[$r][6] = ($r % 2 === 0);
        }
        for ($c = 8; $c < $moduleCount - 8; $c++) {
            if ($modules[6][$c] !== null) {
                continue;
            }
            $modules[6][$c] = ($c % 2 === 0);
        }
    }

    /** @param array<int,array<int,bool|null>> $modules */
    private static function setupPositionAdjustPattern(array &$modules, int $typeNumber): void
    {
        $pos = self::PATTERN_POSITION_TABLE[$typeNumber - 1];
        $cnt = count($pos);
        for ($i = 0; $i < $cnt; $i++) {
            for ($j = 0; $j < $cnt; $j++) {
                $row = $pos[$i];
                $col = $pos[$j];
                if ($modules[$row][$col] !== null) {
                    continue;
                }
                for ($r = -2; $r <= 2; $r++) {
                    for ($c = -2; $c <= 2; $c++) {
                        $modules[$row + $r][$col + $c] = ($r === -2 || $r === 2 || $c === -2 || $c === 2 || ($r === 0 && $c === 0));
                    }
                }
            }
        }
    }

    /** @param array<int,array<int,bool|null>> $modules */
    private static function setupTypeNumber(array &$modules, int $moduleCount, int $typeNumber, bool $test): void
    {
        $bits = self::getBchTypeNumber($typeNumber);
        for ($i = 0; $i < 18; $i++) {
            $mod = (! $test && (($bits >> $i) & 1) === 1);
            $modules[intdiv($i, 3)][($i % 3) + $moduleCount - 8 - 3] = $mod;
            $modules[($i % 3) + $moduleCount - 8 - 3][intdiv($i, 3)] = $mod;
        }
    }

    /** @param array<int,array<int,bool|null>> $modules */
    private static function setupTypeInfo(array &$modules, int $moduleCount, int $ecLevel, bool $test, int $maskPattern): void
    {
        $data = ($ecLevel << 3) | $maskPattern;
        $bits = self::getBchTypeInfo($data);

        for ($i = 0; $i < 15; $i++) {
            $mod = (! $test && (($bits >> $i) & 1) === 1);
            if ($i < 6) {
                $modules[$i][8] = $mod;
            } elseif ($i < 8) {
                $modules[$i + 1][8] = $mod;
            } else {
                $modules[$moduleCount - 15 + $i][8] = $mod;
            }
        }

        for ($i = 0; $i < 15; $i++) {
            $mod = (! $test && (($bits >> $i) & 1) === 1);
            if ($i < 8) {
                $modules[8][$moduleCount - $i - 1] = $mod;
            } elseif ($i < 9) {
                $modules[8][15 - $i - 1 + 1] = $mod;
            } else {
                $modules[8][15 - $i - 1] = $mod;
            }
        }

        $modules[$moduleCount - 8][8] = ! $test;
    }

    /**
     * @param  array<int,array<int,bool|null>>  $modules
     * @param  list<int>  $data
     */
    private static function mapData(array &$modules, int $moduleCount, array $data, int $maskPattern): void
    {
        $inc = -1;
        $row = $moduleCount - 1;
        $bitIndex = 7;
        $byteIndex = 0;
        $dataLen = count($data);

        for ($col = $moduleCount - 1; $col > 0; $col -= 2) {
            if ($col === 6) {
                $col -= 1;
            }
            while (true) {
                for ($c = 0; $c < 2; $c++) {
                    if ($modules[$row][$col - $c] === null) {
                        $dark = false;
                        if ($byteIndex < $dataLen) {
                            $dark = ((($data[$byteIndex] >> $bitIndex) & 1) === 1);
                        }
                        if (self::maskBit($maskPattern, $row, $col - $c)) {
                            $dark = ! $dark;
                        }
                        $modules[$row][$col - $c] = $dark;
                        $bitIndex--;
                        if ($bitIndex === -1) {
                            $byteIndex++;
                            $bitIndex = 7;
                        }
                    }
                }
                $row += $inc;
                if ($row < 0 || $moduleCount <= $row) {
                    $row -= $inc;
                    $inc = -$inc;
                    break;
                }
            }
        }
    }

    private static function maskBit(int $pattern, int $i, int $j): bool
    {
        return match ($pattern) {
            0 => ($i + $j) % 2 === 0,
            1 => $i % 2 === 0,
            2 => $j % 3 === 0,
            3 => ($i + $j) % 3 === 0,
            4 => (intdiv($i, 2) + intdiv($j, 3)) % 2 === 0,
            5 => ($i * $j) % 2 + ($i * $j) % 3 === 0,
            6 => (($i * $j) % 2 + ($i * $j) % 3) % 2 === 0,
            7 => (($i * $j) % 3 + ($i + $j) % 2) % 2 === 0,
            default => throw new InvalidArgumentException("Invalid mask pattern: {$pattern}"),
        };
    }

    /**
     * @param  list<int>  $bytes
     * @return list<int>
     */
    private static function createData(int $typeNumber, int $ecLevel, array $bytes): array
    {
        $rsBlocks = self::getRsBlocks($typeNumber, $ecLevel);
        $bits = [];
        $bitLen = 0;

        self::putBits($bits, $bitLen, self::MODE_8BIT_BYTE, 4);
        self::putBits($bits, $bitLen, count($bytes), self::getLengthInBits($typeNumber));
        foreach ($bytes as $b) {
            self::putBits($bits, $bitLen, $b, 8);
        }

        $totalDataCount = 0;
        foreach ($rsBlocks as $b) {
            $totalDataCount += $b['dataCount'];
        }
        $maxBits = $totalDataCount * 8;
        if ($bitLen > $maxBits) {
            throw new RuntimeException("code length overflow. ({$bitLen}>{$maxBits})");
        }

        if ($bitLen + 4 <= $maxBits) {
            self::putBits($bits, $bitLen, 0, 4);
        }
        while ($bitLen % 8 !== 0) {
            self::putBit($bits, $bitLen, false);
        }
        while (true) {
            if ($bitLen >= $maxBits) {
                break;
            }
            self::putBits($bits, $bitLen, self::PAD0, 8);
            if ($bitLen >= $maxBits) {
                break;
            }
            self::putBits($bits, $bitLen, self::PAD1, 8);
        }

        return self::createBytes(array_values($bits), $rsBlocks);
    }

    /**
     * @param  list<int>  $buffer
     * @param  list<array{totalCount:int,dataCount:int}>  $rsBlocks
     * @return list<int>
     */
    private static function createBytes(array $buffer, array $rsBlocks): array
    {
        $offset = 0;
        $maxDcCount = 0;
        $maxEcCount = 0;
        $blockCount = count($rsBlocks);
        /** @var list<list<int>> $dcdata */
        $dcdata = [];
        /** @var list<list<int>> $ecdata */
        $ecdata = [];

        for ($r = 0; $r < $blockCount; $r++) {
            $dcCount = $rsBlocks[$r]['dataCount'];
            $ecCount = $rsBlocks[$r]['totalCount'] - $dcCount;
            $maxDcCount = max($maxDcCount, $dcCount);
            $maxEcCount = max($maxEcCount, $ecCount);

            $dc = [];
            for ($i = 0; $i < $dcCount; $i++) {
                $dc[] = 0xFF & ($buffer[$i + $offset] ?? 0);
            }
            $dcdata[] = $dc;
            $offset += $dcCount;

            $rsPoly = self::getErrorCorrectPolynomial($ecCount);
            $rawPoly = self::polyTrim($dc, count($rsPoly) - 1);
            $modPoly = self::polyMod($rawPoly, $rsPoly);

            $ec = [];
            $ecLen = count($rsPoly) - 1;
            $modLen = count($modPoly);
            for ($i = 0; $i < $ecLen; $i++) {
                $modIndex = $i + $modLen - $ecLen;
                $ec[] = $modIndex >= 0 ? $modPoly[$modIndex] : 0;
            }
            $ecdata[] = $ec;
        }

        $data = [];
        for ($i = 0; $i < $maxDcCount; $i++) {
            for ($r = 0; $r < $blockCount; $r++) {
                if ($i < count($dcdata[$r])) {
                    $data[] = $dcdata[$r][$i];
                }
            }
        }
        for ($i = 0; $i < $maxEcCount; $i++) {
            for ($r = 0; $r < $blockCount; $r++) {
                if ($i < count($ecdata[$r])) {
                    $data[] = $ecdata[$r][$i];
                }
            }
        }

        return $data;
    }

    /** @param array<int,int> $buffer */
    private static function putBits(array &$buffer, int &$length, int $num, int $bitCount): void
    {
        for ($i = 0; $i < $bitCount; $i++) {
            self::putBit($buffer, $length, ((($num >> ($bitCount - $i - 1)) & 1) === 1));
        }
    }

    /** @param array<int,int> $buffer */
    private static function putBit(array &$buffer, int &$length, bool $bit): void
    {
        $bufIndex = intdiv($length, 8);
        if (count($buffer) <= $bufIndex) {
            $buffer[] = 0;
        }
        if ($bit) {
            $buffer[$bufIndex] |= (0x80 >> ($length % 8));
        }
        $length++;
    }

    private static function getLengthInBits(int $typeNumber): int
    {
        return $typeNumber < 10 ? 8 : 16;
    }

    /** @return list<array{totalCount:int,dataCount:int}> */
    private static function getRsBlocks(int $typeNumber, int $ecLevel): array
    {
        $ecOffset = match ($ecLevel) {
            1 => 0, // L
            0 => 1, // M
            3 => 2, // Q
            2 => 3, // H
            default => throw new InvalidArgumentException("Invalid EC level: {$ecLevel}"),
        };
        $row = self::RS_BLOCK_TABLE[($typeNumber - 1) * 4 + $ecOffset];
        $groups = intdiv(count($row), 3);
        $list = [];
        for ($i = 0; $i < $groups; $i++) {
            $count = $row[$i * 3];
            $totalCount = $row[$i * 3 + 1];
            $dataCount = $row[$i * 3 + 2];
            for ($j = 0; $j < $count; $j++) {
                $list[] = ['totalCount' => $totalCount, 'dataCount' => $dataCount];
            }
        }

        return $list;
    }

    private static function getBchDigit(int $data): int
    {
        $digit = 0;
        while ($data !== 0) {
            $digit++;
            $data >>= 1;
        }

        return $digit;
    }

    private static function getBchTypeInfo(int $data): int
    {
        $d = $data << 10;
        $gDigits = self::getBchDigit(self::G15);
        while (self::getBchDigit($d) - $gDigits >= 0) {
            $d ^= (self::G15 << (self::getBchDigit($d) - $gDigits));
        }

        return (($data << 10) | $d) ^ self::G15_MASK;
    }

    private static function getBchTypeNumber(int $data): int
    {
        $d = $data << 12;
        $gDigits = self::getBchDigit(self::G18);
        while (self::getBchDigit($d) - $gDigits >= 0) {
            $d ^= (self::G18 << (self::getBchDigit($d) - $gDigits));
        }

        return ($data << 12) | $d;
    }

    private static function initTables(): void
    {
        if (self::$expTable !== null) {
            return;
        }
        $exp = array_fill(0, 256, 0);
        $log = array_fill(0, 256, 0);
        for ($i = 0; $i < 8; $i++) {
            $exp[$i] = 1 << $i;
        }
        for ($i = 8; $i < 256; $i++) {
            $exp[$i] = $exp[$i - 4] ^ $exp[$i - 5] ^ $exp[$i - 6] ^ $exp[$i - 8];
        }
        for ($i = 0; $i < 255; $i++) {
            $log[$exp[$i]] = $i;
        }
        self::$expTable = $exp;
        self::$logTable = $log;
    }

    private static function glog(int $n): int
    {
        self::initTables();
        if ($n < 1) {
            throw new RuntimeException("glog({$n})");
        }

        return self::$logTable[$n] ?? 0;
    }

    private static function gexp(int $n): int
    {
        self::initTables();
        while ($n < 0) {
            $n += 255;
        }
        while ($n >= 256) {
            $n -= 255;
        }

        return self::$expTable[$n] ?? 0;
    }

    /**
     * @param  array<int,int>  $num
     * @return list<int>
     */
    private static function polyTrim(array $num, int $shift): array
    {
        $len = count($num);
        $offset = 0;
        while ($offset < $len && $num[$offset] === 0) {
            $offset++;
        }
        $out = [];
        for ($i = 0; $i < $len - $offset; $i++) {
            $out[] = $num[$i + $offset];
        }
        for ($i = 0; $i < $shift; $i++) {
            $out[] = 0;
        }

        return $out;
    }

    /**
     * @param  list<int>  $a
     * @param  list<int>  $b
     * @return list<int>
     */
    private static function polyMultiply(array $a, array $b): array
    {
        $aLen = count($a);
        $bLen = count($b);
        $num = array_fill(0, $aLen + $bLen - 1, 0);
        for ($i = 0; $i < $aLen; $i++) {
            for ($j = 0; $j < $bLen; $j++) {
                $num[$i + $j] ^= self::gexp(self::glog($a[$i]) + self::glog($b[$j]));
            }
        }

        return self::polyTrim($num, 0);
    }

    /**
     * @param  list<int>  $dividend
     * @param  list<int>  $divisor
     * @return list<int>
     */
    private static function polyMod(array $dividend, array $divisor): array
    {
        $cur = $dividend;
        $divLen = count($divisor);
        while (count($cur) >= $divLen) {
            $ratio = self::glog($cur[0]) - self::glog($divisor[0]);
            for ($i = 0; $i < $divLen; $i++) {
                $cur[$i] ^= self::gexp(self::glog($divisor[$i]) + $ratio);
            }
            $cur = self::polyTrim($cur, 0);
        }

        return $cur;
    }

    /** @return list<int> */
    private static function getErrorCorrectPolynomial(int $ecLength): array
    {
        $a = [1];
        for ($i = 0; $i < $ecLength; $i++) {
            $a = self::polyMultiply($a, [1, self::gexp($i)]);
        }

        return $a;
    }

    /** @param list<list<bool>> $modules */
    private static function getLostPoint(array $modules, int $moduleCount): float
    {
        $lostPoint = 0.0;

        // LEVEL 1
        for ($row = 0; $row < $moduleCount; $row++) {
            for ($col = 0; $col < $moduleCount; $col++) {
                $sameCount = 0;
                $dark = $modules[$row][$col];
                for ($r = -1; $r <= 1; $r++) {
                    if ($row + $r < 0 || $moduleCount <= $row + $r) {
                        continue;
                    }
                    for ($c = -1; $c <= 1; $c++) {
                        if ($col + $c < 0 || $moduleCount <= $col + $c) {
                            continue;
                        }
                        if ($r === 0 && $c === 0) {
                            continue;
                        }
                        if ($dark === $modules[$row + $r][$col + $c]) {
                            $sameCount++;
                        }
                    }
                }
                if ($sameCount > 5) {
                    $lostPoint += (3 + $sameCount - 5);
                }
            }
        }

        // LEVEL 2
        for ($row = 0; $row < $moduleCount - 1; $row++) {
            for ($col = 0; $col < $moduleCount - 1; $col++) {
                $count = 0;
                if ($modules[$row][$col]) {
                    $count++;
                }
                if ($modules[$row + 1][$col]) {
                    $count++;
                }
                if ($modules[$row][$col + 1]) {
                    $count++;
                }
                if ($modules[$row + 1][$col + 1]) {
                    $count++;
                }
                if ($count === 0 || $count === 4) {
                    $lostPoint += 3;
                }
            }
        }

        // LEVEL 3
        for ($row = 0; $row < $moduleCount; $row++) {
            for ($col = 0; $col < $moduleCount - 6; $col++) {
                if (
                    $modules[$row][$col]
                    && ! $modules[$row][$col + 1]
                    && $modules[$row][$col + 2]
                    && $modules[$row][$col + 3]
                    && $modules[$row][$col + 4]
                    && ! $modules[$row][$col + 5]
                    && $modules[$row][$col + 6]
                ) {
                    $lostPoint += 40;
                }
            }
        }
        for ($col = 0; $col < $moduleCount; $col++) {
            for ($row = 0; $row < $moduleCount - 6; $row++) {
                if (
                    $modules[$row][$col]
                    && ! $modules[$row + 1][$col]
                    && $modules[$row + 2][$col]
                    && $modules[$row + 3][$col]
                    && $modules[$row + 4][$col]
                    && ! $modules[$row + 5][$col]
                    && $modules[$row + 6][$col]
                ) {
                    $lostPoint += 40;
                }
            }
        }

        // LEVEL 4
        $darkCount = 0;
        for ($col = 0; $col < $moduleCount; $col++) {
            for ($row = 0; $row < $moduleCount; $row++) {
                if ($modules[$row][$col]) {
                    $darkCount++;
                }
            }
        }
        $ratio = abs(100.0 * $darkCount / $moduleCount / $moduleCount - 50.0) / 5.0;
        $lostPoint += $ratio * 10.0;

        return $lostPoint;
    }
}
