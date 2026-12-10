//! Decode PostgreSQL's binary array envelope while preserving its bounds and shape.

use serde_json::Value;

pub(super) const MAX_DIMENSIONS: usize = 6;

pub(super) struct Dimension {
    pub(super) length: usize,
    pub(super) lower_bound: i32,
}

pub(super) struct Array {
    pub(super) dimensions: Vec<Dimension>,
    pub(super) elements: Value,
}

pub(super) fn decode(
    mut input: &[u8],
    element_oid: i32,
    element: impl Fn(&[u8]) -> Option<Value>,
) -> Option<Array> {
    let count = usize::try_from(read_i32(&mut input)?).ok()?;
    if count > MAX_DIMENSIONS
        || !matches!(read_i32(&mut input)?, 0 | 1)
        || read_i32(&mut input)? != element_oid
    {
        return None;
    }
    let mut dimensions = Vec::with_capacity(count);
    let mut element_count = 1usize;
    for _ in 0..count {
        let length = usize::try_from(read_i32(&mut input)?).ok()?;
        if length == 0 {
            return None;
        }
        let lower_bound = read_i32(&mut input)?;
        element_count = element_count.checked_mul(length)?;
        dimensions.push(Dimension {
            length,
            lower_bound,
        });
    }
    let elements = if dimensions.is_empty() {
        Value::Array(Vec::new())
    } else {
        if element_count > input.len() / 4 {
            return None;
        }
        read_level(&mut input, &dimensions, &element)?
    };
    input.is_empty().then_some(Array {
        dimensions,
        elements,
    })
}

fn read_level(
    input: &mut &[u8],
    dimensions: &[Dimension],
    element: &impl Fn(&[u8]) -> Option<Value>,
) -> Option<Value> {
    let (dimension, rest) = dimensions.split_first()?;
    let mut level = Vec::new();
    for _ in 0..dimension.length {
        if !rest.is_empty() {
            level.push(read_level(input, rest, element)?);
        } else {
            let length = read_i32(input)?;
            if length == -1 {
                level.push(Value::Null);
            } else {
                let length = usize::try_from(length).ok()?;
                let (bytes, remainder) = input.split_at_checked(length)?;
                level.push(element(bytes)?);
                *input = remainder;
            }
        }
    }
    Some(Value::Array(level))
}

fn read_i32(input: &mut &[u8]) -> Option<i32> {
    let (value, remainder) = input.split_first_chunk::<4>()?;
    *input = remainder;
    Some(i32::from_be_bytes(*value))
}
