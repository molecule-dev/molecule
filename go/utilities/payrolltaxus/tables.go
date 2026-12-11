package payrolltaxus

// Tables match the TypeScript payroll package. Thresholds and deductions are cents.
var tables = map[TaxYear]yearTables{
	2024: {
		ssCap: 16_8600_00,
		federal: map[FilingStatus][]TaxBracket{
			Single:            brackets2024Single,
			MarriedJointly:    brackets2024Joint,
			MarriedSeparately: brackets2024Single,
			HeadOfHousehold:   brackets2024Head,
		},
		deduction: map[FilingStatus]int64{
			Single:            14_600_00,
			MarriedJointly:    29_200_00,
			MarriedSeparately: 14_600_00,
			HeadOfHousehold:   21_900_00,
		},
	},
	2025: {
		ssCap: 17_6100_00,
		federal: map[FilingStatus][]TaxBracket{
			Single:            brackets2025Single,
			MarriedJointly:    brackets2025Joint,
			MarriedSeparately: brackets2025Single,
			HeadOfHousehold:   brackets2025Head,
		},
		deduction: map[FilingStatus]int64{
			Single:            15_000_00,
			MarriedJointly:    30_000_00,
			MarriedSeparately: 15_000_00,
			HeadOfHousehold:   22_500_00,
		},
	},
}

var brackets2024Single = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 6_000_00, Rate: 0.1},
	{ThresholdCents: 17_600_00, Rate: 0.12},
	{ThresholdCents: 53_150_00, Rate: 0.22},
	{ThresholdCents: 106_525_00, Rate: 0.24},
	{ThresholdCents: 197_950_00, Rate: 0.32},
	{ThresholdCents: 249_725_00, Rate: 0.35},
	{ThresholdCents: 615_350_00, Rate: 0.37},
}

var brackets2024Joint = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 16_300_00, Rate: 0.1},
	{ThresholdCents: 39_500_00, Rate: 0.12},
	{ThresholdCents: 110_600_00, Rate: 0.22},
	{ThresholdCents: 217_350_00, Rate: 0.24},
	{ThresholdCents: 400_200_00, Rate: 0.32},
	{ThresholdCents: 503_750_00, Rate: 0.35},
	{ThresholdCents: 747_500_00, Rate: 0.37},
}

var brackets2024Head = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 13_300_00, Rate: 0.1},
	{ThresholdCents: 29_850_00, Rate: 0.12},
	{ThresholdCents: 76_400_00, Rate: 0.22},
	{ThresholdCents: 113_800_00, Rate: 0.24},
	{ThresholdCents: 205_250_00, Rate: 0.32},
	{ThresholdCents: 257_000_00, Rate: 0.35},
	{ThresholdCents: 622_650_00, Rate: 0.37},
}

var brackets2025Single = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 6_400_00, Rate: 0.1},
	{ThresholdCents: 18_325_00, Rate: 0.12},
	{ThresholdCents: 54_875_00, Rate: 0.22},
	{ThresholdCents: 109_750_00, Rate: 0.24},
	{ThresholdCents: 203_700_00, Rate: 0.32},
	{ThresholdCents: 256_925_00, Rate: 0.35},
	{ThresholdCents: 632_750_00, Rate: 0.37},
}

var brackets2025Joint = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 17_100_00, Rate: 0.1},
	{ThresholdCents: 40_950_00, Rate: 0.12},
	{ThresholdCents: 114_050_00, Rate: 0.22},
	{ThresholdCents: 223_800_00, Rate: 0.24},
	{ThresholdCents: 411_700_00, Rate: 0.32},
	{ThresholdCents: 518_150_00, Rate: 0.35},
	{ThresholdCents: 768_700_00, Rate: 0.37},
}

var brackets2025Head = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.0},
	{ThresholdCents: 13_900_00, Rate: 0.1},
	{ThresholdCents: 30_900_00, Rate: 0.12},
	{ThresholdCents: 78_750_00, Rate: 0.22},
	{ThresholdCents: 117_250_00, Rate: 0.24},
	{ThresholdCents: 211_200_00, Rate: 0.32},
	{ThresholdCents: 264_400_00, Rate: 0.35},
	{ThresholdCents: 640_250_00, Rate: 0.37},
}

var caSingle = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.011},
	{ThresholdCents: 11_257_00, Rate: 0.022},
	{ThresholdCents: 26_691_00, Rate: 0.044},
	{ThresholdCents: 42_127_00, Rate: 0.066},
	{ThresholdCents: 58_485_00, Rate: 0.088},
	{ThresholdCents: 73_926_00, Rate: 0.1023},
	{ThresholdCents: 377_252_00, Rate: 0.1133},
	{ThresholdCents: 452_704_00, Rate: 0.1243},
	{ThresholdCents: 754_504_00, Rate: 0.1353},
	{ThresholdCents: 1_259_173_00, Rate: 0.1463},
}

var caJoint = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.011},
	{ThresholdCents: 22_514_00, Rate: 0.022},
	{ThresholdCents: 53_382_00, Rate: 0.044},
	{ThresholdCents: 84_254_00, Rate: 0.066},
	{ThresholdCents: 116_970_00, Rate: 0.088},
	{ThresholdCents: 147_852_00, Rate: 0.1023},
	{ThresholdCents: 754_504_00, Rate: 0.1133},
	{ThresholdCents: 905_408_00, Rate: 0.1243},
	{ThresholdCents: 1_509_008_00, Rate: 0.1353},
	{ThresholdCents: 2_518_346_00, Rate: 0.1463},
}

var nySingle = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.04},
	{ThresholdCents: 8_500_00, Rate: 0.045},
	{ThresholdCents: 11_700_00, Rate: 0.0525},
	{ThresholdCents: 13_900_00, Rate: 0.055},
	{ThresholdCents: 80_650_00, Rate: 0.06},
	{ThresholdCents: 215_400_00, Rate: 0.0685},
	{ThresholdCents: 1_077_550_00, Rate: 0.0965},
	{ThresholdCents: 5_000_000_00, Rate: 0.103},
	{ThresholdCents: 25_000_000_00, Rate: 0.109},
}

var nyJoint = []TaxBracket{
	{ThresholdCents: 0, Rate: 0.04},
	{ThresholdCents: 17_150_00, Rate: 0.045},
	{ThresholdCents: 23_600_00, Rate: 0.0525},
	{ThresholdCents: 27_900_00, Rate: 0.055},
	{ThresholdCents: 161_550_00, Rate: 0.06},
	{ThresholdCents: 323_200_00, Rate: 0.0685},
	{ThresholdCents: 2_155_350_00, Rate: 0.0965},
	{ThresholdCents: 5_000_000_00, Rate: 0.103},
	{ThresholdCents: 25_000_000_00, Rate: 0.109},
}
