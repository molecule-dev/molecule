<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use RuntimeException;
use Smalot\PdfParser\Parser;

/**
 * Pure-PHP PDF 1.4 builder, merger, watermarker, and metadata reader.
 */
final class PdfKitCodec
{
    /** @var array<string,array{0:float,1:float}> */
    public const array PAGE_SIZES = [
        'A3' => [841.89, 1190.55],
        'A4' => [595.28, 841.89],
        'A5' => [419.53, 595.28],
        'Letter' => [612.0, 792.0],
        'Legal' => [612.0, 1008.0],
        'Tabloid' => [792.0, 1224.0],
    ];

    public static function parseUnits(string $value): float
    {
        if (! preg_match('/^([\d.]+)\s*(cm|mm|in|px|pt)?$/', trim($value), $m)) {
            return 0.0;
        }
        $num = (float) $m[1];
        $unit = $m[2] ?? 'pt';

        return match ($unit) {
            'cm' => $num * 28.3465,
            'mm' => $num * 2.83465,
            'in' => $num * 72.0,
            'px' => $num * 0.75,
            default => $num,
        };
    }

    /** @return array{r:float,g:float,b:float,opacity:float} */
    public static function parseColor(string $color): array
    {
        if (preg_match('/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/', $color, $m)) {
            return [
                'r' => ((int) $m[1]) / 255.0,
                'g' => ((int) $m[2]) / 255.0,
                'b' => ((int) $m[3]) / 255.0,
                'opacity' => isset($m[4]) ? (float) $m[4] : 1.0,
            ];
        }
        if (preg_match('/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/', trim($color), $m)) {
            return [
                'r' => hexdec($m[1]) / 255.0,
                'g' => hexdec($m[2]) / 255.0,
                'b' => hexdec($m[3]) / 255.0,
                'opacity' => 1.0,
            ];
        }

        return ['r' => 0.0, 'g' => 0.0, 'b' => 0.0, 'opacity' => 0.15];
    }

    /**
     * Builds a valid PDF 1.4 document from page specs (`width`, `height`, `commands`, `fonts`, `extGStates`).
     *
     * @param  list<array{width:float,height:float,stream:string,opacity?:float}>  $pages
     * @param  array{title?:string,author?:string,subject?:string,creator?:string}  $info
     */
    public static function buildPdf(array $pages, array $info = []): string
    {
        if ($pages === []) {
            $pages = [['width' => 595.28, 'height' => 841.89, 'stream' => '']];
        }

        $objects = [];
        $addObj = static function (string $body) use (&$objects): int {
            $objects[] = $body;

            return count($objects);
        };

        $catalogId = $addObj(''); // placeholder 1
        $pagesId = $addObj(''); // placeholder 2

        $fontMap = [
            'F1' => 'Helvetica',
            'F2' => 'Helvetica-Bold',
            'F3' => 'Helvetica-Oblique',
            'F4' => 'Helvetica-BoldOblique',
            'F5' => 'Times-Roman',
            'F6' => 'Times-Bold',
            'F7' => 'Times-Italic',
            'F8' => 'Times-BoldItalic',
            'F9' => 'Courier',
            'F10' => 'Courier-Bold',
            'F11' => 'Courier-Oblique',
            'F12' => 'Courier-BoldOblique',
        ];
        $fontRefs = [];
        foreach ($fontMap as $key => $baseFont) {
            $fid = $addObj("<< /Type /Font /Subtype /Type1 /BaseFont /{$baseFont} >>");
            $fontRefs[] = "/{$key} {$fid} 0 R";
        }
        $fontDict = '<< '.implode(' ', $fontRefs).' >>';

        $pageIds = [];
        foreach ($pages as $page) {
            $stream = $page['stream'];
            $contentId = $addObj('<< /Length '.strlen($stream)." >>\nstream\n{$stream}\nendstream");

            $resources = "/Font {$fontDict}";
            if (isset($page['opacity'])) {
                $alpha = sprintf('%.4F', max(0.0, min(1.0, $page['opacity'])));
                $gsId = $addObj("<< /Type /ExtGState /ca {$alpha} /CA {$alpha} >>");
                $resources .= " /ExtGState << /GS1 {$gsId} 0 R >>";
            }

            $w = sprintf('%.2F', $page['width']);
            $h = sprintf('%.2F', $page['height']);
            $pageId = $addObj("<< /Type /Page /Parent {$pagesId} 0 R /MediaBox [0 0 {$w} {$h}] /Resources << {$resources} >> /Contents {$contentId} 0 R >>");
            $pageIds[] = $pageId;
        }

        $kids = implode(' ', array_map(static fn (int $id): string => "{$id} 0 R", $pageIds));
        $objects[$pagesId - 1] = "<< /Type /Pages /Kids [{$kids}] /Count ".count($pageIds).' >>';
        $objects[$catalogId - 1] = "<< /Type /Catalog /Pages {$pagesId} 0 R >>";

        $infoId = null;
        $infoEntries = [];
        if (isset($info['title'])) {
            $infoEntries[] = '/Title ('.self::escapePdfString($info['title']).')';
        }
        if (isset($info['author'])) {
            $infoEntries[] = '/Author ('.self::escapePdfString($info['author']).')';
        }
        if (isset($info['subject'])) {
            $infoEntries[] = '/Subject ('.self::escapePdfString($info['subject']).')';
        }
        if (isset($info['creator'])) {
            $infoEntries[] = '/Creator ('.self::escapePdfString($info['creator']).')';
        }
        if ($infoEntries !== []) {
            $infoId = $addObj('<< '.implode(' ', $infoEntries).' >>');
        }

        $pdf = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
        $offsets = [0];
        foreach ($objects as $idx => $body) {
            $offsets[] = strlen($pdf);
            $num = $idx + 1;
            $pdf .= "{$num} 0 obj\n{$body}\nendobj\n";
        }
        $xrefPos = strlen($pdf);
        $count = count($objects) + 1;
        $pdf .= "xref\n0 {$count}\n0000000000 65535 f \n";
        for ($i = 1; $i < $count; $i++) {
            $pdf .= sprintf("%010d 00000 n \n", $offsets[$i]);
        }
        $trailer = "<< /Size {$count} /Root {$catalogId} 0 R";
        if ($infoId !== null) {
            $trailer .= " /Info {$infoId} 0 R";
        }
        $trailer .= ' >>';
        $pdf .= "trailer\n{$trailer}\nstartxref\n{$xrefPos}\n%%EOF\n";

        return $pdf;
    }

