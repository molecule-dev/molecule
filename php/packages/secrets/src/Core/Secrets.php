<?php

declare(strict_types=1);

namespace Molecule\Core;

use Molecule\Bonds;
use Molecule\Providers\Secrets as Provider;
use RuntimeException;
use Throwable;

/** @phpstan-type Definition array{key:string,required?:bool,default?:string,description?:string,helpUrl?:string,pattern?:string} */
final class Secrets
{
    /** @var array<string,Definition> */
    private array $definitions = [];

    /** @var array<string,object> */
    private array $provisioners = [];

    /** @var array<string,Definition> */
    private array $common;

    public function __construct(private readonly Bonds $registry)
    {
        $this->common = json_decode((string) file_get_contents(dirname(__DIR__, 2).'/common.json'), true, flags: JSON_THROW_ON_ERROR);
    }

    public function setProvider(Provider $provider): void
    {
        $this->registry->bond('secrets', $provider);
    }

    public function getProvider(): ?Provider
    {
        return $this->registry->get('secrets');
    }

    public function hasProvider(): bool
    {
        return $this->registry->isBonded('secrets');
    }

    private function env(string $key): ?string
    {
        $value = $_ENV[$key] ?? getenv($key);

        return is_string($value) ? $value : null;
    }

    public function get(string $key): ?string
    {
        $provider = $this->getProvider();

        return $provider ? $provider->get($key) : $this->env($key);
    }

    /** @param list<string> $keys
     * @return array<string,string|null> */
    public function getMany(array $keys): array
    {
        return $this->getProvider()?->getMany($keys) ?? array_combine($keys, array_map($this->env(...), $keys));
    }

    public function getRequired(string $key): string
    {
        $value = $this->get($key);
        if ($value === null || $value === '') {
            throw new RuntimeException("Required secret '$key' is not set. Check your environment configuration.");
        }

        return $value;
    }

    /** @param list<Definition> $definitions
     * @return list<array{key:string,valid:bool,value?:string,error?:string}> */
    public function validate(array $definitions): array
    {
        $result = [];
        foreach ($definitions as $def) {
            $key = $def['key'];
            $value = $this->get($key);
            $row = ['key' => $key, 'valid' => true];
            if ($value !== null && $value !== '') {
                $row['value'] = '***';
                if (isset($def['pattern']) && ! preg_match('~'.str_replace('~', '\\~', $def['pattern']).'~uD', $value)) {
                    $row['valid'] = false;
                    $row['error'] = "Secret '$key' does not match expected pattern";
                }
            } elseif ($def['required'] ?? true) {
                $row['valid'] = false;
                $row['error'] = "Required secret '$key' is not set";
            }
            $result[] = $row;
        }

        return $result;
    }

    /** @param list<Definition> $definitions */
    public function isConfigured(array $definitions): bool
    {
        return array_all($this->validate($definitions), static fn ($r) => $r['valid']);
    }

    /** @param list<string> $keys */
    public function syncToEnv(array $keys): void
    {
        $provider = $this->getProvider();
        if (! $provider) {
            return;
        }
        if (is_callable([$provider, 'syncToEnv'])) {
            $provider->syncToEnv($keys);

            return;
        }
        foreach ($provider->getMany($keys) as $key => $value) {
            if ($value !== null && in_array($key, $keys, true) && preg_match('/^[a-zA-Z_][a-zA-Z0-9_]*$/D', $key)) {
                putenv("$key=$value");
                $_ENV[$key] = $_SERVER[$key] = $value;
            }
        }
    }

    /** @param list<string>|null $keys */
    public function resolveAll(?array $keys = null): void
    {
        $keys ??= array_column($this->getAllSecretDefinitions(), 'key');
        if ($keys) {
            $this->syncToEnv($keys);
        }
    }

    /** @param object{service:string,secrets:list<Definition>} $provisioner */
    public function registerProvisioner(object $provisioner): void
    {
        $this->provisioners[$provisioner->service] = $provisioner;
    }

    public function getProvisioner(string $service): ?object
    {
        return $this->provisioners[$service] ?? null;
    }

    /** @return list<object> */
    public function getAllProvisioners(): array
    {
        return array_values($this->provisioners);
    }

    public function getProvisionerForSecret(string $key): ?object
    {
        foreach ($this->provisioners as $provisioner) {
            if (property_exists($provisioner, 'secrets') && in_array($key, array_column($provisioner->secrets, 'key'), true)) {
                return $provisioner;
            }
        }

        return null;
    }

    /** @param Definition $definition */
    public function registerSecret(array $definition): void
    {
        $this->definitions[$definition['key']] = $definition;
    }

    /** @param list<Definition> $definitions */
    public function registerSecrets(array $definitions): void
    {
        foreach ($definitions as $def) {
            $this->registerSecret($def);
        }
    }

    /** @return list<Definition> */
    public function getAllSecretDefinitions(): array
    {
        return array_values($this->definitions);
    }

    /** @return Definition|null */
    public function getSecretDefinition(string $key): ?array
    {
        return $this->definitions[$key] ?? $this->common[$key] ?? null;
    }

    /** @param list<string> $keys
     * @return list<Definition> */
    public function getSecretDefinitions(array $keys): array
    {
        return array_values(array_filter(array_map($this->getSecretDefinition(...), $keys)));
    }

    /** @param list<string>|null $keys
     * @return array<string,mixed> */
    public function buildConfigReport(?array $keys = null): array
    {
        $entries = $missingRequired = $missingOptional = [];
        foreach ($keys === null ? $this->getAllSecretDefinitions() : $this->getSecretDefinitions($keys) as $def) {
            $key = $def['key'];
            try {
                $value = $this->get($key) ?? $this->env($key);
            } catch (Throwable) {
                $value = $this->env($key);
            }
            $status = $value !== null && $value !== '' ? 'set' : (isset($def['default']) ? 'default' : 'missing');
            $required = $def['required'] ?? true;
            $entry = compact('key', 'status', 'required') + array_intersect_key($def, ['description' => 1, 'helpUrl' => 1]);
            $entries[] = $entry;
            if ($status === 'missing') {
                if ($required) {
                    $missingRequired[] = $entry;
                } else {
                    $missingOptional[] = $entry;
                }
            }
        }

        return ['ok' => ! $missingRequired] + compact('entries', 'missingRequired', 'missingOptional');
    }

    /** @param array<string,mixed> $report
     * @return array<string,mixed> */
    public function logConfigReport(array $report): array
    {
        $logger = $this->registry->getLogger();
        foreach ($report['missingRequired'] as $entry) {
            $logger->warn('config: '.$entry['key'].' is not set — '.($entry['description'] ?? 'required by an installed integration').(empty($entry['helpUrl']) ? '' : ' (get it at '.$entry['helpUrl'].')'));
        }
        if ($report['missingOptional']) {
            $logger->info('config: optional secrets not set: '.implode(', ', array_column($report['missingOptional'], 'key')));
        }
        $count = count($report['entries']);
        $missing = count($report['missingRequired']);
        $logger->info('config: '.($count - $missing)."/$count registered secrets configured".($missing ? " — $missing required missing (see warnings above)" : ''));

        return $report;
    }

    public function configNotConfiguredError(string $key, ?string $capability = null): ConfigurationError
    {
        $def = $this->getSecretDefinition($key);

        return new ConfigurationError(implode(' ', array_filter([$key.' is not set'.($capability ? " — $capability is disabled" : '').'.', $def['description'] ?? null, empty($def['helpUrl']) ? null : 'Get it at '.$def['helpUrl'].' and add it to api/.env.'])));
    }
}
