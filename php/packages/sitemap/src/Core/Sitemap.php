<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class Sitemap extends Service
{
    protected function category(): string
    {
        return 'sitemap';
    }

    protected function missing(): string
    {
        return "Sitemap provider not configured. Bond one first using bond('sitemap', provider).";
    }

    /** @param array<string,mixed> $url */
    public function addUrl(array $url): void
    {
        $this->forward('addUrl', $url);
    }

    public function generate(): string
    {
        return $this->forward('generate');
    }

    /** @param list<string> $sitemaps */
    public function generateIndex(array $sitemaps): string
    {
        return $this->forward('generateIndex', $sitemaps);
    }

    /** @param array<string,mixed> $feed */
    public function rss(array $feed): string
    {
        return $this->forward('rss', $feed);
    }

    /** @param array<string,mixed> $feed */
    public function atom(array $feed): string
    {
        return $this->forward('atom', $feed);
    }
}
