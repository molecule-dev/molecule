use std::cmp::Ordering;

use chrono::{DateTime, Datelike, Days, NaiveDate, Utc};
use regex_lite::Regex;

use crate::{Error, Value, compare, evaluator::finite, serial_to_date};

pub(crate) enum Argument {
    Scalar(Value),
    Range(Vec<Value>),
}

impl Argument {
    fn values(&self) -> &[Value] {
        match self {
            Self::Scalar(value) => std::slice::from_ref(value),
            Self::Range(values) => values,
        }
    }
}

fn first(args: &[Argument], index: usize) -> &Value {
    args.get(index)
        .and_then(|arg| arg.values().first())
        .unwrap_or(&Value::Empty)
}
fn all(args: &[Argument]) -> impl Iterator<Item = &Value> {
    args.iter().flat_map(Argument::values)
}

pub(crate) fn call(name: &str, args: &[Argument], now: DateTime<Utc>) -> Result<Value, Error> {
    match name {
        "SUM" | "AVERAGE" | "AVG" | "MIN" | "MAX" | "COUNT" | "COUNTA" => aggregate(name, args),
        "COUNTIF" | "SUMIF" => count_if(name, args),
        "IF" | "IFS" | "SWITCH" | "IFERROR" | "AND" | "OR" | "NOT" | "ISERROR" | "ISNUMBER"
        | "ISBLANK" => logic(name, args),
        "CONCAT" | "CONCATENATE" | "LEFT" | "RIGHT" | "MID" | "LEN" | "TRIM" | "UPPER"
        | "LOWER" | "SUBSTITUTE" => text(name, args),
        "ROUND" | "ABS" | "MOD" | "POWER" | "SQRT" | "INT" | "CEILING" | "FLOOR" => {
            math(name, args)
        }
        "DATE" | "TODAY" | "NOW" | "YEAR" | "MONTH" | "DAY" | "DATEDIFF" | "DATEDIF" => {
            dates(name, args, now)
        }
        _ => Err(Error::Name),
    }
}

fn aggregate(name: &str, args: &[Argument]) -> Result<Value, Error> {
    if name == "COUNT" {
        return finite(
            all(args)
                .filter(|value| matches!(value, Value::Number(_) | Value::Date(_)))
                .count() as f64,
        );
    }
    if name == "COUNTA" {
        return finite(
            all(args)
                .filter(|value| {
                    !matches!(value, Value::Empty)
                        && !matches!(value,Value::Text(text)if text.is_empty())
                })
                .count() as f64,
        );
    }
    let values = all(args)
        .filter(|value| !matches!(value, Value::Text(_) | Value::Empty))
        .map(Value::number)
        .collect::<Result<Vec<_>, _>>()?;
    if matches!(name, "AVERAGE" | "AVG") && values.is_empty() {
        return Err(Error::DivisionByZero);
    }
    let result = match name {
        "AVERAGE" | "AVG" => values.iter().sum::<f64>() / values.len() as f64,
        "MIN" => values.into_iter().reduce(f64::min).unwrap_or(0.0),
        "MAX" => values.into_iter().reduce(f64::max).unwrap_or(0.0),
        _ => values.into_iter().sum(),
    };
    finite(result)
}

fn count_if(name: &str, args: &[Argument]) -> Result<Value, Error> {
    if !(2..=3).contains(&args.len()) || name == "COUNTIF" && args.len() != 2 {
        return Err(Error::Value);
    }
    let range = args[0].values();
    let criterion = first(args, 1);
    if let Value::Error(error) = criterion {
        return Err(*error);
    }
    let criterion = Criterion::new(criterion)?;
    let sums = args.get(2).map_or(range, Argument::values);
    let mut total = 0.0;
    for (index, value) in range.iter().enumerate() {
        if let Value::Error(error) = value {
            return Err(*error);
        }
        if criterion.matches(value) {
            if name == "COUNTIF" {
                total += 1.0;
            } else if let Some(sum) = sums
                .get(index)
                .filter(|sum| !matches!(sum, Value::Text(_) | Value::Empty))
            {
                total += sum.number()?;
            }
        }
    }
    finite(total)
}

struct Criterion {
    op: &'static str,
    right: Value,
    wildcard: Option<Regex>,
}

