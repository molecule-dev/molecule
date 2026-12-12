//! Withholding schedules shared with the TypeScript payroll-tax-us utility.
use crate::TaxBracket;

pub const FEDERAL_2024_SINGLE: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 600_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 1_760_000,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 5_315_000,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 10_652_500,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 19_795_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 24_972_500,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 61_535_000,
        rate: 0.37,
    },
];
pub const FEDERAL_2024_JOINT: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 1_630_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 3_950_000,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 11_060_000,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 21_735_000,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 40_020_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 50_375_000,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 74_750_000,
        rate: 0.37,
    },
];
pub const FEDERAL_2024_HEAD: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 1_330_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 2_985_000,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 7_640_000,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 11_380_000,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 20_525_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 25_700_000,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 62_265_000,
        rate: 0.37,
    },
];
pub const FEDERAL_2025_SINGLE: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 640_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 1_832_500,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 5_487_500,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 10_975_000,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 20_370_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 25_692_500,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 63_275_000,
        rate: 0.37,
    },
];
pub const FEDERAL_2025_JOINT: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 1_710_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 4_095_000,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 11_405_000,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 22_380_000,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 41_170_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 51_815_000,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 76_870_000,
        rate: 0.37,
    },
];
pub const FEDERAL_2025_HEAD: [TaxBracket; 8] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.0,
    },
    TaxBracket {
        threshold_cents: 1_390_000,
        rate: 0.1,
    },
    TaxBracket {
        threshold_cents: 3_090_000,
        rate: 0.12,
    },
    TaxBracket {
        threshold_cents: 7_875_000,
        rate: 0.22,
    },
    TaxBracket {
        threshold_cents: 11_725_000,
        rate: 0.24,
    },
    TaxBracket {
        threshold_cents: 21_120_000,
        rate: 0.32,
    },
    TaxBracket {
        threshold_cents: 26_440_000,
        rate: 0.35,
    },
    TaxBracket {
        threshold_cents: 64_025_000,
        rate: 0.37,
    },
];
pub const CA_BRACKETS_SINGLE: [TaxBracket; 10] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.011,
    },
    TaxBracket {
        threshold_cents: 1_125_700,
        rate: 0.022,
    },
    TaxBracket {
        threshold_cents: 2_669_100,
        rate: 0.044,
    },
    TaxBracket {
        threshold_cents: 4_212_700,
        rate: 0.066,
    },
    TaxBracket {
        threshold_cents: 5_848_500,
        rate: 0.088,
    },
    TaxBracket {
        threshold_cents: 7_392_600,
        rate: 0.1023,
    },
    TaxBracket {
        threshold_cents: 37_725_200,
        rate: 0.1133,
    },
    TaxBracket {
        threshold_cents: 45_270_400,
        rate: 0.1243,
    },
    TaxBracket {
        threshold_cents: 75_450_400,
        rate: 0.1353,
    },
    TaxBracket {
        threshold_cents: 125_917_300,
        rate: 0.1463,
    },
];
pub const CA_BRACKETS_MFJ: [TaxBracket; 10] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.011,
    },
    TaxBracket {
        threshold_cents: 2_251_400,
        rate: 0.022,
    },
    TaxBracket {
        threshold_cents: 5_338_200,
        rate: 0.044,
    },
    TaxBracket {
        threshold_cents: 8_425_400,
        rate: 0.066,
    },
    TaxBracket {
        threshold_cents: 11_697_000,
        rate: 0.088,
    },
    TaxBracket {
        threshold_cents: 14_785_200,
        rate: 0.1023,
    },
    TaxBracket {
        threshold_cents: 75_450_400,
        rate: 0.1133,
    },
    TaxBracket {
        threshold_cents: 90_540_800,
        rate: 0.1243,
    },
    TaxBracket {
        threshold_cents: 150_900_800,
        rate: 0.1353,
    },
    TaxBracket {
        threshold_cents: 251_834_600,
        rate: 0.1463,
    },
];
pub const NY_BRACKETS_SINGLE: [TaxBracket; 9] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.04,
    },
    TaxBracket {
        threshold_cents: 850_000,
        rate: 0.045,
    },
    TaxBracket {
        threshold_cents: 1_170_000,
        rate: 0.0525,
    },
    TaxBracket {
        threshold_cents: 1_390_000,
        rate: 0.055,
    },
    TaxBracket {
        threshold_cents: 8_065_000,
        rate: 0.06,
    },
    TaxBracket {
        threshold_cents: 21_540_000,
        rate: 0.0685,
    },
    TaxBracket {
        threshold_cents: 107_755_000,
        rate: 0.0965,
    },
    TaxBracket {
        threshold_cents: 500_000_000,
        rate: 0.103,
    },
    TaxBracket {
        threshold_cents: 2_500_000_000,
        rate: 0.109,
    },
];
pub const NY_BRACKETS_MFJ: [TaxBracket; 9] = [
    TaxBracket {
        threshold_cents: 0,
        rate: 0.04,
    },
    TaxBracket {
        threshold_cents: 1_715_000,
        rate: 0.045,
    },
    TaxBracket {
        threshold_cents: 2_360_000,
        rate: 0.0525,
    },
    TaxBracket {
        threshold_cents: 2_790_000,
        rate: 0.055,
    },
    TaxBracket {
        threshold_cents: 16_155_000,
        rate: 0.06,
    },
    TaxBracket {
        threshold_cents: 32_320_000,
        rate: 0.0685,
    },
    TaxBracket {
        threshold_cents: 215_535_000,
        rate: 0.0965,
    },
    TaxBracket {
        threshold_cents: 500_000_000,
        rate: 0.103,
    },
    TaxBracket {
        threshold_cents: 2_500_000_000,
        rate: 0.109,
    },
];
