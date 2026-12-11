use std::{borrow::Cow, cmp::Ordering};

use molecule_api::middleware::validation::{coerce_number, coerce_numeric_text};
use serde_json::{Map, Value};

const MAX_EXPRESSION_BYTES: usize = 8192;
const MAX_DEPTH: usize = 64;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Operator {
    Or,
    And,
    Equal,
    StrictEqual,
    NotEqual,
    StrictNotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
}

impl Operator {
    fn precedence(self) -> u8 {
        match self {
            Self::Or => 1,
            Self::And => 2,
            Self::Equal | Self::StrictEqual | Self::NotEqual | Self::StrictNotEqual => 3,
            _ => 4,
        }
    }
}

enum Token {
    Op(Operator),
    Symbol(char),
    Word(String),
    Literal(Value),
    Number(f64),
}

/// Interpret conditions as bounded expressions over application data.
pub fn evaluate(expression: &str, context: &Map<String, Value>) -> bool {
    if expression.len() > MAX_EXPRESSION_BYTES {
        return false;
    }
    let Some(tokens) = tokenize(expression) else {
        return false;
    };
    let mut parser = Parser {
        items: tokens.into_iter().peekable(),
        root: context,
    };
    parser
        .expression(1, 0)
        .is_some_and(|value| parser.items.peek().is_none() && value.truthy())
}

pub(crate) fn permitted_key(key: &str) -> bool {
    !key.is_empty() && !matches!(key, "__proto__" | "constructor" | "prototype")
}

fn tokenize(source: &str) -> Option<Vec<Token>> {
    let mut input = source.chars().peekable();
    let mut tokens = Vec::new();
    while let Some(character) = input.next() {
        let token = match character {
            ' ' | '\t' | '\n' | '\r' => continue,
            c if c.is_ascii_digit() => {
                let mut value = String::from(c);
                while input
                    .peek()
                    .is_some_and(|next| next.is_ascii_digit() || *next == '.')
                {
                    value.push(input.next()?);
                }
                Token::Number(coerce_numeric_text(&value))
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let mut word = String::from(c);
                while input
                    .peek()
                    .is_some_and(|next| next.is_ascii_alphanumeric() || *next == '_')
                {
                    word.push(input.next()?);
                }
                Token::Word(word)
            }
            quote @ ('\'' | '"') => {
                let mut literal = String::new();
                loop {
                    match input.next()? {
                        c if c == quote => break,
                        '\\' => literal.push(match input.next()? {
                            'n' => '\n',
                            't' => '\t',
                            'r' => '\r',
                            c => c,
                        }),
                        c => literal.push(c),
                    }
                }
                Token::Literal(Value::String(literal))
            }
            '|' if input.next_if_eq(&'|').is_some() => Token::Op(Operator::Or),
            '&' if input.next_if_eq(&'&').is_some() => Token::Op(Operator::And),
            '=' if input.next_if_eq(&'=').is_some() => {
                Token::Op(if input.next_if_eq(&'=').is_some() {
                    Operator::StrictEqual
                } else {
                    Operator::Equal
                })
            }
            '!' if input.next_if_eq(&'=').is_some() => {
                Token::Op(if input.next_if_eq(&'=').is_some() {
                    Operator::StrictNotEqual
                } else {
                    Operator::NotEqual
                })
            }
            '<' => Token::Op(if input.next_if_eq(&'=').is_some() {
                Operator::LessEqual
            } else {
                Operator::Less
            }),
            '>' => Token::Op(if input.next_if_eq(&'=').is_some() {
                Operator::GreaterEqual
            } else {
                Operator::Greater
            }),
            symbol @ ('!' | '-' | '(' | ')' | '.' | '[' | ']' | '$') => Token::Symbol(symbol),
            _ => return None,
        };
        tokens.push(token);
    }
    Some(tokens)
}

enum Datum {
    Undefined,
    Value(Value),
    Number(f64),
}

impl Datum {
    fn boolean(flag: bool) -> Self {
        Self::Value(Value::Bool(flag))
    }