    /**
     * Extracts page records (`width`, `height`, `text`) from a PDF using `smalot/pdfparser`.
     *
     * @return list<array{width:float,height:float,text:string}>
     */
    public static function parsePages(string $pdf): array
    {
        $parser = new Parser;
        $doc = $parser->parseContent($pdf);
        $pages = [];
        foreach ($doc->getPages() as $page) {
            $details = $page->getDetails();
            $box = $details['MediaBox'] ?? [0, 0, 595.28, 841.89];
            $w = is_array($box) && isset($box[2]) ? (float) $box[2] - (float) ($box[0] ?? 0) : 595.28;
            $h = is_array($box) && isset($box[3]) ? (float) $box[3] - (float) ($box[1] ?? 0) : 841.89;
            $pages[] = [
                'width' => $w > 0 ? $w : 595.28,
                'height' => $h > 0 ? $h : 841.89,
                'text' => $page->getText(),
            ];
        }

        return $pages;
    }

    /**
     * @return array{pageCount:int,title?:string,author?:string,subject?:string,creator?:string,creationDate?:string,modificationDate?:string}
     */
    public static function readMetadata(string $pdf): array
    {
        $parser = new Parser;
        $doc = $parser->parseContent($pdf);
        $details = $doc->getDetails();
        $meta = ['pageCount' => count($doc->getPages())];
        foreach (['Title' => 'title', 'Author' => 'author', 'Subject' => 'subject', 'Creator' => 'creator'] as $src => $dst) {
            if (isset($details[$src]) && is_string($details[$src]) && $details[$src] !== '') {
                $meta[$dst] = $details[$src];
            }
        }
        if (isset($details['CreationDate']) && is_string($details['CreationDate']) && $details['CreationDate'] !== '') {
            $dt = self::parsePdfDate($details['CreationDate']);
            if ($dt !== null) {
                $meta['creationDate'] = $dt;
            }
        }
        if (isset($details['ModDate']) && is_string($details['ModDate']) && $details['ModDate'] !== '') {
            $dt = self::parsePdfDate($details['ModDate']);
            if ($dt !== null) {
                $meta['modificationDate'] = $dt;
            }
        }

        return $meta;
    }

    public static function escapePdfString(string $text): string
    {
        $ascii = preg_replace('/[^\x20-\x7E]/', ' ', $text) ?? $text;

        return str_replace(['\\', '(', ')'], ['\\\\', '\\(', '\\)'], $ascii);
    }

    private static function parsePdfDate(string $value): ?string
    {
        try {
            return (new DateTimeImmutable($value))->format('Y-m-d\TH:i:s.v\Z');
        } catch (RuntimeException|\DateMalformedStringException) {
            return null;
        }
    }
}
