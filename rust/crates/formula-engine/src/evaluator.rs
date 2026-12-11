use std::cmp::Ordering;

use chrono::{DateTime, Utc};

use crate::{Ast, Binary, Cell, Error, Unary, Value, compare, functions};

#[derive(Clone, Copy, Debug, Default)]
pub struct EvaluateOptions {
    pub now: Option<DateTime<Utc>>,
}

pub fn evaluate(
    ast: &Ast,
    mut resolve: impl FnMut(Cell) -> Value,
    options: EvaluateOptions,
) -> Value {
    let now = options.now.unwrap_or_else(Utc::now);
    let mut fuel = 131_072;
    match value(ast, &mut resolve, now, &mut fuel, 0) {
        Ok(value) => value,
        Err(error) => Value::Error(error),
    }
}

fn value(
    ast: &Ast,
    resolve: &mut impl FnMut(Cell) -> Value,
    now: DateTime<Utc>,
    fuel: &mut usize,
    depth: usize,
) -> Result<Value, Error> {
    *fuel = fuel.checked_sub(1).ok_or(Error::Number)?;
    if depth > 512 {
        return Err(Error::Number);
    }
    match ast {
        Ast::Literal(value) => Ok(value.clone()),
        Ast::Reference(cell) => Ok(resolve(*cell)),
        Ast::Range(range) => Ok(resolve(range.start)),
        Ast::Unary(op, operand) => {
            let operand = value(operand, resolve, now, fuel, depth + 1)?;
            let computed = operand.number().and_then(|n| {
                finite(match op {
                    Unary::Plus => n,
                    Unary::Minus => -n,
                    Unary::Percent => n / 100.0,
                })
            });
            Ok(computed.unwrap_or_else(Value::Error))
        }
        Ast::Binary(op, left, right) => {
            let left = value(left, resolve, now, fuel, depth + 1)?;
            if matches!(left, Value::Error(_)) {
                return Ok(left);
            }
            let right = value(right, resolve, now, fuel, depth + 1)?;
            Ok(binary(*op, &left, &right).unwrap_or_else(Value::Error))
        }
        Ast::Call(name, arguments) => {
            let Some(builtin) = functions::Builtin::named(name) else {
                return Ok(Value::Error(Error::Name));
            };
            let args = arguments
                .iter()
                .map(|arg| {
                    if let Ast::Range(range) = arg {
                        let cells = range.cells()?;
                        let mut values = Vec::new();
                        for cell in cells {
                            *fuel = fuel.checked_sub(1).ok_or(Error::Number)?;
                            values.push(resolve(cell));
                        }
                        Ok(functions::Argument::Range(values))
                    } else {
                        // Cell errors remain values so IF, IFERROR and ISERROR can select or inspect them.
                        let computed =
                            value(arg, resolve, now, fuel, depth + 1).unwrap_or_else(Value::Error);
                        Ok(functions::Argument::Scalar(computed))
                    }
                })
                .collect::<Result<Vec<_>, Error>>()?;
            Ok(builtin.call(&args, now).unwrap_or_else(Value::Error))
        }
    }
}

fn binary(op: Binary, left: &Value, right: &Value) -> Result<Value, Error> {
    let order = |expected: Ordering| compare(left, right).map(|actual| actual == expected);
    let comparison = match op {
        Binary::Equal => Some(order(Ordering::Equal)?),
        Binary::NotEqual => Some(!order(Ordering::Equal)?),
        Binary::Less => Some(order(Ordering::Less)?),
        Binary::LessEqual => Some(!order(Ordering::Greater)?),
        Binary::Greater => Some(order(Ordering::Greater)?),
        Binary::GreaterEqual => Some(!order(Ordering::Less)?),
        _ => None,
    };
    if let Some(result) = comparison {
        return Ok(Value::Boolean(result));
    }
    if op == Binary::Concat {
        return Ok(Value::Text(left.text()? + &right.text()?));
    }
    let l = left.number()?;
    let r = right.number()?;
    let computed = match op {
        Binary::Add => l + r,
        Binary::Subtract => l - r,
        Binary::Multiply => l * r,
        Binary::Divide if r == 0.0 => return Err(Error::DivisionByZero),
        Binary::Divide => l / r,
        Binary::Power => l.powf(r),
        _ => return Err(Error::Value),
    };
    finite(computed)
}

pub(crate) fn finite(value: f64) -> Result<Value, Error> {
    if value.is_finite() {
        Ok(Value::Number(value))
    } else {
        Err(Error::Number)
    }
}
