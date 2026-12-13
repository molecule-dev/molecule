<?php

declare(strict_types=1);

namespace Molecule\Core;

use InvalidArgumentException;
use LogicException;
use Molecule\Bonds;

final readonly class ModelHosting
{
    public const string BOND_TYPE = 'model-hosting';

    public const string ENDPOINT_NAME_RE = '/^[a-z][a-z0-9-]{0,48}[a-z0-9]$/D';

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $bonds->expectBond(self::BOND_TYPE);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public function setProvider(string|object $nameOrProvider, ?object $provider = null): void
    {
        if (is_string($nameOrProvider)) {
            if ($provider === null) {
                throw new LogicException('A named registration requires a provider.');
            }
            $this->bonds->bond(self::BOND_TYPE, $nameOrProvider, $provider);
            if (! $this->bonds->isBonded(self::BOND_TYPE)) {
                $this->bonds->bond(self::BOND_TYPE, $provider);
            }

            return;
        }

        $this->bonds->bond(self::BOND_TYPE, $nameOrProvider);
    }

    public function getProvider(): ?object
    {
        $singleton = $this->bonds->get(self::BOND_TYPE);
        if (is_object($singleton)) {
            return $singleton;
        }

        $named = $this->getAllProviders();

        return count($named) === 1 ? array_values($named)[0] : null;
    }

    public function getProviderByName(string $name): ?object
    {
        $provider = $this->bonds->get(self::BOND_TYPE, $name);

        return is_object($provider) ? $provider : null;
    }

    /** @return array<string,object> */
    public function getAllProviders(): array
    {
        /** @var array<string,object> */
        return $this->bonds->getAll(self::BOND_TYPE);
    }

    public function hasProvider(?string $name = null): bool
    {
        return $name !== null && $name !== ''
            ? $this->bonds->isBonded(self::BOND_TYPE, $name)
            : $this->getProvider() !== null;
    }

    public function requireProvider(): object
    {
        $found = $this->getProvider();
        if ($found !== null) {
            return $found;
        }

        throw new LogicException($this->i18n->t('model-hosting.error.noProvider', null, [
            'defaultValue' => 'Model hosting provider not configured. Bond a model-hosting provider (Cloud Run, Modal, RunPod, Koyeb or Docker) first.',
        ]));
    }

    /**
     * @param  array<string,mixed>  $spec
     * @param  array{accelerators:list<string>,regions:list<string>,scaleToZero:bool,idleTimeoutRange:array{0:int|float,1:int|float},platformAuth:bool,coldStartHint?:string}  $capabilities
     */
    public static function assertDeployable(array $spec, array $capabilities, string $providerName): void
    {
        $fail = static function (string $why) use ($providerName): never {
            throw new InvalidArgumentException("model-hosting ({$providerName}): {$why}");
        };

        $name = $spec['name'] ?? '';
        if (! is_string($name) || preg_match(self::ENDPOINT_NAME_RE, $name) !== 1) {
            $rendered = is_scalar($name) ? (string) $name : '';
            $fail("name \"{$rendered}\" must be 2\u{2013}50 lowercase letters, digits or \"-\", starting with a letter");
        }

        $image = $spec['image'] ?? null;
        if (! is_string($image) || trim($image) === '') {
            $fail('image is required');
        }

        $port = $spec['port'] ?? null;
        if (! self::isWholeNumber($port) || $port < 1 || $port > 65535) {
            $renderedPort = is_scalar($port) ? (string) $port : '';
            $fail("port {$renderedPort} is not a valid port");
        }

        $healthPath = $spec['healthPath'] ?? null;
        if (! is_string($healthPath) || ! str_starts_with($healthPath, '/')) {
            $fail('healthPath must start with "/"');
        }

        /** @var array<string,mixed> $scaling */
        $scaling = is_array($spec['scaling'] ?? null) ? $spec['scaling'] : [];
        $minInstances = $scaling['minInstances'] ?? null;
        $maxInstances = $scaling['maxInstances'] ?? null;
        $idleTimeoutSeconds = $scaling['idleTimeoutSeconds'] ?? null;

        if (! self::isWholeNumber($minInstances) || $minInstances < 0) {
            $fail("scaling.minInstances must be \u{2265} 0");
        }
        if (! self::isWholeNumber($maxInstances) || $maxInstances < max(1, $minInstances)) {
            $fail("scaling.maxInstances must be \u{2265} 1 and \u{2265} minInstances");
        }
        if ($minInstances === 0 && ! $capabilities['scaleToZero']) {
            $fail("this provider cannot scale to zero \u{2014} set scaling.minInstances \u{2265} 1");
        }

        [$lo, $hi] = $capabilities['idleTimeoutRange'];
        if ((! is_int($idleTimeoutSeconds) && ! is_float($idleTimeoutSeconds)) || $idleTimeoutSeconds < $lo || $idleTimeoutSeconds > $hi) {
            $fail("scaling.idleTimeoutSeconds must be between {$lo} and {$hi} here");
        }

        /** @var array<string,mixed> $accelerator */
        $accelerator = is_array($spec['accelerator'] ?? null) ? $spec['accelerator'] : [];
        $kind = $accelerator['kind'] ?? null;

        if ($kind === 'cpu' && ! in_array('cpu', $capabilities['accelerators'], true)) {
            $fail("this provider has no CPU-only instances \u{2014} ask for a GPU");
        }
        if ($kind === 'gpu') {
            $minVramGb = $accelerator['minVramGb'] ?? null;
            if ((! is_int($minVramGb) && ! is_float($minVramGb)) || ! ($minVramGb > 0)) {
                $fail('accelerator.minVramGb must be > 0');
            }
            $hasGpu = array_any($capabilities['accelerators'], static fn (string $a): bool => $a !== 'cpu');
            if (! $hasGpu) {
                $fail('this provider has no GPUs');
            }
        }

        $access = $spec['access'] ?? null;
        $serverEnforcesAuth = ! empty($spec['serverEnforcesAuth']);
        if ($access === 'private' && ! $capabilities['platformAuth'] && ! $serverEnforcesAuth) {
            $fail("access \"private\" needs serverEnforcesAuth: true here \u{2014} this provider has no endpoint auth of its own, so the model server must check a key you pass in secretEnv");
        }
    }

    private static function isWholeNumber(mixed $value): bool
    {
        return is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value);
    }
}