    fn truthy(&self) -> bool {
        match self {
            Self::Undefined | Self::Value(Value::Null) => false,
            Self::Value(Value::Bool(flag)) => *flag,
            Self::Value(Value::Number(number)) => {
                number.as_f64().is_some_and(|number| number != 0.0)
            }
            Self::Number(number) => *number != 0.0 && !number.is_nan(),
            Self::Value(Value::String(text)) => !text.is_empty(),
            Self::Value(_) => true,
        }
    }

    fn number(&self) -> f64 {
        match self {
            Self::Undefined => f64::NAN,
            Self::Number(number) => *number,
            Self::Value(value @ (Value::Array(_) | Value::Object(_))) => {
                coerce_numeric_text(&stringify(value))
            }
            Self::Value(value) => coerce_number(value),
        }
    }

    fn strict_number(&self) -> Option<f64> {
        match self {
            Self::Number(number) => Some(*number),
            Self::Value(Value::Number(number)) => number.as_f64(),
            _ => None,
        }
    }

    fn primitive_string(&self) -> Option<Cow<'_, str>> {
        match self {
            Self::Value(Value::String(text)) => Some(Cow::Borrowed(text)),
            Self::Value(value @ (Value::Array(_) | Value::Object(_))) => {
                Some(Cow::Owned(stringify(value)))
            }
            _ => None,
        }
    }

    fn compound(&self) -> bool {
        matches!(self, Self::Value(Value::Array(_) | Value::Object(_)))
    }

    fn key(&self) -> String {
        match self {
            Self::Undefined => "undefined".into(),
            Self::Value(value) => stringify(value),
            Self::Number(number) => ryu_js::Buffer::new().format(*number).to_owned(),
        }
    }

    fn member(&self, key: &str) -> Self {
        match self {
            Self::Value(value) => member(value, key).map_or(Self::Undefined, Self::Value),
            _ => Self::Undefined,
        }
    }
}

pub(crate) fn stringify(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".into(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| {
                if part.is_null() {
                    String::new()
                } else {
                    stringify(part)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(number) => number.as_f64().map_or_else(
            || number.to_string(),
            |number| ryu_js::Buffer::new().format(number).to_owned(),
        ),
        _ => value.to_string(),
    }
}

pub(crate) fn member(value: &Value, key: &str) -> Option<Value> {
    if !permitted_key(key) {
        return None;
    }
    match value {
        Value::Object(object) => object.get(key).cloned(),
        Value::Array(items) if key == "length" => Some(items.len().into()),
        Value::Array(items) => items.get(index(key)?).cloned(),
        Value::String(text) if key == "length" => Some(text.encode_utf16().count().into()),
        Value::String(text) => text
            .encode_utf16()
            .nth(index(key)?)
            .and_then(|unit| char::from_u32(unit.into()))
            .map(|value| Value::String(value.to_string())),
        _ => None,
    }
}

fn index(text: &str) -> Option<usize> {
    let index: usize = text.parse().ok()?;
    (index.to_string() == text).then_some(index)
}

struct Parser<'a> {
    items: std::iter::Peekable<std::vec::IntoIter<Token>>,
    root: &'a Map<String, Value>,
}

