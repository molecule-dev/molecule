<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class DocumentText extends Service
{
    protected function category(): string
    {
        return 'document-text';
    }

    protected function missing(): string
    {
        return 'Document text provider not configured. Call setProvider() first.';
    }

    public function extractDocumentText(mixed $input, mixed $options = null): mixed
    {
        return $this->forward('extract', $input, $options);
    }
}
