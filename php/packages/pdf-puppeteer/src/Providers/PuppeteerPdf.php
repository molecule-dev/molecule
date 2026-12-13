<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use RangeException;
use RuntimeException;
use Smalot\PdfParser\Parser;

/**
 * Puppeteer-compatible PDFProvider matching `@molecule/api-pdf-puppeteer`.
 */
final class PuppeteerPdf
{
    /** @var list<string> */
    private const array OFFLINE_SCHEMES = ['data', 'blob', 'about'];

    private readonly int $timeout;

    private readonly bool $allowPrivate;

    private readonly string $openDelimiter;

    private readonly string $closeDelimiter;

    /** @var callable(string,array<string,mixed>):string|null */
    private readonly mixed $renderer;

    /** @var callable(string,array{dpi:int,format:string,quality:int,pages:list<int>}):list<string>|null */
    private readonly mixed $rasterizer;

    /**
     * @param  array{
     *   executablePath?:string,
     *   launchArgs?:list<string>,
     *   timeout?:int,
     *   headless?:bool,
     *   reuseBrowser?:bool,
     *   allowPrivateNetworks?:bool,
     *   templateOpenDelimiter?:string,
     *   templateCloseDelimiter?:string
     * }  $config
     * @param  callable(string,array<string,mixed>):string|null  $renderer
     * @param  callable(string,array{dpi:int,format:string,quality:int,pages:list<int>}):list<string>|null  $rasterizer
     */
    public function __construct(array $config = [], ?callable $renderer = null, ?callable $rasterizer = null)
    {
        $this->timeout = $config['timeout'] ?? 30000;
        $this->allowPrivate = ($config['allowPrivateNetworks'] ?? false) === true;
        $this->openDelimiter = $config['templateOpenDelimiter'] ?? '{{';
        $this->closeDelimiter = $config['templateCloseDelimiter'] ?? '}}';
        $this->renderer = $renderer;
        $this->rasterizer = $rasterizer;
    }

    /**
     * Converts Molecule PDFOptions to Puppeteer PDFOptions.
     *
     * @param  array<string,mixed>|null  $options
     * @return array<string,mixed>
     */
    public static function toPuppeteerOptions(?array $options = null): array
    {
        if ($options === null) {
            return ['format' => 'A4'];
        }
        $result = ['format' => is_string($options['format'] ?? null) && $options['format'] !== '' ? $options['format'] : 'A4'];
        if (array_key_exists('landscape', $options) && $options['landscape'] !== null) {
            $result['landscape'] = (bool) $options['landscape'];
        }
        if (isset($options['margin']) && is_array($options['margin'])) {
            $margin = [];
            foreach (['top', 'right', 'bottom', 'left'] as $side) {
                if (isset($options['margin'][$side])) {
                    $margin[$side] = $options['margin'][$side];
                }
            }
            $result['margin'] = $margin;
        }
        if (! empty($options['headerTemplate'])) {
            $result['headerTemplate'] = $options['headerTemplate'];
            $result['displayHeaderFooter'] = true;
        }
        if (! empty($options['footerTemplate'])) {
            $result['footerTemplate'] = $options['footerTemplate'];
            $result['displayHeaderFooter'] = true;
        }
        if (array_key_exists('printBackground', $options) && $options['printBackground'] !== null) {
            $result['printBackground'] = (bool) $options['printBackground'];
        }
        if (! empty($options['width'])) {
            $result['width'] = $options['width'];
        }
        if (! empty($options['height'])) {
            $result['height'] = $options['height'];
        }
        if (! empty($options['pageRanges'])) {
            $result['pageRanges'] = $options['pageRanges'];
        }
        if (array_key_exists('scale', $options) && $options['scale'] !== null) {
            $result['scale'] = $options['scale'];
        }

        return $result;
    }