impl Parser<'_> {
    fn expression(&mut self, minimum: u8, depth: usize) -> Option<Datum> {
        if depth >= MAX_DEPTH {
            return None;
        }
        let mut left = self.primary(depth + 1)?;
        while let Some(Token::Op(operator)) = self.items.peek() {
            let operator = *operator;
            let precedence = operator.precedence();
            if precedence < minimum {
                break;
            }
            self.items.next();
            let right = self.expression(precedence + 1, depth + 1)?;
            left = apply(operator, left, right);
        }
        Some(left)
    }

    fn primary(&mut self, depth: usize) -> Option<Datum> {
        if depth >= MAX_DEPTH {
            return None;
        }
        match self.items.next()? {
            Token::Symbol('!') => Some(Datum::boolean(!self.primary(depth + 1)?.truthy())),
            Token::Symbol('-') => Some(Datum::Number(-self.primary(depth + 1)?.number())),
            Token::Symbol('(') => {
                let value = self.expression(1, depth + 1)?;
                self.consume(')').then_some(value)
            }
            Token::Symbol('$') => self.path(depth + 1),
            Token::Literal(value) => Some(Datum::Value(value)),
            Token::Number(number) => Some(Datum::Number(number)),
            Token::Word(word) => match word.as_str() {
                "true" => Some(Datum::boolean(true)),
                "false" => Some(Datum::boolean(false)),
                "null" => Some(Datum::Value(Value::Null)),
                "undefined" => Some(Datum::Undefined),
                _ => None,
            },
            _ => None,
        }
    }

    fn path(&mut self, depth: usize) -> Option<Datum> {
        let mut value = None;
        loop {
            let key = if self.consume('.') {
                let Token::Word(word) = self.items.next()? else {
                    return None;
                };
                word
            } else if self.consume('[') {
                let key = self.expression(1, depth + 1)?.key();
                if !self.consume(']') {
                    return None;
                }
                key
            } else {
                break;
            };
            value = Some(value.map_or_else(
                || {
                    if permitted_key(&key) {
                        self.root
                            .get(&key)
                            .cloned()
                            .map_or(Datum::Undefined, Datum::Value)
                    } else {
                        Datum::Undefined
                    }
                },
                |datum: Datum| datum.member(&key),
            ));
        }
        Some(value.unwrap_or_else(|| Datum::Value(Value::Object(self.root.clone()))))
    }

    fn consume(&mut self, symbol: char) -> bool {
        if matches!(self.items.peek(), Some(Token::Symbol(found)) if *found == symbol) {
            self.items.next();
            true
        } else {
            false
        }
    }
}

fn apply(operator: Operator, left: Datum, right: Datum) -> Datum {
    match operator {
        Operator::Or => {
            if left.truthy() {
                left
            } else {
                right
            }
        }
        Operator::And => {
            if left.truthy() {
                right
            } else {
                left
            }
        }
        Operator::Equal | Operator::StrictEqual | Operator::NotEqual | Operator::StrictNotEqual => {
            let strict = matches!(operator, Operator::StrictEqual | Operator::StrictNotEqual);
            let exact = match (&left, &right) {
                (Datum::Undefined, Datum::Undefined)
                | (Datum::Value(Value::Null), Datum::Value(Value::Null)) => true,
                (Datum::Value(Value::String(a)), Datum::Value(Value::String(b))) => a == b,
                (Datum::Value(Value::Bool(a)), Datum::Value(Value::Bool(b))) => a == b,
                _ => left
                    .strict_number()
                    .zip(right.strict_number())
                    .is_some_and(|(a, b)| a == b),
            };
            let nullish = matches!(
                (&left, &right),
                (Datum::Value(Value::Null), Datum::Undefined)
                    | (Datum::Undefined, Datum::Value(Value::Null))
            );
            let comparable = !matches!(left, Datum::Value(Value::Null))
                && !matches!(right, Datum::Value(Value::Null))
                && !(left.compound() && right.compound());
            let loose = !strict
                && (nullish
                    || comparable
                        && match (left.primitive_string(), right.primitive_string()) {
                            (Some(a), Some(b)) => a == b,
                            _ => left.number() == right.number(),
                        });
            let negative = matches!(operator, Operator::NotEqual | Operator::StrictNotEqual);
            Datum::boolean((exact || loose) != negative)
        }
        Operator::Less | Operator::LessEqual | Operator::Greater | Operator::GreaterEqual => {
            let comparison = match (left.primitive_string(), right.primitive_string()) {
                (Some(a), Some(b)) => Some(a.encode_utf16().cmp(b.encode_utf16())),
                _ => left.number().partial_cmp(&right.number()),
            };
            Datum::boolean(comparison.is_some_and(|order| match operator {
                Operator::Less => order == Ordering::Less,
                Operator::LessEqual => order != Ordering::Greater,
                Operator::Greater => order == Ordering::Greater,
                Operator::GreaterEqual => order != Ordering::Less,
                _ => false,
            }))
        }
    }
}
