<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Content extends Service
{
    protected function category(): string
    {
        return 'content';
    }

    protected function missing(): string
    {
        return "Content provider not configured. Bond one first using bond('content', provider).";
    }

    public function parseContent(mixed $input, mixed $options = null): mixed
    {
        return $this->forward('parse', $input, $options);
    }

    public function readContentDirectory(mixed $dir, mixed $options = null): mixed
    {
        return $this->forward('readDirectory', $dir, $options);
    }

    public static function isContentValidationError(mixed $error): bool
    {
        $fields = is_object($error) ? get_object_vars($error) : $error;

        return is_array($fields) && ($fields['code'] ?? null) === 'CONTENT_VALIDATION' && is_string($fields['path'] ?? null);
    }
}
