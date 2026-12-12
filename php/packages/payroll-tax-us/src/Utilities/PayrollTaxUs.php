<?php

declare(strict_types=1);

namespace Molecule\Utilities;

use InvalidArgumentException;
use RuntimeException;

/**
 * Withholding for the tax years explicitly supported by the upstream utility.
 * Wages and deductions are integer cents. Round only after annual tax is apportioned.
 *
 * @phpstan-type Input array{grossCents:int,filingStatus:string,payPeriod:string,ytdCents:int,state?:string,stateAllowances?:int,preTax?:array{retirement401k?:int,healthPremium?:int},year?:int}
 * @phpstan-type Brackets list<array{thresholdCents:int,rate:float}>
 */
final class PayrollTaxUs
{
    public const array SUPPORTED_TAX_YEARS = [2024, 2025];

    private const array SS_WAGE_BASE = [2024 => 16_860_000, 2025 => 17_610_000];

    private const array CA_DEDUCTION = ['single' => 554000, 'married-jointly' => 1108000, 'married-separately' => 554000, 'head-of-household' => 1108000];

    private const array CA_THRESHOLDS = [
        [0, 1125700, 2669100, 4212700, 5848500, 7392600, 37725200, 45270400, 75450400, 125917300],
        [0, 2251400, 5338200, 8425400, 11697000, 14785200, 75450400, 90540800, 150900800, 251834600],
    ];

    private const array CA_RATES = [0.011, 0.022, 0.044, 0.066, 0.088, 0.1023, 0.1133, 0.1243, 0.1353, 0.1463];

    private const array NY_THRESHOLDS = [
        [0, 850000, 1170000, 1390000, 8065000, 21540000, 107755000, 500000000, 2500000000],
        [0, 1715000, 2360000, 2790000, 16155000, 32320000, 215535000, 500000000, 2500000000],
    ];

    private const array NY_RATES = [0.04, 0.045, 0.0525, 0.055, 0.06, 0.0685, 0.0965, 0.103, 0.109];

    /** @var array<string,mixed> */
    public readonly array $tables;

    /** @var array<string,callable(Input):(int|float)> */
    private array $states;

    public function __construct()
    {
        $json = file_get_contents(__DIR__.'/../../data/payroll-tables.json');
        if ($json === false) {
            throw new RuntimeException('Cannot read withholding tables');
        }
        $this->tables = json_decode($json, true, flags: JSON_THROW_ON_ERROR);
        $this->states = [];
        foreach (['CA', 'NY'] as $state) {
            $this->registerStateCalculator($state, fn ($input): int => $this->stateBrackets($input, $state));
        }
        foreach (['TX', 'FL'] as $state) {
            $this->registerStateCalculator($state, static fn (): int => 0);
        }
        $this->registerStateCalculator('MA', static fn ($input): int => self::cents(self::stateTaxableWageCents($input) * 0.05));
        $this->registerStateCalculator('IL', function ($input): int {
            $period = $input['payPeriod'];
            $annual = $this->annualise(self::stateTaxableWageCents($input), $period);
            $exemption = max(0, $input['stateAllowances'] ?? 0) * 277500;

            return self::cents(max(0, $annual - $exemption) * 0.0495 / $this->tables['PERIODS_PER_YEAR'][$period]);
        });
    }

    public static function isSupportedTaxYear(int $year): bool
    {
        return in_array($year, self::SUPPORTED_TAX_YEARS, true);
    }

    public static function resolveTaxYear(?int $year = null): int
    {
        $year ??= (int) date('Y');
        if (! self::isSupportedTaxYear($year)) {
            throw new InvalidArgumentException("@molecule/api-payroll-tax-us: no tax tables for $year; supported: ".implode(', ', self::SUPPORTED_TAX_YEARS));
        }

        return $year;
    }

    private static function cents(float $amount): int
    {
        return max(0, (int) floor($amount + 0.5));
    }

    public function annualise(int $wageCents, string $period): int
    {
        return $wageCents * $this->tables['PERIODS_PER_YEAR'][$period];
    }

    /** @param Brackets $brackets */
    public static function applyBrackets(int $taxableAnnualCents, array $brackets): float
    {
        $tax = 0.0;
        foreach ($brackets as $i => $bracket) {
            if ($taxableAnnualCents <= $bracket['thresholdCents']) {
                break;
            }
            $upper = min($taxableAnnualCents, $brackets[$i + 1]['thresholdCents'] ?? $taxableAnnualCents);
            $tax += max(0, $upper - $bracket['thresholdCents']) * $bracket['rate'];
        }

        return $tax;
    }

