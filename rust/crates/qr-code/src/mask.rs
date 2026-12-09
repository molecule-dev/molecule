use qrcodegen::{Mask, QrCode, QrCodeEcc, QrSegment};

use crate::QrError;

/// Preserve the ASCII module layout produced by the shared browser encoder.
pub(super) fn client_compatible(
    segments: &[QrSegment],
    correction: QrCodeEcc,
    first: QrCode,
) -> Result<QrCode, QrError> {
    let version = first.version();
    let mut best = (client_penalty(&first), first);
    for mask in 1..8 {
        let code = QrCode::encode_segments_advanced(
            segments,
            correction,
            version,
            version,
            Some(Mask::new(mask)),
            false,
        )
        .map_err(|_| QrError::DataTooLong)?;
        let score = client_penalty(&code);
        if score < best.0 {
            best = (score, code);
        }
    }
    Ok(best.1)
}

fn client_penalty(code: &QrCode) -> u64 {
    const PATTERN: [bool; 7] = [true, false, true, true, true, false, true];
    let side = code.size() as usize;
    let cells = (side * side) as u64;
    let is_dark = |x: usize, y: usize| {
        let format = |axis| axis <= 8 && axis != 6 || axis >= side - 8;
        let format_or_fixed = x == 8 && format(y) || y == 8 && format(x);
        let version_bits = |long, short| short < 6 && (side - 11..side - 8).contains(&long);
        let version = code.version().value() >= 7 && (version_bits(x, y) || version_bits(y, x));
        !format_or_fixed && !version && code.get_module(x as i32, y as i32)
    };
    let grid: Vec<Vec<_>> = (0..side)
        .map(|y| (0..side).map(|x| is_dark(x, y)).collect())
        .collect();
    let mut score = 0;
    let mut dark = 0;
    for (y, row) in grid.iter().enumerate() {
        for (x, &module) in row.iter().enumerate() {
            dark += u64::from(module);
            let neighbors = &grid[y.saturating_sub(1)..=(y + 1).min(side - 1)];
            let same = neighbors
                .iter()
                .flat_map(|row| &row[x.saturating_sub(1)..=(x + 1).min(side - 1)])
                .filter(|&&value| value == module)
                .count()
                - 1;
            if same > 5 {
                score += (same - 2) as u64;
            }
            if x + 1 < side
                && y + 1 < side
                && grid[y][x + 1] == module
                && grid[y + 1][x..=x + 1] == [module; 2]
            {
                score += 3;
            }
            if row.get(x..x + PATTERN.len()) == Some(&PATTERN) {
                score += 40;
            }
            if grid
                .get(y..y + PATTERN.len())
                .is_some_and(|rows| rows.iter().map(|line| line[x]).eq(PATTERN))
            {
                score += 40;
            }
        }
    }
    score * cells + (dark * 2).abs_diff(cells) * 100
}