impl Criterion {
    fn new(value: &Value) -> Result<Self, Error> {
        let value = if matches!(value, Value::Date(_)) {
            String::new()
        } else {
            value.text()?
        };
        let op = ["<=", ">=", "<>", "<", ">", "="]
            .into_iter()
            .find(|op| value.starts_with(op))
            .unwrap_or("");
        let rhs = &value[op.len()..];
        let numeric = rhs.trim().parse::<f64>().ok().filter(|n| n.is_finite());
        let right = if let Some(n) = numeric {
            Value::Number(n)
        } else if rhs.eq_ignore_ascii_case("true") {
            Value::Boolean(true)
        } else if rhs.eq_ignore_ascii_case("false") {
            Value::Boolean(false)
        } else {
            Value::Text(rhs.into())
        };
        let wildcard = if matches!(op, "" | "=")
            && matches!(right, Value::Text(_))
            && rhs.contains(['*', '?'])
        {
            let mut pattern = String::from("(?i)^");
            for ch in rhs.chars() {
                match ch {
                    '*' => pattern.push_str(".*"),
                    '?' => pattern.push('.'),
                    value => pattern.push_str(&regex_lite::escape(&value.to_string())),
                }
            }
            pattern.push('$');
            Some(Regex::new(&pattern).map_err(|_| Error::Value)?)
        } else {
            None
        };
        Ok(Self {
            op,
            right,
            wildcard,
        })
    }

    fn matches(&self, value: &Value) -> bool {
        if let Some(pattern) = &self.wildcard {
            return matches!(value,Value::Text(text)if pattern.is_match(text));
        }
        let Ok(result) = compare(value, &self.right) else {
            return false;
        };
        match self.op {
            "<>" => result != Ordering::Equal,
            "<" => result == Ordering::Less,
            ">" => result == Ordering::Greater,
            "<=" => result != Ordering::Greater,
            ">=" => result != Ordering::Less,
            _ => result == Ordering::Equal,
        }
    }
}

fn logic(name: &str, args: &[Argument]) -> Result<Value, Error> {
    let one = first(args, 0);
    let two = first(args, 1);
    match name {
        "IF" if (2..=3).contains(&args.len()) => Ok(if one.boolean()? {
            two.clone()
        } else if args.len() == 3 {
            first(args, 2).clone()
        } else {
            Value::Boolean(false)
        }),
        "IFERROR" if args.len() == 2 => Ok(if matches!(one, Value::Error(_)) {
            two.clone()
        } else {
            one.clone()
        }),
        "ISERROR" => Ok(Value::Boolean(matches!(one, Value::Error(_)))),
        "ISNUMBER" => Ok(Value::Boolean(matches!(one, Value::Number(_)))),
        "ISBLANK" => Ok(Value::Boolean(matches!(one, Value::Empty))),
        "NOT" if args.len() == 1 => Ok(Value::Boolean(!one.boolean()?)),
        "AND" | "OR" if !args.is_empty() => {
            let decisive = name == "OR";
            for value in all(args) {
                if value.boolean()? == decisive {
                    return Ok(Value::Boolean(decisive));
                }
            }
            Ok(Value::Boolean(!decisive))
        }
        "IFS" if args.len() >= 2 && args.len() % 2 == 0 => {
            for i in (0..args.len()).step_by(2) {
                if first(args, i).boolean()? {
                    return Ok(first(args, i + 1).clone());
                }
            }
            Err(Error::Missing)
        }
        "SWITCH" if args.len() >= 3 => {
            for i in (1..args.len() - 1).step_by(2) {
                if compare(one, first(args, i))? == Ordering::Equal {
                    return Ok(first(args, i + 1).clone());
                }
            }
            if args.len() % 2 == 0 {
                Ok(first(args, args.len() - 1).clone())
            } else {
                Err(Error::Missing)
            }
        }
        _ => Err(Error::Value),
    }
}

fn text(name: &str, args: &[Argument]) -> Result<Value, Error> {
    if matches!(name, "CONCAT" | "CONCATENATE") {
        let mut output = String::new();
        for value in all(args) {
            output.push_str(&value.text()?);
            if output.len() > 1_048_576 {
                return Err(Error::Value);
            }
        }
        return Ok(Value::Text(output));
    }
    let input = first(args, 0).text()?;
    let number = |index| {
        first(args, index).number().and_then(|n| {
            if (0.0..=1_048_576.0).contains(&n) {
                Ok(n.trunc() as usize)
            } else {
                Err(Error::Value)
            }
        })
    };
    let output = match name {
        "LEN" => return finite(input.encode_utf16().count() as f64),
        "TRIM" => input.split_whitespace().collect::<Vec<_>>().join(" "),
        "UPPER" => input.to_uppercase(),
        "LOWER" => input.to_lowercase(),
        "LEFT" | "RIGHT" => {
            let count = if args.len() > 1 { number(1)? } else { 1 };
            let skip = if name == "RIGHT" {
                if count == 0 && first(args, 1).number()? > 0.0 {
                    return Ok(Value::Text(input));
                }
                input.encode_utf16().count().saturating_sub(count)
            } else {
                0
            };
            utf16_slice(&input, skip, count)
        }
        "MID" if args.len() == 3 => utf16_slice(
            &input,
            number(1)?.checked_sub(1).ok_or(Error::Value)?,
            number(2)?,
        ),
        "SUBSTITUTE" if (3..=4).contains(&args.len()) => {
            let old = first(args, 1).text()?;
            let new = first(args, 2).text()?;
            if old.is_empty() {
                input
            } else if args.len() == 3 {
                let growth = input
                    .matches(&old)
                    .count()
                    .saturating_mul(new.len().saturating_sub(old.len()));
                if input.len().saturating_add(growth) > 1_048_576 {
                    return Err(Error::Value);
                }
                input.replace(&old, &new)
            } else {
                let index = number(3)?.checked_sub(1).ok_or(Error::Value)?;
                if let Some((start, _)) = input.match_indices(&old).nth(index) {
                    format!("{}{}{}", &input[..start], new, &input[start + old.len()..])
                } else {
                    input
                }
            }
        }
        _ => return Err(Error::Value),
    };
    Ok(Value::Text(output))
}

