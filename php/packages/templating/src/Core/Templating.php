<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Templating extends Service
{
    protected function category(): string
    {
        return 'templating';
    }

    protected function missing(): string
    {
        return 'Template provider not configured. Call setProvider() first.';
    }

    public function render(mixed $template, mixed $data, mixed $options = null): mixed
    {
        return $this->forward('render', $template, $data, $options);
    }

    public function compile(mixed $template): mixed
    {
        return $this->forward('compile', $template);
    }

    public function renderCompiled(mixed $compiled, mixed $data): mixed
    {
        return $this->forward('renderCompiled', $compiled, $data);
    }

    public function registerHelper(mixed $name, mixed $fn): void
    {
        $this->forward('registerHelper', $name, $fn);
    }

    public function registerPartial(mixed $name, mixed $template): void
    {
        $this->forward('registerPartial', $name, $template);
    }
}
