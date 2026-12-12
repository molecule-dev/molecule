<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Catalogs\ModelController;
use Molecule\Catalogs\ModelPricing;
use Molecule\Catalogs\Models;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ModelsContractTest extends TestCase
{
    public function test_published_catalog_and_successors(): void
    {
        $catalog = new Models;
        $reference = self::reference();
        self::assertSame($reference['models'], $catalog->all());
        self::assertNotNull($catalog->getModel('gpt-6.3-astra'));
        self::assertNull($catalog->getModel('unknown'));
        foreach ($reference['successors'] as [$id, $successor]) {
            self::assertSame($successor, $catalog->resolveSelectableModelId($id));
        }
        foreach ($reference['byProvider'] as $name => $models) {
            self::assertSame($models, $catalog->getModelsByProvider($name));
        }
        self::assertSame($reference['available'], $catalog->getAvailableModels(array_keys($reference['byProvider'])));
    }

    public function test_published_pricing_for_regions_windows_and_schedule(): void
    {
        $catalog = new Models;
        $reference = self::reference();
        foreach ($reference['rates'] as $case) {
            $model = $catalog->getModel($case['id']);
            self::assertNotNull($model);
            $at = new DateTimeImmutable($case['at']);
            self::assertSame($case['rates'], ModelPricing::modelRegionRates($model, $case['region'], $at, $case['tokens']));
            self::assertSame($case['multiplier'], ModelPricing::priceMultiplierAt($model, $at, $case['region']));
        }
        $model = $reference['fixtureModel'];
        foreach ($reference['pricing'] as $case) {
            $at = new DateTimeImmutable($case['time']);
            self::assertSame($case['rates'], ModelPricing::modelRegionRates($model, $case['region'], $at, $case['promptTokens']));
            self::assertSame($case['multiplier'], ModelPricing::priceMultiplierAt($model, $at, $case['region']));
            self::assertSame($case['projection'], ModelPricing::withEffectivePricing($model, $at));
        }
    }

    public function test_published_model_discovery_and_authentication(): void
    {
        foreach (self::reference()['listings'] as $case) {
            $bonds = new Bonds;
            foreach ($case['active'] as $provider) {
                $bonds->bond('ai', $provider, new \stdClass);
            }
            $request = Request::create('/ai/models');
            $request->attributes->set('userId', $case['session']['userId'] ?? null);
            $response = (new ModelController(new Models, $bonds))($request);
            self::assertSame($case['status'], $response->getStatusCode());
            self::assertSame($case['body'], $response->getData(true));
        }
    }

    /**
     * @return array{
     *   models:list<array<string,mixed>>,
     *   available:list<array<string,mixed>>,
     *   byProvider:array<string,list<array<string,mixed>>>,
     *   successors:list<array{string,?string}>,
     *   listings:list<array<string,mixed>>,
     *   rates:list<array<string,mixed>>,
     *   pricing:list<array<string,mixed>>,
     *   fixtureModel:array<string,mixed>
     * }
     */
    private static function reference(): array
    {
        static $reference;

        return $reference ??= json_decode((new Process(['node', __DIR__.'/published/models.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }
}
