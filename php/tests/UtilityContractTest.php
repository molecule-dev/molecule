<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Database\SQLiteConnection;
use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use InvalidArgumentException;
use Molecule\Contracts\PasswordRangeCache;
use Molecule\Contracts\ValidationSchema;
use Molecule\Utilities\BreachCheck;
use Molecule\Utilities\PayrollTaxUs;
use Molecule\Utilities\RankScore;
use Molecule\Utilities\Slug;
use Molecule\Utilities\SpacedRepetition;
use Molecule\Utilities\Validation;
use PDO;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class UtilityContractTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $reference;

        return $reference ??= json_decode((new Process(['node', __DIR__.'/published/utilities.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_rank_score(): void
    {
        $reference = self::reference();
        self::assertNotEmpty($reference['rank']);
        foreach ($reference['rank'] as $case) {
            $result = RankScore::rankScore($case['algorithm'], $case['item'], $case['context']);
            self::assertEqualsWithDelta($case['expected'], $result, 1e-14);
        }
        foreach ([
            static fn () => RankScore::toEpochMs('not-a-time'),
            static fn () => RankScore::rankScore('unknown', $reference['rank'][0]['item'], $reference['rank'][0]['context']),
        ] as $index => $run) {
            try {
                $run();
                self::fail('Expected ranking input rejection');
            } catch (InvalidArgumentException $exception) {
                self::assertSame($reference['errors'][$index], $exception->getMessage());
            }
        }
    }

    public function test_spaced_repetition(): void
    {
        $reference = self::reference();
        self::assertSame($reference['initial'], SpacedRepetition::initialSm2State(new DateTimeImmutable($reference['now'])));
        self::assertNotEmpty($reference['review']);
        foreach ($reference['review'] as $case) {
            $result = SpacedRepetition::reviewSm2($case['state'], $case['grade'], new DateTimeImmutable($case['now']));
            self::assertSame($case['expected'], $result);
        }
    }

    public function test_slug(): void
    {
        $reference = self::reference();
        self::assertNotEmpty($reference['slugs']);
        foreach ($reference['slugs'] as $case) {
            self::assertSame($case['expected'], Slug::slugify($case['text'], $case['options']));
        }
        self::assertSame($reference['unique'], Slug::uniqueSlug('Test', static fn (string $slug): bool => in_array($slug, ['test', 'test-2'], true)));
        self::assertMatchesRegularExpression('/^test-[0-9a-z]{6}$/D', Slug::uniqueSlug('Test', static fn (): bool => false, ['alwaysSuffix' => true]));
        $db = new SQLiteConnection(new PDO('sqlite::memory:'));
        $db->getSchemaBuilder()->create('articles', static function (Blueprint $table): void {
            $table->string('id');
            $table->string('slug')->unique();
        });
        $db->table('articles')->insert([['id' => 'existing', 'slug' => 'test'], ['id' => 'another', 'slug' => 'test-2']]);
        $slug = new Slug($db);
        self::assertSame($reference['table'], [$slug->uniqueSlugInTable('articles', 'slug', 'Test'), $slug->uniqueSlugInTable('articles', 'slug', 'Test', ['excludeId' => 'existing'])]);
        $this->expectException(RuntimeException::class);
        $this->expectExceptionMessage($reference['exhausted']);
        Slug::uniqueSlug('Test', static fn (): bool => true);
    }

    public function test_utilities_validation(): void
    {
        $reference = self::reference();
        self::assertNotEmpty($reference['email']);
        self::assertNotEmpty($reference['uuid']);
        foreach ($reference['email'] as $case) {
            self::assertSame($case['expected'], Validation::isEmail($case['input'], $case['strict']));
        }
        foreach ($reference['uuid'] as $case) {
            self::assertSame($case['expected'], Validation::isLegacyUuid($case['input']));
        }
        $current = json_decode((string) file_get_contents(__DIR__.'/../data/utility-contracts.json'), true, flags: JSON_THROW_ON_ERROR);
        self::assertNotEmpty($current['validation']['uuid']);
        foreach ($current['validation']['uuid'] as $case) {
            self::assertSame($case['expected'], Validation::isUuid($case['input']));
        }
        foreach (['1ec9414c-232a-6b00-b3c8-9e6bdeced846', '018f4e5a-7b3c-7def-8abc-0123456789ab', '320c3d4d-cc00-875b-8ec9-32d5f69181c0', 'ffffffff-ffff-ffff-ffff-ffffffffffff'] as $uuid) {
            self::assertTrue(Validation::isUuid($uuid));
        }
        self::assertFalse(Validation::isUuid('550e8400-e29b-91d4-a716-446655440000'));
        $schema = new class implements ValidationSchema
        {
            public function parse(mixed $data): string
            {
                return trim($data);
            }

            public function safeParse(mixed $data): array
            {
                return is_string($data) ? ['success' => true, 'data' => $this->parse($data)] : ['success' => false, 'error' => ['issues' => [['path' => ['items', 2, 'title'], 'message' => 'Required'], ['path' => ['email'], 'message' => 'Invalid']]]];
            }
        };
        self::assertSame($reference['parsed'], [Validation::getValidProps('User', $schema, ' valid '), Validation::validate($schema, ' valid '), Validation::safeParse($schema, null)]);
        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage($reference['rejected']);
        Validation::getValidProps('User', $schema, null);
    }

    public function test_breach_check(): void
    {
        $checks = self::reference()['checks'];
        self::assertNotEmpty($checks);
        foreach ($checks as $case) {
            self::assertSame($case['split'], BreachCheck::sha1Split($case['input']));
            foreach ($case['cases'] as $entry) {
                self::assertSame($entry['count'], BreachCheck::findCountForSuffix($entry['body'], $case['split']['suffix']));
            }
            $cache = new class implements PasswordRangeCache
            {
                /** @var array<string,string> */
                private array $entries = [];

                /** @var list<array{string,int}> */
                public array $writes = [];

                public function get(string $key): ?string
                {
                    return $this->entries[$key] ?? null;
                }

                public function set(string $key, string $body, int $ttlMs): void
                {
                    $this->entries[$key] = $body;
                    $this->writes[] = [$key, $ttlMs];
                }
            };
            $http = new Factory;
            $requests = [];
            $http->fake(static function (Request $request) use (&$requests, $case) {
                $headers = ['User-Agent' => $request->header('User-Agent')[0]];
                if ($request->hasHeader('Add-Padding')) {
                    $headers['Add-Padding'] = $request->header('Add-Padding')[0];
                }
                $requests[] = [$request->url(), $headers];

                return Factory::response($case['cases'][0]['body']);
            });
            $screen = new BreachCheck($http);
            self::assertSame($case['results'], [
                $screen->checkPassword($case['input'], ['cache' => $cache]),
                $screen->checkPassword($case['input'], ['cache' => $cache]),
                $screen->checkPassword($case['input'], ['cache' => $cache, 'padding' => false, 'cacheTtlMs' => 1000]),
            ]);
            self::assertSame($case['requests'], $requests);
            self::assertSame($case['writes'], $cache->writes);
        }
    }

    public function test_payroll_tax_us(): void
    {
        $payroll = new PayrollTaxUs;
        $output = (new Process(['node', __DIR__.'/published/payroll.mjs']))->mustRun()->getOutput();
        $digest = hash_init('sha256');
        $count = 0;
        foreach (explode("\n", rtrim($output)) as $row) {
            [$input,$expected] = json_decode($row, true, flags: JSON_THROW_ON_ERROR);
            $result = $payroll->calculatePayrollTax($input);
            self::assertSame($expected, $result, $row);
            hash_update($digest, implode(',', $result)."\n");
            $count++;
        }
        $contract = file_get_contents(__DIR__.'/../data/payroll-tax.json');
        self::assertNotFalse($contract);
        self::assertSame(json_decode($contract, true, flags: JSON_THROW_ON_ERROR), ['cases' => $count, 'sha256' => hash_final($digest)]);
        $sample = ['state' => 'other', 'grossCents' => 20, 'filingStatus' => 'single', 'payPeriod' => 'annual', 'ytdCents' => 0];
        $payroll->registerStateCalculator('OTHER', static fn (): float => 10.5);
        self::assertSame(11, $payroll->calculateState($sample));
        $payroll->unregisterStateCalculator('Other');
        self::assertSame(0, $payroll->calculateState($sample));
        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage('@molecule/api-payroll-tax-us: no tax tables for 2026; supported: 2024, 2025');
        PayrollTaxUs::resolveTaxYear(2026);
    }
}
