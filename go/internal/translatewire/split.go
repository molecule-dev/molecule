package translatewire

import "regexp"

type Splitter struct{ protect *regexp.Regexp }

type SplitText struct {
	Pieces    []string
	Originals []string
}

// NewSplitter constructs a reusable matcher for literal protected values and reserved markers.
func NewSplitter(protected, reservedPatterns []string) (Splitter, error) {
	pattern, err := protectPattern(protected, reservedPatterns)
	return Splitter{pattern}, err
}

func (s Splitter) Split(text string) SplitText {
	if s.protect == nil {
		return SplitText{Pieces: []string{text}}
	}
	var result SplitText
	start := 0
	for _, index := range s.protect.FindAllStringIndex(text, -1) {
		result.Pieces = append(result.Pieces, text[start:index[0]])
		result.Originals = append(result.Originals, text[index[0]:index[1]])
		start = index[1]
	}
	result.Pieces = append(result.Pieces, text[start:])
	return result
}
