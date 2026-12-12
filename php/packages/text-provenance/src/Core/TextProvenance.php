<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class TextProvenance extends Service
{
    protected function category(): string
    {
        return 'text-provenance';
    }

    protected function missing(): string
    {
        return "Text provenance provider not configured. Bond one first using bond('text-provenance', provider).";
    }

    public function attributeText(mixed $input): mixed
    {
        return $this->forward('attribute', $input);
    }
}
