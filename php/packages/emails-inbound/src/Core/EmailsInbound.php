<?php

declare(strict_types=1);

namespace Molecule\Core;

final readonly class EmailsInbound extends Service
{
    protected function category(): string
    {
        return 'emails-inbound';
    }

    protected function missing(): string
    {
        return "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider).";
    }

    public function parseWebhookPayload(mixed $headers, mixed $body): mixed
    {
        return $this->forward('parseWebhookPayload', $headers, $body);
    }

    public function verifySignature(mixed $headers, mixed $body): mixed
    {
        return $this->forward('verifySignature', $headers, $body);
    }

    public function replyTo(mixed $email, mixed $reply): mixed
    {
        if (! $this->supportsReply()) {
            throw new \LogicException('Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead.');
        }

        return $this->forward('replyTo', $email, $reply);
    }

    public function supportsReply(): bool
    {
        $provider = $this->getProvider();

        return is_callable([$provider, 'replyTo']) && is_callable([$provider, 'supportsReply']) && $provider->supportsReply();
    }
}