    /**
     * Evaluates whether a page sub-request URL is permitted by the egress guard.
     *
     * @param  callable(string):bool|null  $admit
     */
    public static function isRequestAllowed(string $url, ?callable $admit = null): bool
    {
        $parsed = parse_url($url);
        if (! is_array($parsed) || empty($parsed['scheme'])) {
            return false;
        }
        if ($admit !== null) {
            return $admit($url);
        }
        $scheme = strtolower($parsed['scheme']);
        if (in_array($scheme, self::OFFLINE_SCHEMES, true)) {
            return true;
        }
        if ($scheme !== 'http' && $scheme !== 'https') {
            return false;
        }
        $host = trim((string) ($parsed['host'] ?? ''), '[]');
        if ($host === '' || strtolower($host) === 'localhost' || str_ends_with(strtolower($host), '.localhost')) {
            return false;
        }
        if (filter_var($host, FILTER_VALIDATE_IP) !== false) {
            return filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false;
        }

        return true;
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

    /** @param array<string,mixed>|null $options */
    public function fromHTML(string $html, ?array $options = null): string
    {
        $puppeteerOpts = self::toPuppeteerOptions($options);
        if ($this->renderer !== null) {
            return ($this->renderer)($html, $puppeteerOpts + ['timeout' => $this->timeout, 'allowPrivateNetworks' => $this->allowPrivate]);
        }

        $text = trim(html_entity_decode(strip_tags($html), ENT_QUOTES | ENT_HTML5, 'UTF-8'));

        return self::buildSimplePdf([['width' => 595.28, 'height' => 841.89, 'text' => $text]]);
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array<string,mixed>|null  $options
     */
    public function fromTemplate(string $template, array $data, ?array $options = null): string
    {
        return $this->fromHTML($this->interpolateTemplate($template, $data), $options);
    }

    /** @param list<string> $pdfs */
    public function merge(array $pdfs): string
    {
        $pages = [];
        foreach ($pdfs as $pdfBytes) {
            foreach (self::extractPages($pdfBytes) as $p) {
                $pages[] = $p;
            }
        }

        return self::buildSimplePdf($pages);
    }

    /**
     * @param  array{fontSize?:int|float,rotation?:int|float,opacity?:float,color?:string}|null  $options
     */
    public function addWatermark(string $pdf, string $text, ?array $options = null): string
    {
        $pages = [];
        foreach (self::extractPages($pdf) as $p) {
            $pages[] = [
                'width' => $p['width'],
                'height' => $p['height'],
                'text' => trim($p['text']."\n".$text),
            ];
        }

        return self::buildSimplePdf($pages);
    }

    public function getPageCount(string $pdf): int
    {
        return count(self::extractPages($pdf));
    }

    /**
     * @return array{pageCount:int,title?:string,author?:string,subject?:string,creator?:string,creationDate?:string,modificationDate?:string}
     */
    public function getMetadata(string $pdf): array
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
        foreach (['CreationDate' => 'creationDate', 'ModDate' => 'modificationDate'] as $src => $dst) {
            if (isset($details[$src]) && is_string($details[$src]) && $details[$src] !== '') {
                try {
                    $meta[$dst] = (new DateTimeImmutable($details[$src]))->format('Y-m-d\TH:i:s.v\Z');
                } catch (\Throwable) {
                }
            }
        }

        return $meta;
    }

    /**
     * @param  array{dpi?:int|float,format?:string,quality?:int|float,pages?:list<int>}|null  $options
     * @return list<string>
     */
    public function toImages(string $pdf, ?array $options = null): array
    {
        $dpi = $options['dpi'] ?? 150;
        if (! is_finite((float) $dpi) || $dpi < 1 || $dpi > 1200) {
            throw new RangeException('PDF rasterization DPI must be between 1 and 1200.');
        }
        $format = ($options['format'] ?? 'png') === 'jpeg' ? 'jpeg' : 'png';
        $quality = $options['quality'] ?? 80;
        if ($format === 'jpeg' && (! is_finite((float) $quality) || $quality < 0 || $quality > 100)) {
            throw new RangeException('JPEG quality must be between 0 and 100.');
        }

        $pagesData = self::extractPages($pdf);
        $numPages = count($pagesData);
        $requested = $options['pages'] ?? ($numPages > 0 ? range(1, $numPages) : []);
        $selected = array_values(array_filter($requested, static fn (int $n): bool => $n >= 1 && $n <= $numPages));

        if ($this->rasterizer !== null) {
            return ($this->rasterizer)($pdf, [
                'dpi' => (int) round((float) $dpi),
                'format' => $format,
                'quality' => (int) round((float) $quality),
                'pages' => $selected,
            ]);
        }

        $out = [];
        $scale = ((float) $dpi) / 96.0;
        foreach ($selected as $pageNum) {
            $p = $pagesData[$pageNum - 1];
            $w = max(1, (int) round($p['width'] * $scale));
            $h = max(1, (int) round($p['height'] * $scale));
            $out[] = self::blankPng($w, $h);
        }

        return $out;
    }

    /** @return list<array{width:float,height:float,text:string}> */
    private static function extractPages(string $pdf): array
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

    /** @param list<array{width:float,height:float,text:string}> $pages */
    private static function buildSimplePdf(array $pages): string
    {
        if ($pages === []) {
            $pages = [['width' => 595.28, 'height' => 841.89, 'text' => '']];
        }
        $objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
        $pageIds = [];
        foreach ($pages as $p) {
            $lines = array_values(array_filter(array_map('trim', explode("\n", $p['text'])), static fn (string $l): bool => $l !== ''));
            $cmds = [];
            $y = $p['height'] - 72.0;
            foreach ($lines as $line) {
                $y -= 14.4;
                $esc = str_replace(['\\', '(', ')'], ['\\\\', '\\(', '\\)'], preg_replace('/[^\x20-\x7E]/', ' ', $line) ?? $line);
                $cmds[] = sprintf('BT /F1 12.00 Tf 72.00 %.2F Td (%s) Tj ET', max(36.0, $y), $esc);
            }
            $stream = implode("\n", $cmds);
            $objects[] = '<< /Length '.strlen($stream)." >>\nstream\n{$stream}\nendstream";
            $contentId = count($objects);
            $objects[] = sprintf(
                '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %.2F %.2F] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>',
                $p['width'],
                $p['height'],
                $contentId,
            );
            $pageIds[] = count($objects);
        }
        $kids = implode(' ', array_map(static fn (int $id): string => "{$id} 0 R", $pageIds));
        $objects[1] = "<< /Type /Pages /Kids [{$kids}] /Count ".count($pageIds).' >>';
        $objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';

        $pdf = "%PDF-1.4\n";
        $offsets = [0];
        foreach ($objects as $idx => $body) {
            $offsets[] = strlen($pdf);
            $pdf .= ($idx + 1)." 0 obj\n{$body}\nendobj\n";
        }
        $xrefPos = strlen($pdf);
        $cnt = count($objects) + 1;
        $pdf .= "xref\n0 {$cnt}\n0000000000 65535 f \n";
        for ($i = 1; $i < $cnt; $i++) {
            $pdf .= sprintf("%010d 00000 n \n", $offsets[$i]);
        }

        return $pdf."trailer\n<< /Size {$cnt} /Root 1 0 R >>\nstartxref\n{$xrefPos}\n%%EOF\n";
    }

    private static function blankPng(int $width, int $height): string
    {
        $row = "\x00".str_repeat("\xFF", $width * 3);
        $compressed = gzcompress(str_repeat($row, $height), 6);
        if (! is_string($compressed)) {
            throw new RuntimeException('Failed to encode raster PNG.');
        }
        $chunk = static fn (string $t, string $d): string => pack('N', strlen($d)).$t.$d.pack('N', crc32($t.$d));

        return "\x89PNG\r\n\x1A\n"
            .$chunk('IHDR', pack('NNCCCCC', $width, $height, 8, 2, 0, 0, 0))
            .$chunk('IDAT', $compressed)
            .$chunk('IEND', '');
    }
}
