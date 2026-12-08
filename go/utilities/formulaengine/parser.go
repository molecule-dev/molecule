package formulaengine

import (
	"fmt"
	"strconv"
	"strings"
)

const maxFormulaBytes = 64 << 10
const maxFormulaTokens = 2048
const maxExpressionDepth = 128

type TokenKind string

const (
	TokenNumber     TokenKind = "number"
	TokenString     TokenKind = "string"
	TokenBoolean    TokenKind = "boolean"
	TokenError      TokenKind = "error"
	TokenIdentifier TokenKind = "identifier"
	TokenReference  TokenKind = "reference"
	TokenRange      TokenKind = "range"
	TokenOperator   TokenKind = "op"
	TokenOpen       TokenKind = "lparen"
	TokenClose      TokenKind = "rparen"
	TokenComma      TokenKind = "comma"
)

type Token struct {
	Kind     TokenKind
	Text     string
	Position int
}

var errorCodes = []ErrorCode{DivZero, Invalid, BadRef, BadName, BadNum, Missing, Cycle}

func digit(b byte) bool  { return b >= '0' && b <= '9' }
func letter(b byte) bool { return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' }

func Tokenize(input string) ([]Token, error) {
	if len(input) > maxFormulaBytes {
		return nil, fmt.Errorf("formula exceeds %d bytes", maxFormulaBytes)
	}
	tokens := make([]Token, 0)
	for i := 0; i < len(input); {
		if strings.ContainsRune(" \r\n\t", rune(input[i])) {
			i++
			continue
		}
		token, end, err := nextToken(input, i)
		if err != nil {
			return nil, err
		}
		if len(tokens) == maxFormulaTokens {
			return nil, fmt.Errorf("formula exceeds %d tokens", maxFormulaTokens)
		}
		tokens = append(tokens, token)
		i = end
	}
	return tokens, nil
}

func nextToken(input string, start int) (Token, int, error) {
	ch := input[start]
	i := start + 1
	var kind TokenKind
	switch {
	case ch == '"':
		var value strings.Builder
		for i < len(input) {
			if input[i] != '"' {
				value.WriteByte(input[i])
				i++
				continue
			}
			if i+1 >= len(input) || input[i+1] != '"' {
				return Token{TokenString, value.String(), start}, i + 1, nil
			}
			value.WriteByte('"')
			i += 2
		}
		return Token{}, i, fmt.Errorf("unterminated string literal at position %d", start)
	case ch == '#':
		for _, code := range errorCodes {
			if strings.HasPrefix(input[start:], string(code)) {
				return Token{TokenError, string(code), start}, start + len(code), nil
			}
		}
		return Token{}, i, fmt.Errorf("unrecognized error code at position %d", start)
	case digit(ch) || ch == '.' && i < len(input) && digit(input[i]):
		i = scanNumber(input, start)
		kind = TokenNumber
	case letter(ch) || ch == '$' || ch == '_':
		for i < len(input) && (letter(input[i]) || digit(input[i]) || strings.ContainsRune("$_.:", rune(input[i]))) {
			i++
		}
		part := input[start:i]
		if first, last, found := strings.Cut(part, ":"); found && referenceSyntax.MatchString(first) && referenceSyntax.MatchString(last) {
			kind = TokenRange
		} else if referenceSyntax.MatchString(part) {
			kind = TokenReference
		} else if upper := strings.ToUpper(part); upper == "TRUE" || upper == "FALSE" {
			return Token{TokenBoolean, upper, start}, i, nil
		} else {
			kind = TokenIdentifier
		}
	case strings.ContainsRune("+-*/^&=<>%", rune(ch)):
		if i < len(input) && (ch == '<' && (input[i] == '=' || input[i] == '>') || ch == '>' && input[i] == '=') {
			i++
		}
		kind = TokenOperator
	case ch == '(':
		kind = TokenOpen
	case ch == ')':
		kind = TokenClose
	case ch == ',':
		kind = TokenComma
	default:
		return Token{}, i, fmt.Errorf("unexpected character at position %d", start)
	}
	return Token{kind, input[start:i], start}, i, nil
}

func scanNumber(input string, i int) int {
	for i < len(input) && digit(input[i]) {
		i++
	}
	if i < len(input) && input[i] == '.' {
		i++
		for i < len(input) && digit(input[i]) {
			i++
		}
	}
	if i < len(input) && (input[i] == 'e' || input[i] == 'E') {
		i++
		if i < len(input) && (input[i] == '-' || input[i] == '+') {
			i++
		}
		for i < len(input) && digit(input[i]) {
			i++
		}
	}
	return i
}

// Node is a parsed formula expression.
type Node interface{ expression() }

type Literal struct{ Value Value }
type Reference struct {
	Coord Coord
	Text  string
}
type RangeReference struct {
	Range Range
	Text  string
}
type Unary struct {
	Operator string
	Operand  Node
}
type Binary struct {
	Operator string
	Left     Node
	Right    Node
}
type Call struct {
	Name      string
	Arguments []Node
}

func (Literal) expression()        {}
func (Reference) expression()      {}
func (RangeReference) expression() {}
func (Unary) expression()          {}
func (Binary) expression()         {}
func (Call) expression()           {}

func ParseFormula(input string) (Node, error) {
	body := strings.TrimLeft(input, " \r\n\t")
	if strings.HasPrefix(body, "=") {
		body = body[1:]
	}
	tokens, err := Tokenize(body)
	if err != nil {
		return nil, err
	}
	if len(tokens) == 0 {
		return nil, fmt.Errorf("empty formula")
	}
	p := parser{tokens: tokens}
	result, err := p.parse(1, 0)
	if err == nil && p.peek().Kind != "" {
		err = p.unexpected()
	}
	return result, err
}

type parser struct {
	tokens []Token
	index  int
}

func (p *parser) peek() Token {
	if p.index >= len(p.tokens) {
		return Token{}
	}
	return p.tokens[p.index]
}

func (p *parser) take() Token {
	token := p.peek()
	if token.Kind != "" {
		p.index++
	}
	return token
}

func (p *parser) unexpected() error {
	if token := p.peek(); token.Kind != "" {
		return fmt.Errorf("unexpected token %q at position %d", token.Text, token.Position)
	}
	return fmt.Errorf("unexpected end of formula")
}

func precedence(token Token) int {
	if token.Kind != TokenOperator {
		return 0
	}
	switch token.Text {
	case "=", "<>", "<", "<=", ">", ">=":
		return 1
	case "&":
		return 2
	case "+", "-":
		return 3
	case "*", "/":
		return 4
	case "^":
		return 5
	case "%":
		return 6
	}
	return 0
}

func (p *parser) parse(minimum, depth int) (Node, error) {
	if depth >= maxExpressionDepth {
		return nil, fmt.Errorf("formula exceeds nesting limit")
	}
	left, err := p.primary(depth)
	if err != nil {
		return nil, err
	}
	if minimum <= 6 && p.peek().Kind == TokenOperator && p.peek().Text == "%" {
		p.take()
		left = Unary{Operator: "%", Operand: left}
	}
	for binding := precedence(p.peek()); binding >= minimum && binding < 6; binding = precedence(p.peek()) {
		operator := p.take().Text
		rightBinding := binding + 1
		if operator == "^" {
			rightBinding = binding
		}
		right, err := p.parse(rightBinding, depth+1)
		if err != nil {
			return nil, err
		}
		left = Binary{Operator: operator, Left: left, Right: right}
	}
	return left, nil
}

func (p *parser) primary(depth int) (Node, error) {
	token := p.peek()
	switch token.Kind {
	case TokenNumber, TokenString, TokenBoolean, TokenError, TokenReference, TokenRange, TokenIdentifier, TokenOpen:
		p.take()
	case TokenOperator:
		if token.Text != "+" && token.Text != "-" {
			return nil, p.unexpected()
		}
		p.take()
		operand, err := p.parse(7, depth+1)
		return Unary{Operator: token.Text, Operand: operand}, err
	default:
		return nil, p.unexpected()
	}
	switch token.Kind {
	case TokenNumber:
		n, err := strconv.ParseFloat(token.Text, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid number at position %d", token.Position)
		}
		return Literal{Number(n)}, nil
	case TokenString:
		return Literal{Text(token.Text)}, nil
	case TokenBoolean:
		return Literal{Boolean(token.Text == "TRUE")}, nil
	case TokenError:
		return Literal{Error(ErrorCode(token.Text), "")}, nil
	case TokenReference:
		coord, err := ParseReference(token.Text)
		return Reference{Coord: coord, Text: token.Text}, err
	case TokenRange:
		cells, err := ParseRange(token.Text)
		return RangeReference{Range: cells, Text: token.Text}, err
	case TokenIdentifier:
		return p.call(strings.ToUpper(token.Text), depth)
	default:
		result, err := p.parse(1, depth+1)
		if err != nil {
			return nil, err
		}
		return result, p.close()
	}
}

func (p *parser) call(name string, depth int) (Node, error) {
	call := Call{Name: name}
	if p.peek().Kind != TokenOpen {
		return call, nil
	}
	p.take()
	if p.peek().Kind == TokenClose {
		return call, p.close()
	}
	for {
		argument, err := p.parse(1, depth+1)
		if err != nil {
			return nil, err
		}
		call.Arguments = append(call.Arguments, argument)
		if p.peek().Kind != TokenComma {
			return call, p.close()
		}
		p.take()
	}
}

func (p *parser) close() error {
	if p.peek().Kind != TokenClose {
		return p.unexpected()
	}
	p.take()
	return nil
}
