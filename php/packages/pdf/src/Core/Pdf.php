<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Pdf extends Service
{
    protected function category(): string
    {
        return 'pdf';
    }

    protected function missing(): string
    {
        return 'PDF provider not configured. Call setProvider() first.';
    }

    public function fromHTML(mixed $html, mixed $options = null): mixed
    {
        return $this->forward('fromHTML', $html, $options);
    }

    public function fromTemplate(mixed $template, mixed $data, mixed $options = null): mixed
    {
        return $this->forward('fromTemplate', $template, $data, $options);
    }

    public function merge(mixed $pdfs): mixed
    {
        return $this->forward('merge', $pdfs);
    }

    public function addWatermark(mixed $pdf, mixed $text, mixed $options = null): mixed
    {
        return $this->forward('addWatermark', $pdf, $text, $options);
    }

    public function getPageCount(mixed $pdf): mixed
    {
        return $this->forward('getPageCount', $pdf);
    }

    public function getMetadata(mixed $pdf): mixed
    {
        if (! is_callable([$this->getProvider(), 'getMetadata'])) {
            throw new \LogicException('The bonded PDF provider does not support metadata extraction.');
        }

        return $this->forward('getMetadata', $pdf);
    }

    public function toImages(mixed $pdf, mixed $options = null): mixed
    {
        if (! is_callable([$this->getProvider(), 'toImages'])) {
            throw new \LogicException('The bonded PDF provider does not support rendering to images.');
        }

        return $this->forward('toImages', $pdf, $options);
    }
}
