// Package overlap attributes paragraphs using three-word overlaps with source sessions.
package overlap

import (
	"math"
	"regexp"
	"strings"

	"golang.org/x/text/unicode/norm"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
	"github.com/molecule-dev/molecule/go/core/textprovenance"
)

type Provider struct{}

const shingle = 3

var linkPattern = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)
var addressPattern = regexp.MustCompile(`https?://[^\s]+`)
var wordPattern = regexp.MustCompile(`[\pL\pN]+`)

func words(text string) []string {
	plain := norm.NFKC.String(text)
	plain = linkPattern.ReplaceAllString(plain, "$1")
	plain = addressPattern.ReplaceAllString(plain, " ")
	return wordPattern.FindAllString(strings.ToLower(plain), -1)
}

type key [shingle]string

type shortSource struct {
	text   string
	source textprovenance.Source
}

type index struct {
	ai        map[key][]textprovenance.Source
	user      map[key]bool
	aiTexts   []shortSource
	userTexts []string
}

func sequence(words []string, i int) key { return key{words[i], words[i+1], words[i+2]} }

func (ix *index) ingest(text string, role agenttranscript.Role, source textprovenance.Source) {
	tokens := words(text)
	if len(tokens) == 0 {
		return
	}
	whole := " " + strings.Join(tokens, " ") + " "
	if role == agenttranscript.User {
		ix.userTexts = append(ix.userTexts, whole)
		for i := 0; i+shingle <= len(tokens); i++ {
			ix.user[sequence(tokens, i)] = true
		}
		return
	}
	if role != agenttranscript.Assistant {
		return
	}
	ix.aiTexts = append(ix.aiTexts, shortSource{whole, source})
	for i := 0; i+shingle <= len(tokens); i++ {
		key := sequence(tokens, i)
		prior := ix.ai[key]
		if len(prior) == 0 || prior[len(prior)-1] != source {
			ix.ai[key] = append(prior, source)
		}
	}
}

func indexSessions(sessions []agenttranscript.Session) index {
	result := index{ai: make(map[key][]textprovenance.Source), user: make(map[key]bool)}
	for i, session := range sessions {
		for j, turn := range session.Turns {
			source := textprovenance.Source{Session: i, Turn: j}
			result.ingest(turn.Text, turn.Role, source)
			if turn.Role == agenttranscript.Assistant {
				for _, file := range turn.Files {
					result.ingest(file.Text, turn.Role, source)
				}
			}
		}
	}
	return result
}

func (ix index) origins(tokens []string) (int, map[textprovenance.Source]int) {
	votes := make(map[textprovenance.Source]int)
	if len(tokens) < shingle {
		phrase := " " + strings.Join(tokens, " ") + " "
		for _, user := range ix.userTexts {
			if strings.Contains(user, phrase) {
				return 0, votes
			}
		}
		for _, assistant := range ix.aiTexts {
			if strings.Contains(assistant.text, phrase) {
				votes[assistant.source]++
			}
		}
		if len(votes) > 0 {
			return len(tokens), votes
		}
		return 0, votes
	}
	aiWords, userWords := make([]bool, len(tokens)), make([]bool, len(tokens))
	for i := 0; i+shingle <= len(tokens); i++ {
		key := sequence(tokens, i)
		sources := ix.ai[key]
		for _, source := range sources {
			votes[source]++
		}
		for j := i; j < i+shingle; j++ {
			aiWords[j] = aiWords[j] || len(sources) > 0
			userWords[j] = userWords[j] || ix.user[key]
		}
	}
	count := 0
	for i, value := range aiWords {
		if value && !userWords[i] {
			count++
		}
	}
	return count, votes
}

func lastSource(votes map[textprovenance.Source]int) textprovenance.Source {
	var best textprovenance.Source
	var maximum int
	for source, vote := range votes {
		if vote > maximum || vote == maximum && (source.Session > best.Session || source.Session == best.Session && source.Turn > best.Turn) {
			best, maximum = source, vote
		}
	}
	return best
}

func (ix index) paragraph(number int, text string, sessions []agenttranscript.Session, minimum float64) textprovenance.Paragraph {
	tokens := words(text)
	result := textprovenance.Paragraph{Index: number, Origin: textprovenance.Human, Words: len(tokens)}
	if len(tokens) == 0 {
		return result
	}
	count, votes := ix.origins(tokens)
	result.AIWords = count
	if len(votes) == 0 || float64(count)/float64(len(tokens)) < minimum {
		return result
	}
	source := lastSource(votes)
	session := sessions[source.Session]
	result.Origin, result.Source, result.Model = textprovenance.AI, &source, session.Turns[source.Turn].Model
	if result.Model == "" {
		result.Model = session.Model
	}
	for i := source.Turn - 1; i >= 0; i-- {
		if session.Turns[i].Role == agenttranscript.User {
			result.Prompt = session.Turns[i].Text
			break
		}
	}
	return result
}

func (Provider) Attribute(input textprovenance.Input) textprovenance.Attribution {
	minimum := 0.5
	if input.Options.MinAIShare != nil && !math.IsNaN(*input.Options.MinAIShare) {
		minimum = max(0, min(1, *input.Options.MinAIShare))
	}
	ix := indexSessions(input.Sessions)
	result := textprovenance.Attribution{Paragraphs: make([]textprovenance.Paragraph, 0, len(input.Paragraphs)), Prompts: []string{}}
	seen := make(map[string]bool)
	for position, paragraph := range input.Paragraphs {
		item := ix.paragraph(position, paragraph, input.Sessions, minimum)
		result.Paragraphs = append(result.Paragraphs, item)
		result.Words += item.Words
		if item.Origin == textprovenance.AI {
			result.AIWords += item.Words
		}
		if item.Prompt != "" && !seen[item.Prompt] {
			result.Prompts = append(result.Prompts, item.Prompt)
			seen[item.Prompt] = true
		}
	}
	if result.Words != 0 {
		result.AIShare = float64(result.AIWords) / float64(result.Words)
	}
	return result
}
