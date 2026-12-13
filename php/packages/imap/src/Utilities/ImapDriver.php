<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Minimal structural IMAP driver contract mirroring `ImapFlowLike` in
 * `@molecule/api-imap`.
 */
interface ImapDriver
{
    public function connect(): void;

    public function logout(): void;

    public function close(): void;

    /**
     * @return list<array<string,mixed>>
     */
    public function list(): array;

    public function mailboxOpen(string $path): void;

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return list<int>|false
     */
    public function search(array $query, array $options = []): array|false;

    /**
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>|false
     */
    public function fetchOne(string $seq, array $query, array $options = []): array|false;

    /**
     * @param  list<int>|string  $range
     * @param  array<string,mixed>  $query
     * @param  array<string,mixed>  $options
     * @return list<array<string,mixed>>
     */
    public function fetchAll(array|string $range, array $query, array $options = []): array;

    /**
     * @param  list<int>  $range
     * @param  list<string>  $flags
     * @param  array<string,mixed>  $options
     */
    public function messageFlagsAdd(array $range, array $flags, array $options = []): bool;

    /**
     * @param  list<int>  $range
     * @param  list<string>  $flags
     * @param  array<string,mixed>  $options
     */
    public function messageFlagsRemove(array $range, array $flags, array $options = []): bool;

    /**
     * @param  list<int>  $range
     * @param  array<string,mixed>  $options
     */
    public function messageMove(array $range, string $destination, array $options = []): void;

    /**
     * @param  list<int>  $range
     * @param  array<string,mixed>  $options
     */
    public function messageDelete(array $range, array $options = []): bool;

    /**
     * @param  list<string>  $parts
     * @param  array<string,mixed>  $options
     * @return array<int|string,array{meta:array<string,mixed>,content:?string}>
     */
    public function downloadMany(int $range, array $parts, array $options = []): array;
}
