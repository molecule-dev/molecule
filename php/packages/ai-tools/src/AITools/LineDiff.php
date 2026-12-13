<?php

declare(strict_types=1);

namespace Molecule\AITools;

final class LineDiff
{
    private const int MAX_DIFF_CELLS = 1 << 22;

    /**
     * @param  list<string>  $oldLines
     * @param  list<string>  $newLines
     * @return array{added:int,removed:int}
     */
    public static function diffLineCount(array $oldLines, array $newLines): array
    {
        $oldLength = count($oldLines);
        $newLength = count($newLines);
        $shared = min($oldLength, $newLength);
        $prefix = 0;
        while ($prefix < $shared && $oldLines[$prefix] === $newLines[$prefix]) {
            $prefix++;
        }
        $suffix = 0;
        while ($suffix < $shared - $prefix && $oldLines[$oldLength - 1 - $suffix] === $newLines[$newLength - 1 - $suffix]) {
            $suffix++;
        }
        $common = $prefix + $suffix + self::lcsLength(
            array_slice($oldLines, $prefix, $oldLength - $prefix - $suffix),
            array_slice($newLines, $prefix, $newLength - $prefix - $suffix),
        );

        return ['added' => $newLength - $common, 'removed' => $oldLength - $common];
    }

    /**
     * @param  list<string>  $a
     * @param  list<string>  $b
     */
    private static function lcsLength(array $a, array $b): int
    {
        $aLen = count($a);
        $bLen = count($b);
        if ($aLen === 0 || $bLen === 0) {
            return 0;
        }
        if ($aLen * $bLen > self::MAX_DIFF_CELLS) {
            return self::orderedCommonLines($a, $b);
        }
        $rows = $a;
        $cols = $b;
        if (count($cols) > count($rows)) {
            $rows = $b;
            $cols = $a;
        }
        $colCount = count($cols);
        $previous = array_fill(0, $colCount + 1, 0);
        $current = array_fill(0, $colCount + 1, 0);
        foreach ($rows as $line) {
            for ($j = 1; $j <= $colCount; $j++) {
                if ($line === $cols[$j - 1]) {
                    $current[$j] = $previous[$j - 1] + 1;
                } else {
                    $above = $previous[$j];
                    $left = $current[$j - 1];
                    $current[$j] = $above >= $left ? $above : $left;
                }
            }
            $swap = $previous;
            $previous = $current;
            $current = $swap;
        }

        return $previous[$colCount];
    }

    /**
     * @param  list<string>  $a
     * @param  list<string>  $b
     */
    private static function orderedCommonLines(array $a, array $b): int
    {
        $occurrences = [];
        foreach ($a as $line) {
            $occurrences[$line] = ($occurrences[$line] ?? 0) + 1;
        }
        $position = [];
        foreach ($a as $index => $line) {
            if (($occurrences[$line] ?? 0) === 1) {
                $position[$line] = $index;
            }
        }
        $tails = [];
        foreach ($b as $line) {
            if (! array_key_exists($line, $position)) {
                continue;
            }
            $at = $position[$line];
            $lo = 0;
            $hi = count($tails);
            while ($lo < $hi) {
                $mid = ($lo + $hi) >> 1;
                if ($tails[$mid] < $at) {
                    $lo = $mid + 1;
                } else {
                    $hi = $mid;
                }
            }
            $tails[$lo] = $at;
        }

        return count($tails);
    }
}