fn utf16_slice(value: &str, start: usize, length: usize) -> String {
    let units: Vec<_> = value.encode_utf16().skip(start).take(length).collect();
    String::from_utf16_lossy(&units)
}

fn math(name: &str, args: &[Argument]) -> Result<Value, Error> {
    let x = first(args, 0).number()?;
    let n = |fallback| {
        if args.len() > 1 {
            first(args, 1).number()
        } else {
            Ok(fallback)
        }
    };
    let result = match name {
        "ROUND" => {
            let scale = 10f64.powf(n(0.0)?.floor());
            (x * scale + 0.5).floor() / scale
        }
        "ABS" => x.abs(),
        "INT" => x.floor(),
        "SQRT" if x >= 0.0 => x.sqrt(),
        "SQRT" => return Err(Error::Number),
        "POWER" if args.len() == 2 => x.powf(n(0.0)?),
        "MOD" if args.len() == 2 => {
            let v = n(0.0)?;
            if v == 0.0 {
                return Err(Error::DivisionByZero);
            }
            x - v * (x / v).floor()
        }
        "CEILING" => {
            let scale = n(1.0)?;
            if scale == 0.0 {
                0.0
            } else {
                (x / scale).ceil() * scale
            }
        }
        "FLOOR" => {
            let scale = n(1.0)?;
            if scale == 0.0 {
                return Err(Error::DivisionByZero);
            }
            (x / scale).floor() * scale
        }
        _ => return Err(Error::Value),
    };
    finite(result)
}

fn dates(name: &str, args: &[Argument], now: DateTime<Utc>) -> Result<Value, Error> {
    let as_date = |index| match first(args, index) {
        Value::Date(date) => Ok(*date),
        value => serial_to_date(value.number()?),
    };
    let date = |day: NaiveDate| {
        day.and_hms_opt(0, 0, 0)
            .map(|day| Value::Date(day.and_utc()))
            .ok_or(Error::Number)
    };
    match name {
        "NOW" => Ok(Value::Date(now)),
        "TODAY" => date(now.date_naive()),
        "YEAR" => finite(f64::from(as_date(0)?.year())),
        "MONTH" => finite(f64::from(as_date(0)?.month())),
        "DAY" => finite(f64::from(as_date(0)?.day())),
        "DATE" if args.len() == 3 => {
            let integer = |index| {
                let number = first(args, index).number()?.floor();
                if !(-1_000_000.0..=1_000_000.0).contains(&number) {
                    return Err(Error::Number);
                }
                Ok(number as i32)
            };
            let mut year = integer(0)?;
            if year < 100 {
                year += 1900;
            }
            let months = integer(1)? - 1;
            let start = NaiveDate::from_ymd_opt(
                year + months.div_euclid(12),
                months.rem_euclid(12) as u32 + 1,
                1,
            )
            .ok_or(Error::Number)?;
            let days = integer(2)? - 1;
            let days_abs = Days::new(u64::from(days.unsigned_abs()));
            date(
                if days < 0 {
                    start.checked_sub_days(days_abs)
                } else {
                    start.checked_add_days(days_abs)
                }
                .ok_or(Error::Number)?,
            )
        }
        "DATEDIFF" | "DATEDIF" if args.len() == 3 => {
            let start = as_date(0)?;
            let end = as_date(1)?;
            let secs = end.signed_duration_since(start).num_seconds();
            let months = (end.year() - start.year()) * 12 + end.month() as i32
                - start.month() as i32
                - i32::from(end.day() < start.day());
            let unit = first(args, 2).text()?.to_ascii_uppercase();
            let amount = match unit.as_str() {
                "S" => secs,
                "MIN" => secs.div_euclid(60),
                "H" => secs.div_euclid(3600),
                "D" => secs.div_euclid(86400),
                "M" => i64::from(months),
                "Y" => i64::from(months.div_euclid(12)),
                _ => return Err(Error::Value),
            };
            finite(amount as f64)
        }
        _ => Err(Error::Value),
    }
}
