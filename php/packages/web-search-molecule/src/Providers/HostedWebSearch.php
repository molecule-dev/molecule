<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;

final readonly class HostedWebSearch extends HostedProvider
{
    private const LIMIT = 'Queries are limited to 400 characters.';

    /** @param array<string,mixed>|null $options
     * @return array<mixed> */
    public function search(string $query, ?array $options = null): array
    {
        $n = $this->length($query);
        if ($n > 400) {
            $this->oversized("The query is $n characters. ".self::LIMIT);
        }
        $body = compact('query');
        if (isset($options['count'])) {
            $body['count'] = $options['count'];
        }
        foreach (['country', 'searchLang'] as $field) {
            if (! empty($options[$field])) {
                $body[$field] = $options[$field];
            }
        }

        return $this->call('web-search/search', $body, 'web-search', 'search', self::LIMIT);
    }
}
