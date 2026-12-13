<?php

declare(strict_types=1);

namespace Molecule\Server;

use Closure;
use LogicException;
use Molecule\Bonds;

final class NestModule
{
    public const MOLECULE_BOND_REGISTRY = 'molecule:bond:registry';

    public const MOLECULE_LIFECYCLE_PROVIDER = 'molecule:lifecycle:provider';

    /** @var array<string,mixed> */
    private array $instances = [];

    /** @var array<string,Closure():mixed> */
    private array $factories = [];

    public static function moleculeBondToken(string $category, ?string $name = null): string
    {
        return $name !== null ? "molecule:bond:{$category}:{$name}" : "molecule:bond:{$category}";
    }

    /**
     * @param  string|array{category:string,name?:string,optional?:bool}  $spec
     * @return array{provide:string,useFactory:Closure():mixed}
     */
    public static function createBondProvider(string|array $spec, Bonds $bonds): array
    {
        $category = is_string($spec) ? $spec : $spec['category'];
        $name = is_string($spec) ? null : ($spec['name'] ?? null);
        $optional = is_string($spec) ? false : ! empty($spec['optional']);

        return [
            'provide' => self::moleculeBondToken($category, $name),
            'useFactory' => static function () use ($bonds, $category, $name, $optional): mixed {
                if ($optional) {
                    return $bonds->get($category, $name);
                }

                return $bonds->require($category, $name);
            },
        ];
    }

    /**
     * @param  array{
     *   bonds?:list<string|array{category:string,name?:string,optional?:bool}>,
     *   lifecycle?:NestLifecycle|null,
     *   providers?:list<array{provide:string,useValue?:mixed,useFactory?:callable}>
     * }  $options
     */
    public static function forRoot(array $options, Bonds $bonds): self
    {
        $module = new self;
        $bondService = new NestBondService($bonds);
        $module->instances[NestBondService::class] = $bondService;
        $module->instances[self::MOLECULE_BOND_REGISTRY] = $bonds;
        if (isset($options['lifecycle'])) {
            $module->instances[self::MOLECULE_LIFECYCLE_PROVIDER] = $options['lifecycle'];
        }
        foreach ($options['bonds'] ?? [] as $spec) {
            $provider = self::createBondProvider($spec, $bonds);
            $module->factories[$provider['provide']] = $provider['useFactory'];
        }
        foreach ($options['providers'] ?? [] as $provider) {
            if (array_key_exists('useValue', $provider)) {
                $module->instances[$provider['provide']] = $provider['useValue'];
            } elseif (isset($provider['useFactory'])) {
                $factory = $provider['useFactory'];
                $module->factories[$provider['provide']] = static fn (): mixed => $factory();
            }
        }

        return $module;
    }

    /**
     * @param  list<string|array{category:string,name?:string,optional?:bool}>  $specs
     * @return array{providers:list<array{provide:string,useFactory:Closure():mixed}>,exports:list<string>}
     */
    public static function forFeature(array $specs, Bonds $bonds): array
    {
        $providers = array_map(static fn (string|array $spec): array => self::createBondProvider($spec, $bonds), $specs);
        $exports = array_map(static fn (array $p): string => $p['provide'], $providers);

        return ['providers' => $providers, 'exports' => $exports];
    }

    public function get(string $token): mixed
    {
        if (array_key_exists($token, $this->instances)) {
            return $this->instances[$token];
        }
        if (isset($this->factories[$token])) {
            return $this->instances[$token] = ($this->factories[$token])();
        }

        throw new LogicException("Provider '$token' is not registered in MoleculeModule.");
    }

    public function has(string $token): bool
    {
        return array_key_exists($token, $this->instances) || isset($this->factories[$token]);
    }
}
