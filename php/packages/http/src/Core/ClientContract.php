<?php

declare(strict_types=1);

namespace Molecule\Core;

interface ClientContract
{
    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function request(string $url, array $options = []): array;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function get(string $url, array $options = []): array;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function post(string $url, mixed $body = null, array $options = []): array;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function patch(string $url, mixed $body = null, array $options = []): array;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function put(string $url, mixed $body = null, array $options = []): array;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function delete(string $url, array $options = []): array;
}
