<?php

declare(strict_types=1);

namespace Molecule\Utilities;

/**
 * Minimal SMTP transport contract implemented by {@see SocketSmtpTransport}
 * and injectable fakes in tests.
 */
interface SmtpTransport
{
    /**
     * Perform a handshake/authentication check against the SMTP server.
     */
    public function verify(): void;

    /**
     * Send a single message over the SMTP transport.
     *
     * @param  array<string,mixed>  $options
     * @return array{
     *     messageId?:string,
     *     accepted?:list<string|array{address:string}>,
     *     rejected?:list<string|array{address:string}>,
     *     response?:string
     * }
     */
    public function sendMail(array $options): array;

    /**
     * Release any open transport sockets.
     */
    public function close(): void;
}
