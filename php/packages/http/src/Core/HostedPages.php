<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract readonly class HostedPages extends HostedProvider
{
    protected const int TIMEOUT = 60000;

    protected function checkUrl(string $name, string $url): void
    {
        $parts = parse_url($url);
        if (empty($parts['host']) || ! in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true) || preg_match('/\s/', $parts['host'])) {
            $this->invalid('"'.$name.'" must be an absolute http(s) URL.');
        }
    }

    /** @param array<string,mixed> $source
     * @return array<string,string> */
    protected function plan(array $source): array
    {
        $url = $source['url'] ?? null;
        $html = $source['html'] ?? null;
        if (is_string($url) === is_string($html)) {
            $this->invalid('Pass exactly one of "url" or "html".');
        }
        if (is_string($url)) {
            if ($url === '' || $this->length($url) > 2048) {
                $this->invalid('"url" must be 1-2048 characters.');
            }
            $this->checkUrl('url', $url);

            return compact('url');
        }
        if ($html === '') {
            $this->invalid('"html" must be non-empty text.');
        }
        $n = $this->length($html);
        if ($n > 2000000) {
            $this->oversized('"html" is '.$n.' characters; the limit is 2000000.');
        }

        return compact('html');
    }

    /** @param array<string,mixed> $options */
    protected function integer(array $options, string $field, int $minimum, int $maximum): void
    {
        if (! array_key_exists($field, $options)) {
            return;
        }
        $n = $options[$field];
        if (! is_int($n) || $n < $minimum || $n > $maximum) {
            $this->invalid('"options.'.$field.'" must be an integer from '.$minimum.' to '.$maximum.'.');
        }
    }
}
