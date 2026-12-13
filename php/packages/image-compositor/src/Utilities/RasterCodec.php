<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Minimal raster codec contract consumed by {@see ImageCompositor}.
 *
 * @phpstan-type RawImage array{data:string,width:int,height:int}
 */
interface RasterCodec
{
    /** @return RawImage */
    public function decode(string $buffer): array;

    /** @param RawImage $raw */
    public function encode(array $raw, string $format, ?int $quality = null): string;

    /**
     * @param  RawImage  $raw
     * @return RawImage
     */
    public function resizeRaw(array $raw, int $width, int $height): array;
}
