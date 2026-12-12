<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;

abstract readonly class HostedProvider
{
    public string $name;

    protected HostedService $service;

    protected const int TIMEOUT = 15000;

    /** @param array<string,mixed> $config */
    public function __construct(protected array $config = [], ClientInterface $client = new Client)
    {
        $this->service = new HostedService($config + ['timeoutMs' => static::TIMEOUT], $client);
        $this->name = 'molecule';
    }

    protected function length(string $s): int
    {
        return intdiv(strlen(mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')), 2);
    }

    protected function invalid(string $message): never
    {
        throw new HostedServiceError($message, 400, 'hostedServices.error.invalidInput');
    }

    protected function oversized(string $message): never
    {
        throw new HostedServiceError($message, 413, 'hostedServices.error.inputTooLarge');
    }

    /** @param array<string,mixed> $body
     * @return array<mixed> */
    protected function call(string $path, array $body, string $scope, string $kind, string $limit): array
    {
        return $this->service->post($path, $body, [
            401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:'.$scope.'" scope, and not revoked.',
            402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another $kind provider.",
            413 => $limit,
            429 => 'Too many requests for this project right now. Slow down and retry.',
            503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
        ] + ($scope === 'image-generation' ? [400 => 'The prompt or an option was refused by content moderation — reword it and retry.'] : []));
    }
}
