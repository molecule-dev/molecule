<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use LogicException;
use Molecule\Bonds;
use Molecule\Core\ModelHosting;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ModelHostingContractTest extends TestCase
{
    public function test_model_hosting_contract(): void
    {
        $process = new Process(['node', __DIR__.'/published/model-hosting-contract.mjs']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

        $bonds = new Bonds;
        $hosting = new ModelHosting($bonds);

        // 1. Unbonded
        self::assertSame($ref['unbonded'], [
            'has' => $hosting->hasProvider(),
            'get' => $hosting->getProvider(),
            'requireErr' => $this->catchMessage(fn () => $hosting->requireProvider()),
            'validateErr' => $this->catchMessage(fn () => $bonds->validateBonds()),
        ]);

        $p1 = (object) ['name' => 'cloud-run'];
        $p2 = (object) ['name' => 'modal'];
        $p3 = (object) ['name' => 'docker'];

        $nameOf = static fn (?object $o): ?string => $o !== null && property_exists($o, 'name') ? (string) $o->name : null;

        // Bond one named provider directly
        $bonds->bond('model-hosting', 'cloud-run', $p1);
        self::assertSame($ref['singleDirectNamed'], [
            'has' => $hosting->hasProvider(),
            'hasByName' => $hosting->hasProvider('cloud-run'),
            'hasOther' => $hosting->hasProvider('modal'),
            'get' => $nameOf($hosting->getProvider()),
            'require' => $nameOf($hosting->requireProvider()),
            'byName' => $nameOf($hosting->getProviderByName('cloud-run')),
        ]);

        // Bond second named provider directly -> getProvider() becomes null
        $bonds->bond('model-hosting', 'modal', $p2);
        self::assertSame($ref['twoDirectNamed'], [
            'has' => $hosting->hasProvider(),
            'get' => $nameOf($hosting->getProvider()),
            'requireErr' => $this->catchMessage(fn () => $hosting->requireProvider()),
            'allNames' => array_keys($hosting->getAllProviders()),
        ]);

        $bonds->unbondAll('model-hosting');

        // setProvider(name, provider) promotes first to singleton
        $hosting->setProvider('cloud-run', $p1);
        $hosting->setProvider('modal', $p2);
        self::assertSame($ref['namedViaSetProvider'], [
            'has' => $hosting->hasProvider(),
            'get' => $nameOf($hosting->getProvider()),
            'byName' => $nameOf($hosting->getProviderByName('modal')),
            'allNames' => array_keys($hosting->getAllProviders()),
        ]);

        // setProvider(provider) overrides singleton
        $hosting->setProvider($p3);
        self::assertSame($ref['singletonOverride'], [
            'get' => $nameOf($hosting->getProvider()),
            'allNames' => array_keys($hosting->getAllProviders()),
        ]);
        $bonds->validateBonds();

        // 2. assertDeployable cases
        $baseSpec = [
            'name' => 'laya-v1',
            'image' => 'ghcr.io/acme/laya:0.3.1',
            'port' => 8000,
            'healthPath' => '/health',
            'accelerator' => ['kind' => 'cpu'],
            'region' => 'us',
            'scaling' => ['minInstances' => 0, 'maxInstances' => 3, 'idleTimeoutSeconds' => 300],
            'access' => 'private',
        ];
        $fullCaps = [
            'accelerators' => ['cpu', 'nvidia-l4'],
            'regions' => ['us', 'eu'],
            'scaleToZero' => true,
            'idleTimeoutRange' => [60, 3600],
            'platformAuth' => true,
        ];
        $dockerCaps = [
            'accelerators' => ['cpu'],
            'regions' => ['local'],
            'scaleToZero' => false,
            'idleTimeoutRange' => [0, 0],
            'platformAuth' => false,
        ];
        $gpuOnlyCaps = [
            'accelerators' => ['nvidia-l4'],
            'regions' => ['us'],
            'scaleToZero' => true,
            'idleTimeoutRange' => [60, 3600],
            'platformAuth' => true,
        ];

        $cases = [
            ['valid_cpu', $baseSpec, $fullCaps, 'cloud-run'],
            ['valid_gpu', ['accelerator' => ['kind' => 'gpu', 'minVramGb' => 16]] + $baseSpec, $fullCaps, 'cloud-run'],
            ['valid_private_self_auth', ['scaling' => ['minInstances' => 1, 'maxInstances' => 2, 'idleTimeoutSeconds' => 0], 'serverEnforcesAuth' => true] + $baseSpec, $dockerCaps, 'docker'],
            ['bad_name_short', ['name' => 'a'] + $baseSpec, $fullCaps, 'cloud-run'],
            ['bad_name_upper', ['name' => 'BadName'] + $baseSpec, $fullCaps, 'cloud-run'],
            ['empty_image', ['image' => '   '] + $baseSpec, $fullCaps, 'cloud-run'],
            ['bad_port_zero', ['port' => 0] + $baseSpec, $fullCaps, 'cloud-run'],
            ['bad_port_float', ['port' => 80.5] + $baseSpec, $fullCaps, 'cloud-run'],
            ['bad_health_path', ['healthPath' => 'health'] + $baseSpec, $fullCaps, 'cloud-run'],
            ['neg_min_instances', ['scaling' => ['minInstances' => -1] + $baseSpec['scaling']] + $baseSpec, $fullCaps, 'cloud-run'],
            ['max_below_min', ['scaling' => ['minInstances' => 3, 'maxInstances' => 2, 'idleTimeoutSeconds' => 300]] + $baseSpec, $fullCaps, 'cloud-run'],
            ['no_scale_to_zero', $baseSpec, $dockerCaps, 'docker'],
            ['idle_out_of_range', ['scaling' => ['minInstances' => 1, 'maxInstances' => 2, 'idleTimeoutSeconds' => 10]] + $baseSpec, $fullCaps, 'cloud-run'],
            ['no_cpu', $baseSpec, $gpuOnlyCaps, 'runpod'],
            ['gpu_zero_vram', ['accelerator' => ['kind' => 'gpu', 'minVramGb' => 0]] + $baseSpec, $fullCaps, 'cloud-run'],
            ['no_gpu', ['scaling' => ['minInstances' => 1, 'maxInstances' => 2, 'idleTimeoutSeconds' => 0], 'accelerator' => ['kind' => 'gpu', 'minVramGb' => 16]] + $baseSpec, $dockerCaps, 'docker'],
            ['private_no_auth', ['scaling' => ['minInstances' => 1, 'maxInstances' => 2, 'idleTimeoutSeconds' => 0]] + $baseSpec, $dockerCaps, 'docker'],
        ];

        $actual = [];
        foreach ($cases as [$label, $spec, $caps, $name]) {
            $actual[$label] = $this->catchMessage(static fn () => ModelHosting::assertDeployable($spec, $caps, $name));
        }

        self::assertSame($ref['deployable'], $actual);
        self::assertSame($ref['nameRegexMatches'], [
            'valid' => preg_match(ModelHosting::ENDPOINT_NAME_RE, 'a0') === 1,
            'trailingDash' => preg_match(ModelHosting::ENDPOINT_NAME_RE, 'abc-') === 1,
        ]);
    }

    private function catchMessage(callable $fn): ?string
    {
        try {
            $fn();

            return null;
        } catch (InvalidArgumentException|LogicException $e) {
            return $e->getMessage();
        }
    }
}
