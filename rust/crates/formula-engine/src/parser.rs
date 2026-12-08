use std::{fmt, sync::LazyLock};

use regex_lite::Regex;

use crate::{Cell, Error, Range, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unary {
    Plus,
    Minus,
    Percent,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Binary {
    Add,
    Subtract,
    Multiply,
    Divide,
    Power,
    Concat,
    Equal,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ast {
    Literal(Value),
    Reference(Cell),
    Range(Range),
    Unary(Unary, Box<Ast>),
    Binary(Binary, Box<Ast>, Box<Ast>),
    Call(String, Vec<Ast>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParseError {
    pub position: usize,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid formula at byte {}", self.position)
    }
}
impl std::error::Error for ParseError {}

#[derive(Clone, Debug)]
enum Token<'a> {
    Number(f64),
    Text(String),
    Word(&'a str),
    Symbol(&'a str),
    Error(Error),
    End,
}

static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?").unwrap());

const ERROR_LITERALS: [Error; 7] = [
    Error::DivisionByZero,
    Error::Value,
    Error::Reference,
    Error::Name,
    Error::Number,
    Error::Missing,
    Error::Circular,
];

fn tokens(input: &str) -> Result<Vec<(usize, Token<'_>)>, ParseError> {
    let mut out = Vec::new();
    let mut position = 0;
    while position < input.len() {
        let raw = &input[position..];
        let remaining = raw.trim_start();
        position += raw.len() - remaining.len();
        if remaining.is_empty() {
            break;
        }
        let error = ParseError { position };
        if out.len() >= 1024 {
            return Err(error);
        }
        let mut chars = remaining.chars();
        let initial = chars.next().ok_or(error)?;
        let (token, length) = match initial {
            '"' => {
                let mut content = String::new();
                let mut closed = None;
                let mut quoted = remaining[1..].char_indices().peekable();
                while let Some((index, value)) = quoted.next() {
                    if value == '"' {
                        if quoted.next_if(|(_, next)| *next == '"').is_some() {
                            content.push('"');
                        } else {
                            closed = Some(index + 2);
                            break;
                        }
                    } else {
                        content.push(value);
                    }
                }
                (Token::Text(content), closed.ok_or(error)?)
            }
            '#' => {
                let source = remaining.to_ascii_uppercase();
                let known = ERROR_LITERALS
                    .into_iter()
                    .find(|code| source.starts_with(code.code()))
                    .ok_or(error)?;
                (Token::Error(known), known.code().len())
            }
            '.' | '0'..='9' => {
                let found = NUMBER.find(remaining).ok_or(error)?.as_str();
                let number = found
                    .parse::<f64>()
                    .ok()
                    .filter(|number| number.is_finite())
                    .ok_or(error)?;
                (Token::Number(number), found.len())
            }
            '$' | '_' | 'a'..='z' | 'A'..='Z' => {
                let length = remaining
                    .bytes()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'$' | b'_' | b'.'))
                    .count();
                (Token::Word(&remaining[..length]), length)
            }
            '+' | '-' | '%' | '*' | '/' | '^' | '&' | '=' | '<' | '>' | '(' | ')' | ',' | ':' => {
                let length = if ["<=", ">=", "<>"]
                    .iter()
                    .any(|op| remaining.starts_with(op))
                {
                    2
                } else {
                    1
                };
                (Token::Symbol(&remaining[..length]), length)
            }
            _ => return Err(error),
        };
        out.push((position, token));
        position += length;
    }
    out.push((input.len(), Token::End));
    Ok(out)
}

pub fn parse_formula(input: &str) -> Result<Ast, ParseError> {
    if input.len() > 64 * 1024 {
        return Err(ParseError { position: 0 });
    }
    let input = input.trim_start();
    let input = input.strip_prefix('=').unwrap_or(input);
    let mut parser = Parser {
        tokens: tokens(input)?,
        index: 0,
    };
    let ast = parser.expression(0, 0)?;
    if !matches!(parser.peek(), Token::End) {
        return Err(parser.error());
    }
    Ok(ast)
}

struct Parser<'a> {
    tokens: Vec<(usize, Token<'a>)>,
    index: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> &Token<'a> {
        &self.tokens[self.index].1
    }
    fn error(&self) -> ParseError {
        ParseError {
            position: self.tokens[self.index].0,
        }
    }
    fn take(&mut self) -> Token<'a> {
        let token = self.peek().clone();
        if !matches!(token, Token::End) {
            self.index += 1;
        }
        token
    }
    fn symbol(&mut self, expected: &str) -> bool {
        if matches!(self.peek(),Token::Symbol(actual) if *actual==expected) {
            self.index += 1;
            true
        } else {
            false
        }
    }

    fn expression(&mut self, minimum: u8, depth: usize) -> Result<Ast, ParseError> {
        if depth > 96 {
            return Err(self.error());
        }
        let error = self.error();
        let mut node = match self.take() {
            Token::Number(value) => Ast::Literal(Value::Number(value)),
            Token::Text(value) => Ast::Literal(Value::Text(value)),
            Token::Error(error) => Ast::Literal(Value::Error(error)),
            Token::Symbol(op @ ("+" | "-")) => Ast::Unary(
                if op == "+" { Unary::Plus } else { Unary::Minus },
                Box::new(self.expression(9, depth + 1)?),
            ),
            Token::Symbol("(") => {
                let node = self.expression(0, depth + 1)?;
                if !self.symbol(")") {
                    return Err(self.error());
                }
                node
            }
            Token::Word(word) if self.symbol("(") => {
                let mut arguments = Vec::new();
                if !self.symbol(")") {
                    loop {
                        arguments.push(self.expression(0, depth + 1)?);
                        if self.symbol(")") {
                            break;
                        }
                        if !self.symbol(",") {
                            return Err(self.error());
                        }
                    }
                }
                Ast::Call(word.to_ascii_uppercase(), arguments)
            }
            Token::Word(word)
                if word.eq_ignore_ascii_case("true") || word.eq_ignore_ascii_case("false") =>
            {
                Ast::Literal(Value::Boolean(word.eq_ignore_ascii_case("true")))
            }
            Token::Word(word) => {
                let first = Cell::parse(word).ok_or(error)?;
                if self.symbol(":") {
                    let error = self.error();
                    let Token::Word(second) = self.take() else {
                        return Err(error);
                    };
                    Ast::Range(Range::new(first, Cell::parse(second).ok_or(error)?))
                } else {
                    Ast::Reference(first)
                }
            }
            _ => return Err(error),
        };
        if minimum <= 8 && self.symbol("%") {
            node = Ast::Unary(Unary::Percent, Box::new(node));
        }
        while let Token::Symbol(symbol) = self.peek() {
            let Some((op, left, right)) = operator(symbol) else {
                break;
            };
            if left < minimum {
                break;
            }
            self.take();
            node = Ast::Binary(
                op,
                Box::new(node),
                Box::new(self.expression(right, depth + 1)?),
            );
        }
        Ok(node)
    }
}

fn operator(symbol: &str) -> Option<(Binary, u8, u8)> {
    let (op, binding) = match symbol {
        "=" => (Binary::Equal, 1),
        "<>" => (Binary::NotEqual, 1),
        "<" => (Binary::Less, 1),
        "<=" => (Binary::LessEqual, 1),
        ">" => (Binary::Greater, 1),
        ">=" => (Binary::GreaterEqual, 1),
        "&" => (Binary::Concat, 3),
        "+" => (Binary::Add, 4),
        "-" => (Binary::Subtract, 4),
        "*" => (Binary::Multiply, 5),
        "/" => (Binary::Divide, 5),
        "^" => return Some((Binary::Power, 7, 7)),
        _ => return None,
    };
    Some((op, binding, binding + 1))
}
