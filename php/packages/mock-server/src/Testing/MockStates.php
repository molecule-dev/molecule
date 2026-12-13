<?php

declare(strict_types=1);

namespace Molecule\Testing;

/**
 * Response state helpers matching `@molecule/api-mock-server`.
 */
final class MockStates
{
    public const int MAX_MOCK_DELAY_MS = 60000;

    /** @var array<string,array{state:string,statusCode?:int}> */
    public const array DEFAULT_STATES = [
        'success' => ['state' => 'success'],
        'empty' => ['state' => 'empty'],
        'error' => ['state' => 'error', 'statusCode' => 500],
        'unauthorized' => ['state' => 'unauthorized', 'statusCode' => 401],
    ];

    /** @param array{state:string,delay?:int,statusCode?:int} $state */
    public static function getStatusCode(array $state, string $method): int
    {
        if (! empty($state['statusCode'])) {
            return $state['statusCode'];
        }
        $upper = strtoupper($method);

        return match ($state['state']) {
            'success' => match ($upper) {
                'POST' => 201,
                'DELETE' => 204,
                default => 200,
            },
            'empty' => 200,
            'error' => 500,
            'unauthorized' => 401,
            default => 200,
        };
    }

    /**
     * @param  array{state:string,delay?:int,statusCode?:int}  $state
     * @param  array{successResponse:mixed,emptyResponse:mixed,errorResponse:array{error:string}}  $fixture
     */
    public static function getResponseBody(array $state, string $method, array $fixture): mixed
    {
        $upper = strtoupper($method);

        return match ($state['state']) {
            'success' => $upper === 'DELETE' ? null : $fixture['successResponse'],
            'empty' => $fixture['emptyResponse'],
            'error' => $fixture['errorResponse'],
            'unauthorized' => ['error' => 'Unauthorized'],
            default => $fixture['successResponse'],
        };
    }

    /** @return array{state:string,statusCode?:int} */
    public static function parseState(string $stateStr): array
    {
        $normalized = strtolower(trim($stateStr));

        return self::DEFAULT_STATES[$normalized] ?? self::DEFAULT_STATES['success'];
    }
}
