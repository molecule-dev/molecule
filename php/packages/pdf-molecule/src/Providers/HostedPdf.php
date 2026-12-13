<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedBinary;
use Smalot\PdfParser\Parser;

final readonly class HostedPdf extends HostedBinary
{
    protected const int TIMEOUT = 60000;

    /** @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function render(string $html, ?array $options = null): array
    {
        if ($html === '') {
            $this->invalid('"html" must be non-empty text.');
        }
        $n = $this->length($html);
        if ($n > 2000000) {
            $this->oversized("The HTML is $n characters; the limit is 2000000.");
        }

        return $this->send('pdf/from-html', ['html' => $html] + ($options === null ? [] : ['options' => (object) $options]));
    }

    /** @param array<string,mixed>|null $options */
    public function fromHTML(string $html, ?array $options = null): string
    {
        return $this->decode($this->render($html, $options));
    }

    public function fromTemplate(): never
    {
        $this->invalid('The hosted PDF service does not serve template interpolation — build the HTML yourself (HTML-escape every interpolated value) and call fromHTML.');
    }

    /** @param array<array-key,mixed> $pdfs */
    public function merge(array $pdfs): string
    {
        if (! $pdfs || ! array_is_list($pdfs)) {
            $this->invalid('"pdfs" must be a non-empty array of PDF buffers.');
        }
        if (count($pdfs) > 20) {
            $this->oversized(count($pdfs).' documents is over the limit of 20.');
        }
        $total = 0;
        foreach ($pdfs as $pdf) {
            if (! is_string($pdf) || $pdf === '') {
                $this->invalid('Every entry of "pdfs" must be non-empty PDF bytes.');
            }
            $size = strlen($pdf);
            if ($size > self::LIMIT) {
                $this->oversized("A document is $size bytes; the per-document limit is 8388608.");
            }
            $total += $size;
        }
        if ($total > 25165824) {
            $this->oversized("The merge totals $total bytes; the limit is 25165824.");
        }

        return $this->decode($this->send('pdf/merge', ['pdfs' => array_map('base64_encode', $pdfs)]));
    }

    /** @param array<string,mixed>|null $options */
    public function addWatermark(string $pdf, string $text, ?array $options = null): string
    {
        if ($pdf === '') {
            $this->invalid('"pdf" must be non-empty PDF bytes.');
        }
        $size = strlen($pdf);
        if ($size > self::LIMIT) {
            $this->oversized("The document is $size bytes; the limit is 8388608.");
        }
        if (mb_trim($text) === '' || $this->length($text) > 200) {
            $this->invalid('"text" must be 1-200 characters.');
        }

        return $this->decode($this->send('pdf/watermark', ['pdf' => base64_encode($pdf), 'text' => $text] + ($options === null ? [] : ['options' => (object) $options])));
    }

    public function getPageCount(string $pdf): int
    {
        return count((new Parser)->parseContent($pdf)->getPages());
    }

    /** @return array<string,mixed> */
    public function getMetadata(string $pdf): array
    {
        $doc = (new Parser)->parseContent($pdf);
        $output = ['pageCount' => count($doc->getPages())];
        $details = $doc->getDetails();
        foreach (['Title', 'Author', 'Subject', 'Creator', 'CreationDate', 'ModDate'] as $key) {
            if (! isset($details[$key])) {
                continue;
            }
            $value = $details[$key];
            if (str_ends_with($key, 'Date')) {
                $value = (new \DateTimeImmutable($value))->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
            }
            $output[$key === 'ModDate' ? 'modificationDate' : lcfirst($key)] = $value;
        }

        return $output;
    }
}