    public function calculateFederal(int $taxableCents, string $filingStatus, string $period, ?int $year = null): int
    {
        $brackets = $this->tables['FEDERAL_BRACKETS'][self::resolveTaxYear($year)][$filingStatus];
        $tax = self::applyBrackets($this->annualise($taxableCents, $period), $brackets);

        return self::cents($tax / $this->tables['PERIODS_PER_YEAR'][$period]);
    }

    public static function calculateSocialSecurity(int $wages, int $ytd, ?int $year = null): int
    {
        $remaining = self::SS_WAGE_BASE[self::resolveTaxYear($year)] - $ytd;

        return self::cents(min($wages, $remaining) * 0.062);
    }

    public static function calculateMedicare(int $wages): int
    {
        return self::cents($wages * 0.0145);
    }

    public static function calculateAdditionalMedicare(int $wages, int $ytd): int
    {
        return self::cents(min($wages, $ytd + $wages - 20_000_000) * 0.009);
    }

    /** @param Input $input */
    public static function stateTaxableWageCents(array $input): int
    {
        return max(0, $input['grossCents'] - ($input['preTax']['retirement401k'] ?? 0) - ($input['preTax']['healthPremium'] ?? 0));
    }

    /** @param Input $input */
    private function stateBrackets(array $input, string $state): int
    {
        $joint = (int) ($input['filingStatus'] === 'married-jointly');
        $period = $input['payPeriod'];
        $annual = $this->annualise(self::stateTaxableWageCents($input), $period);
        if ($state === 'CA') {
            $annual -= self::CA_DEDUCTION[$input['filingStatus']];
            $thresholds = self::CA_THRESHOLDS[$joint];
            $rates = self::CA_RATES;
        } else {
            $thresholds = self::NY_THRESHOLDS[$joint];
            $rates = self::NY_RATES;
        }
        $brackets = array_map(static fn (int $thresholdCents, float $rate): array => compact('thresholdCents', 'rate'), $thresholds, $rates);

        return self::cents(self::applyBrackets($annual, $brackets) / $this->tables['PERIODS_PER_YEAR'][$period]);
    }

    /** @param callable(Input):(int|float) $calculator */
    public function registerStateCalculator(string $state, callable $calculator): void
    {
        $this->states[strtoupper($state)] = $calculator;
    }

    /** @return (callable(Input):(int|float))|null */
    public function getStateCalculator(string $state): ?callable
    {
        return $this->states[strtoupper($state)] ?? null;
    }

    public function unregisterStateCalculator(string $state): void
    {
        unset($this->states[strtoupper($state)]);
    }

    /** @param Input $input */
    public function calculateState(array $input): int
    {
        if (empty($input['state'])) {
            return 0;
        }
        $calculator = $this->getStateCalculator($input['state']);

        return $calculator === null ? 0 : self::cents($calculator($input));
    }

    /**
     * @param  Input  $input
     * @return array<string,int>
     */
    public function calculatePayrollTax(array $input): array
    {
        $year = self::resolveTaxYear($input['year'] ?? null);
        $retirement = max(0, $input['preTax']['retirement401k'] ?? 0);
        $health = max(0, $input['preTax']['healthPremium'] ?? 0);
        $preTaxCents = $retirement + $health;
        $wages = max(0, $input['grossCents'] - $health);
        $federalCents = $this->calculateFederal(max(0, $wages - $retirement), $input['filingStatus'], $input['payPeriod'], $year);
        $ficaCents = self::calculateSocialSecurity($wages, $input['ytdCents'], $year);
        $medicareCents = self::calculateMedicare($wages);
        $additionalMedicareCents = self::calculateAdditionalMedicare($wages, $input['ytdCents']);
        $stateCents = $this->calculateState($input);
        $taxCents = $federalCents + $ficaCents + $medicareCents + $additionalMedicareCents + $stateCents;
        $netCents = $input['grossCents'] - $taxCents - $preTaxCents;

        return compact('federalCents', 'ficaCents', 'medicareCents', 'additionalMedicareCents', 'stateCents', 'preTaxCents', 'taxCents', 'netCents');
    }
}
