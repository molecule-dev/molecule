<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract readonly class HostedBinary extends HostedProvider
{
    protected const int LIMIT = 8388608;

    /** @param array<string,mixed> $body
     * @return array<string,mixed> */
    protected function send(string $path, array $body): array
    {
        $pdf = str_starts_with($path, 'pdf/');
        $scope = $pdf ? 'pdf' : 'image';
        $provider = $pdf ? 'PDF provider (e.g. @molecule/api-pdf-puppeteer).' : 'image provider (e.g. @molecule/api-image-sharp).';

        return $this->service->post($path, $body, [
            401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:'.$scope.'" scope, and not revoked.',
            402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond your own $provider",
            413 => $pdf ? 'HTML is limited to 2,000,000 characters, documents to 8 MB, merges to 20 documents.' : 'Images are limited to 8 MB and pipelines to 6 operations.',
            429 => 'Too many requests for this project right now. Slow down and retry.',
            503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
        ]);
    }

    /** @param array<string,mixed> $result */
    protected function decode(array $result): string
    {
        $decoded = isset($result['data']) && is_string($result['data']) ? base64_decode($result['data'], true) : false;
        if ($decoded === false) {
            throw new HostedServiceError('Invalid binary response.', 502);
        }

        return $decoded;
    }
}
