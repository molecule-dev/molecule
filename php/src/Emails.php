<?php

declare(strict_types=1);

namespace Molecule;

use LogicException;
use Molecule\Catalogs\Locales;
use Molecule\Contracts\EmailTransport;

final readonly class Emails
{
    public function __construct(private Bonds $bonds)
    {
        $bonds->expectBond('email');
    }

    public function setTransport(EmailTransport $transport): void
    {
        $this->bonds->bond('email', $transport);
    }

    public function hasTransport(): bool
    {
        return $this->bonds->isBonded('email');
    }

    public function getTransport(): EmailTransport
    {
        $transport = $this->bonds->get('email');
        if (! $transport instanceof EmailTransport) {
            $key = 'emails.error.noProvider';
            $default = (new Locales('@molecule/api-locales-emails'))->t($key);
            throw new LogicException($this->bonds->get('i18n')?->t($key, null, ['defaultValue' => $default]) ?? $default);
        }

        return $transport;
    }

    /**
     * @param  array<string,mixed>  $message
     * @return array<string,mixed>
     */
    public function sendMail(array $message): array
    {
        return $this->getTransport()->sendMail($message);
    }
}
