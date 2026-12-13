<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HostedService;
use Molecule\Core\HostedServiceError;
use Molecule\Core\Uptime;
use Molecule\Core\UptimeProvider;
use stdClass;

/**
 * @phpstan-import-type UptimeProbeResult from UptimeProvider
 */
final readonly class HostedUptime implements UptimeProvider
{
    public const string DEFAULT_SERVICES_URL = 'https://api.molecule.dev/api/v1/services';

    public const array MONITOR_LIMITS = [
        'minIntervalSeconds' => 60,
        'maxIntervalSeconds' => 86_400,
        'maxHistoryLimit' => 500,
    ];

    private const array HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:uptime" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond your own provider (e.g. @molecule/api-uptime-fetch).",
        404 => 'No such monitor for this project '."\u{2014}".' list your monitors and use their ids.',
        413 => 'The URL is limited to 2,048 characters and the probe budget (timeoutMs) to 30,000.',
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
    ];

    public string $name;

    private HostedService $service;

    /** @param array{apiKey?:?string,servicesUrl?:?string,timeoutMs?:int} $config */
    public function __construct(array $config = [], ClientInterface $client = new Client)
    {
        $this->name = 'molecule';
        $this->service = new HostedService($config + ['timeoutMs' => 45_000], $client);
    }

    /** @return list<array{key:string,description:string,helpUrl:string,required:bool,example:string}> */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'MOLECULE_API_KEY',
                'description' => "molecule.dev project API key \u{2014} Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
                'helpUrl' => 'https://www.molecule.dev',
                'required' => true,
                'example' => 'mk_...',
            ],
        ];
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return UptimeProbeResult
     */
    public function probe(array $spec): array
    {
        $checked = Uptime::validateProbeSpec($spec);
        if (! $checked['ok']) {
            throw new HostedServiceError($checked['message'], 400, 'hostedServices.error.invalidInput');
        }

        $result = $this->service->post('uptime/probe', $checked['spec'], self::HINTS);
        if (! is_string($result['status'] ?? null) || ! is_string($result['checkedAt'] ?? null)) {
            throw new HostedServiceError('molecule.dev returned no probe verdict.', 502, 'hostedServices.error.upstreamFailed');
        }

        /** @var UptimeProbeResult */
        return $result;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function scheduleMonitor(array $input): array
    {
        $interval = $input['intervalSeconds'] ?? null;
        if (
            ! self::isWholeNumber($interval)
            || $interval < self::MONITOR_LIMITS['minIntervalSeconds']
            || $interval > self::MONITOR_LIMITS['maxIntervalSeconds']
        ) {
            throw new HostedServiceError(
                '"intervalSeconds" must be a whole number between '.self::MONITOR_LIMITS['minIntervalSeconds'].' and '.self::MONITOR_LIMITS['maxIntervalSeconds'].'.',
                400,
                'hostedServices.error.invalidInput',
            );
        }

        $checked = Uptime::validateProbeSpec($input);
        if (! $checked['ok']) {
            throw new HostedServiceError($checked['message'], 400, 'hostedServices.error.invalidInput');
        }

        /** @var array<string,mixed> $body */
        $body = $checked['spec'];
        $body['intervalSeconds'] = (int) $interval;
        if (array_key_exists('id', $input) && $input['id'] !== null) {
            $body['id'] = $input['id'];
        }
        if (array_key_exists('alertPush', $input)) {
            $body['alertPush'] = $input['alertPush'];
        }
        if (array_key_exists('paused', $input) && $input['paused'] !== null) {
            $body['paused'] = $input['paused'];
        }

        $out = $this->service->post('uptime/schedule', $body, self::HINTS);
        if (! is_array($out['monitor'] ?? null) || empty($out['monitor']['id'])) {
            throw new HostedServiceError('molecule.dev returned no monitor.', 502, 'hostedServices.error.upstreamFailed');
        }

        return $out['monitor'];
    }

    /** @return list<array<string,mixed>> */
    public function listMonitors(): array
    {
        $out = $this->service->post('uptime/monitors', new stdClass, self::HINTS);

        return is_array($out['monitors'] ?? null) ? array_values($out['monitors']) : [];
    }

    /** @return array<string,mixed> */
    public function monitorHistory(string $monitorId, int $limit = 100): array
    {
        if ($monitorId === '') {
            throw new HostedServiceError('"monitorId" is required.', 400, 'hostedServices.error.invalidInput');
        }
        if ($limit < 1 || $limit > self::MONITOR_LIMITS['maxHistoryLimit']) {
            throw new HostedServiceError(
                '"limit" must be a whole number between 1 and '.self::MONITOR_LIMITS['maxHistoryLimit'].'.',
                400,
                'hostedServices.error.invalidInput',
            );
        }

        /** @var array<string,mixed> */
        return $this->service->post('uptime/history', ['monitorId' => $monitorId, 'limit' => $limit], self::HINTS);
    }

    /** @return array{removed:bool,id:string} */
    public function removeMonitor(string $id): array
    {
        if ($id === '') {
            throw new HostedServiceError('"id" is required.', 400, 'hostedServices.error.invalidInput');
        }

        /** @var array{removed:bool,id:string} */
        return $this->service->post('uptime/remove', ['id' => $id], self::HINTS);
    }

    private static function isWholeNumber(mixed $value): bool
    {
        return is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value);
    }
}
