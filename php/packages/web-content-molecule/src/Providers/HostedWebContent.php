<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedPages;
use Molecule\Core\HostedServiceError;

final readonly class HostedWebContent extends HostedPages
{
    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:web-content" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond your own provider (e.g. @molecule/api-web-content-readability).",
        413 => 'HTML is limited to 2,000,000 characters, the URL to 2,048, and the returned content to 500,000.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.', ];

    /** @param array<string,mixed> $source
     * @param array<string,mixed>|null $options
     * @return array<mixed> */
    public function fetch(array $source, ?array $options = null): array
    {
        return $this->read('fetch', $source, $options);
    }

    /** @param array<string,mixed> $source
     * @param array<string,mixed>|null $options
     * @return array<mixed> */
    public function extract(array $source, ?array $options = null): array
    {
        return $this->read('extract', $source, $options);
    }

    /** @param array<string,mixed> $source
     * @param array<string,mixed>|null $options
     * @return array<mixed> */
    private function read(string $action, array $source, ?array $options): array
    {
        $body = $this->plan($source);
        if (isset($source['baseUrl'])) {
            $this->checkUrl('baseUrl', $source['baseUrl']);
            if (isset($body['html'])) {
                $body['baseUrl'] = $source['baseUrl'];
            }
        }
        if ($options !== null) {
            $out = [];
            foreach (['mode' => ['raw', 'browser'], 'format' => ['markdown', 'text']] as $key => $values) {
                if (! array_key_exists($key, $options)) {
                    continue;
                }
                if (! in_array($options[$key], $values, true)) {
                    $this->invalid('"options.'.$key.'" must be "'.$values[0].'" or "'.$values[1].'".');
                }
                $out[$key] = $options[$key];
            }
            if (array_key_exists('includeLinks', $options)) {
                if (! is_bool($options['includeLinks'])) {
                    $this->invalid('"options.includeLinks" must be a boolean.');
                }
                $out['includeLinks'] = $options['includeLinks'];
            }
            $this->integer($options, 'settleMs', 0, 5000);
            if (isset($options['settleMs'])) {
                $out['settleMs'] = $options['settleMs'];
            }
            $body['options'] = (object) $out;
        }
        if (! isset($body[$action === 'fetch' ? 'url' : 'html'])) {
            $this->invalid('Pass exactly one of "url" or "html".');
        }
        $data = $this->service->post('web-content/'.$action, $body, self::HINTS);
        if (! is_string($data['content'] ?? null)) {
            throw new HostedServiceError('molecule.dev returned no content.', 502, 'hostedServices.error.upstreamFailed');
        }

        return $data;
    }
}
