package formulaengine

import (
	"errors"
	"iter"
	"math"
	"regexp"
	"strconv"
	"strings"
)

var ErrReference = errors.New("formula engine: invalid cell reference")

type Coord struct {
	Col int
	Row int
}

type Range struct {
	Start Coord
	End   Coord
}

var referenceSyntax = regexp.MustCompile("^\\$?([A-Za-z]+)\\$?([0-9]+)$")

func ColumnLettersToIndex(letters string) (int, error) {
	if len(letters) == 0 {
		return 0, ErrReference
	}
	var index int
	for _, letter := range strings.ToUpper(letters) {
		digit := int(letter-'A') + 1
		if digit < 1 || digit > 26 || index > (math.MaxInt-digit)/26 {
			return 0, ErrReference
		}
		index = index*26 + digit
	}
	return index - 1, nil
}

func ColumnIndexToLetters(index int) (string, error) {
	if index < 0 || index == math.MaxInt {
		return "", ErrReference
	}
	var buffer [32]byte
	offset := len(buffer)
	for n := index + 1; n > 0; n /= 26 {
		n--
		offset--
		buffer[offset] = 'A' + byte(n%26)
	}
	return string(buffer[offset:]), nil
}

func ParseReference(text string) (Coord, error) {
	match := referenceSyntax.FindStringSubmatch(text)
	if match == nil {
		return Coord{}, ErrReference
	}
	col, err := ColumnLettersToIndex(match[1])
	if err != nil {
		return Coord{}, err
	}
	row, err := strconv.Atoi(match[2])
	if err != nil || row < 1 {
		return Coord{}, ErrReference
	}
	return Coord{Col: col, Row: row - 1}, nil
}

func FormatReference(coord Coord) (string, error) {
	col, err := ColumnIndexToLetters(coord.Col)
	if err != nil || coord.Row < 0 || coord.Row == math.MaxInt {
		return "", ErrReference
	}
	return col + strconv.Itoa(coord.Row+1), nil
}

func CoordKey(coord Coord) string {
	return strconv.Itoa(coord.Col) + "," + strconv.Itoa(coord.Row)
}

func ParseRange(text string) (Range, error) {
	first, last, found := strings.Cut(text, ":")
	if !found {
		return Range{}, ErrReference
	}
	a, err := ParseReference(first)
	if err != nil {
		return Range{}, err
	}
	b, err := ParseReference(last)
	if err != nil {
		return Range{}, err
	}
	return Range{
		Start: Coord{Col: min(a.Col, b.Col), Row: min(a.Row, b.Row)},
		End:   Coord{Col: max(a.Col, b.Col), Row: max(a.Row, b.Row)},
	}, nil
}

func (r Range) Coordinates() iter.Seq[Coord] {
	return func(yield func(Coord) bool) {
		if r.Start.Col < 0 || r.Start.Row < 0 || r.End.Col < r.Start.Col || r.End.Row < r.Start.Row {
			return
		}
		for row := r.Start.Row; ; row++ {
			for col := r.Start.Col; ; col++ {
				if !yield(Coord{Col: col, Row: row}) {
					return
				}
				if col == r.End.Col {
					break
				}
			}
			if row == r.End.Row {
				return
			}
		}
	}
}
