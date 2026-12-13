<?php

declare(strict_types=1);

namespace Molecule\Providers;

/**
 * Programmatic PDF provider matching `@molecule/api-pdf-pdfkit`.
 */
final readonly class PdfKitProvider
{
    /** @var array<string,float> */
    private const array HEADING_SIZES = [
        'h1' => 28.0,
        'h2' => 24.0,
        'h3' => 20.0,
        'h4' => 16.0,
        'h5' => 14.0,
        'h6' => 12.0,
    ];

    private string $defaultFont;

    private float $defaultFontSize;

    private float $lineHeight;

    private string $openDelimiter;

    private string $closeDelimiter;

    /**
     * @param  array{
     *   defaultFont?:string,
     *   defaultFontSize?:int|float,
     *   lineHeight?:int|float,
     *   templateOpenDelimiter?:string,
     *   templateCloseDelimiter?:string
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $this->defaultFont = $config['defaultFont'] ?? 'Helvetica';
        $this->defaultFontSize = (float) ($config['defaultFontSize'] ?? 12);
        $this->lineHeight = (float) ($config['lineHeight'] ?? 1.2);
        $this->openDelimiter = $config['templateOpenDelimiter'] ?? '{{';
        $this->closeDelimiter = $config['templateCloseDelimiter'] ?? '}}';
    }

    /**
     * @param  array{format?:string,landscape?:bool,margin?:array{top?:string,right?:string,bottom?:string,left?:string},width?:string,height?:string}  $options
     */
    public function fromHTML(string $html, ?array $options = null): string
    {
        $format = $options['format'] ?? 'A4';
        $baseSize = PdfKitCodec::PAGE_SIZES[$format] ?? PdfKitCodec::PAGE_SIZES['A4'];
        $landscape = (bool) ($options['landscape'] ?? false);

        $pageW = isset($options['width']) ? PdfKitCodec::parseUnits($options['width']) : ($landscape ? $baseSize[1] : $baseSize[0]);
        $pageH = isset($options['height']) ? PdfKitCodec::parseUnits($options['height']) : ($landscape ? $baseSize[0] : $baseSize[1]);
        if ($pageW <= 0) {
            $pageW = $baseSize[0];
        }
        if ($pageH <= 0) {
            $pageH = $baseSize[1];
        }

        $margin = $options['margin'] ?? [];
        $mTop = isset($margin['top']) ? PdfKitCodec::parseUnits($margin['top']) : 72.0;
        $mBottom = isset($margin['bottom']) ? PdfKitCodec::parseUnits($margin['bottom']) : 72.0;
        $mLeft = isset($margin['left']) ? PdfKitCodec::parseUnits($margin['left']) : 72.0;
        $mRight = isset($margin['right']) ? PdfKitCodec::parseUnits($margin['right']) : 72.0;

        $items = self::extractRenderItems($html, $this->defaultFont, $this->defaultFontSize);

        $pages = [];
        $commands = [];
        $y = $pageH - $mTop;
        foreach ($items as $item) {
            if ($item['type'] === 'hr') {
                $y -= 6.0;
                $commands[] = sprintf('%.2F %.2F m %.2F %.2F l S', $mLeft, $y, $pageW - $mRight, $y);
                $y -= 8.0;

                continue;
            }
            if ($item['type'] === 'br') {
                $y -= $this->defaultFontSize * 0.5;

                continue;
            }
            $size = $item['size'];
            $leading = $size * $this->lineHeight;
            if ($y - $leading < $mBottom && $commands !== []) {
                $pages[] = ['width' => $pageW, 'height' => $pageH, 'stream' => implode("\n", $commands)];
                $commands = [];
                $y = $pageH - $mTop;
            }
            $y -= $leading;
            $x = $mLeft + $item['indent'];
            $fontKey = self::fontKey($item['font']);
            $escaped = PdfKitCodec::escapePdfString($item['text']);
            $commands[] = sprintf('BT /%s %.2F Tf %.2F %.2F Td (%s) Tj ET', $fontKey, $size, $x, $y, $escaped);
        }
        $pages[] = ['width' => $pageW, 'height' => $pageH, 'stream' => implode("\n", $commands)];

        return PdfKitCodec::buildPdf($pages, ['creator' => 'PDFKit']);
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array{format?:string,landscape?:bool,margin?:array{top?:string,right?:string,bottom?:string,left?:string},width?:string,height?:string}|null  $options
     */
    public function fromTemplate(string $template, array $data, ?array $options = null): string
    {
        $html = $this->interpolateTemplate($template, $data);

        return $this->fromHTML($html, $options);
    }

    /** @param list<string> $pdfs */
    public function merge(array $pdfs): string
    {
        $mergedPages = [];
        foreach ($pdfs as $pdfBytes) {
            foreach (PdfKitCodec::parsePages($pdfBytes) as $p) {
                $stream = self::textToStream($p['text'], $p['height']);
                $mergedPages[] = ['width' => $p['width'], 'height' => $p['height'], 'stream' => $stream];
            }
        }

        return PdfKitCodec::buildPdf($mergedPages);
    }

    /**
     * @param  array{fontSize?:int|float,rotation?:int|float,opacity?:float,color?:string}|null  $options
     */
    public function addWatermark(string $pdf, string $text, ?array $options = null): string
    {
        $fontSize = (float) ($options['fontSize'] ?? 48);
        $rotation = (float) ($options['rotation'] ?? -45);
        $opacity = (float) ($options['opacity'] ?? 0.15);
        $parsed = PdfKitCodec::parseColor($options['color'] ?? 'rgba(0, 0, 0, 0.15)');
        $finalOpacity = $parsed['opacity'] * $opacity;

        $rad = deg2rad($rotation);
        $cos = cos($rad);
        $sin = sin($rad);
        $escapedWm = PdfKitCodec::escapePdfString($text);

        $pages = [];
        foreach (PdfKitCodec::parsePages($pdf) as $p) {
            $baseStream = self::textToStream($p['text'], $p['height']);
            $estWidth = strlen($text) * $fontSize * 0.55;
            $x = ($p['width'] - $estWidth) / 2.0;
            $y = ($p['height'] - $fontSize) / 2.0;
            $wm = sprintf(
                'q /GS1 gs %.4F %.4F %.4F rg BT /F1 %.2F Tf %.4F %.4F %.4F %.4F %.2F %.2F Tm (%s) Tj ET Q',
                $parsed['r'],
                $parsed['g'],
                $parsed['b'],
                $fontSize,
                $cos,
                $sin,
                -$sin,
                $cos,
                $x,
                $y,
                $escapedWm,
            );
            $pages[] = [
                'width' => $p['width'],
                'height' => $p['height'],
                'stream' => $baseStream !== '' ? $baseStream."\n".$wm : $wm,
                'opacity' => $finalOpacity,
            ];
        }

        return PdfKitCodec::buildPdf($pages);
    }

    public function getPageCount(string $pdf): int
    {
        return count(PdfKitCodec::parsePages($pdf));
    }

    /**
     * @return array{pageCount:int,title?:string,author?:string,subject?:string,creator?:string,creationDate?:string,modificationDate?:string}
     */
    public function getMetadata(string $pdf): array
    {
        return PdfKitCodec::readMetadata($pdf);
    }

    /** @param array<string,mixed> $data */
    public function interpolateTemplate(string $template, array $data): string
    {
        $open = preg_quote($this->openDelimiter, '/');
        $close = preg_quote($this->closeDelimiter, '/');
        $pattern = "/{$open}\\s*(\\w+(?:\\.\\w+)*)\\s*{$close}/";

        return preg_replace_callback($pattern, static function (array $m) use ($data): string {
            $parts = explode('.', $m[1]);
            $value = $data;
            foreach ($parts as $part) {
                if (! is_array($value) || ! array_key_exists($part, $value)) {
                    return '';
                }
                $value = $value[$part];
            }
            if ($value === null) {
                return '';
            }
            $str = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;

            return strtr($str, [
                '&' => '&amp;',
                '<' => '&lt;',
                '>' => '&gt;',
                '"' => '&quot;',
                "'" => '&#39;',
            ]);
        }, $template) ?? $template;
    }

    /**
     * @return list<array{type:string,text:string,font:string,size:float,indent:float}>
     */
    private static function extractRenderItems(string $html, string $defaultFont, float $defaultFontSize): array
    {
        $items = [];
        $bold = false;
        $italic = false;
        $listDepth = 0;
        /** @var list<bool> $orderedStack */
        $orderedStack = [];
        /** @var list<int> $counterStack */
        $counterStack = [];

        $tokens = preg_split('/(<[^>]+>)/', $html, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY);
        if (! is_array($tokens)) {
            return [];
        }

        /** @var string|null $inHeading */
        $inHeading = null;
        /** @var bool $inLi */
        $inLi = false;
        $buffer = '';

        $flush = static function () use (&$items, &$buffer, &$inHeading, &$inLi, &$bold, &$italic, &$listDepth, &$orderedStack, &$counterStack, $defaultFont, $defaultFontSize): void {
            $text = trim(self::decodeEntities($buffer));
            $buffer = '';
            if ($text === '') {
                return;
            }
            if (is_string($inHeading)) {
                $items[] = [
                    'type' => 'text',
                    'text' => $text,
                    'font' => self::fontVariant($defaultFont, true, false),
                    'size' => self::HEADING_SIZES[$inHeading],
                    'indent' => 0.0,
                ];

                return;
            }
            if ($inLi === true) {
                $isOrdered = $orderedStack !== [] && end($orderedStack) === true;
                $idx = count($counterStack) - 1;
                if ($idx >= 0) {
                    $counterStack[$idx]++;
                    $num = $counterStack[$idx];
                } else {
                    $num = 1;
                }
                $prefix = $isOrdered ? "{$num}. " : '* ';
                $items[] = [
                    'type' => 'text',
                    'text' => $prefix.$text,
                    'font' => self::fontVariant($defaultFont, $bold, $italic),
                    'size' => $defaultFontSize,
                    'indent' => $listDepth * 20.0,
                ];

                return;
            }
            $items[] = [
                'type' => 'text',
                'text' => $text,
                'font' => self::fontVariant($defaultFont, $bold, $italic),
                'size' => $defaultFontSize,
                'indent' => 0.0,
            ];
        };

        foreach ($tokens as $tok) {
            if (! str_starts_with($tok, '<')) {
                $buffer .= $tok;

                continue;
            }
            $inner = trim(substr($tok, 1, -1));
            $closing = str_starts_with($inner, '/');
            $tagName = strtolower((string) (preg_match('/^\/?\s*(\w+)/', $inner, $m) ? $m[1] : ''));
            if ($tagName === '') {
                continue;
            }

            if ($tagName === 'br') {
                $flush();
                $items[] = ['type' => 'br', 'text' => '', 'font' => $defaultFont, 'size' => $defaultFontSize, 'indent' => 0.0];
            } elseif ($tagName === 'hr') {
                $flush();
                $items[] = ['type' => 'hr', 'text' => '', 'font' => $defaultFont, 'size' => $defaultFontSize, 'indent' => 0.0];
            } elseif (isset(self::HEADING_SIZES[$tagName])) {
                $flush();
                $inHeading = $closing ? null : $tagName;
            } elseif ($tagName === 'p') {
                $flush();
            } elseif ($tagName === 'b' || $tagName === 'strong') {
                $flush();
                $bold = ! $closing;
            } elseif ($tagName === 'i' || $tagName === 'em') {
                $flush();
                $italic = ! $closing;
            } elseif ($tagName === 'ul' || $tagName === 'ol') {
                $flush();
                if (! $closing) {
                    $listDepth++;
                    $orderedStack[] = $tagName === 'ol';
                    $counterStack[] = 0;
                } else {
                    $listDepth = max(0, $listDepth - 1);
                    array_pop($orderedStack);
                    array_pop($counterStack);
                }
            } elseif ($tagName === 'li') {
                $flush();
                $inLi = ! $closing;
            }
        }
        $flush();

        return $items;
    }

    private static function textToStream(string $text, float $pageHeight): string
    {
        $lines = array_values(array_filter(array_map('trim', explode("\n", $text)), static fn (string $l): bool => $l !== ''));
        $y = $pageHeight - 72.0;
        $cmds = [];
        foreach ($lines as $line) {
            $y -= 14.4;
            $cmds[] = sprintf('BT /F1 12.00 Tf 72.00 %.2F Td (%s) Tj ET', max(36.0, $y), PdfKitCodec::escapePdfString($line));
        }

        return implode("\n", $cmds);
    }

    private static function decodeEntities(string $text): string
    {
        return strtr($text, [
            '&amp;' => '&',
            '&lt;' => '<',
            '&gt;' => '>',
            '&quot;' => '"',
            '&#39;' => "'",
            '&nbsp;' => ' ',
        ]);
    }

    private static function fontVariant(string $base, bool $bold, bool $italic): string
    {
        if ($base === 'Helvetica') {
            return match (true) {
                $bold && $italic => 'Helvetica-BoldOblique',
                $bold => 'Helvetica-Bold',
                $italic => 'Helvetica-Oblique',
                default => 'Helvetica',
            };
        }
        if ($base === 'Times-Roman') {
            return match (true) {
                $bold && $italic => 'Times-BoldItalic',
                $bold => 'Times-Bold',
                $italic => 'Times-Italic',
                default => 'Times-Roman',
            };
        }
        if ($base === 'Courier') {
            return match (true) {
                $bold && $italic => 'Courier-BoldOblique',
                $bold => 'Courier-Bold',
                $italic => 'Courier-Oblique',
                default => 'Courier',
            };
        }

        return $base;
    }

    private static function fontKey(string $font): string
    {
        return match ($font) {
            'Helvetica-Bold' => 'F2',
            'Helvetica-Oblique' => 'F3',
            'Helvetica-BoldOblique' => 'F4',
            'Times-Roman' => 'F5',
            'Times-Bold' => 'F6',
            'Times-Italic' => 'F7',
            'Times-BoldItalic' => 'F8',
            'Courier' => 'F9',
            'Courier-Bold' => 'F10',
            'Courier-Oblique' => 'F11',
            'Courier-BoldOblique' => 'F12',
            default => 'F1',
        };
    }
}
