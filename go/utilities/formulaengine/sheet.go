package formulaengine

import (
	"cmp"
	"errors"
	"maps"
	"slices"
	"sync"
	"time"
)

const maxSheetEdges = 1000000

var ErrLimit = errors.New("formula engine: dependency budget exceeded")

type SheetConfig struct {
	NumCols int
	NumRows int
}

type cell struct {
	formula    string
	hasFormula bool
	ast        Node
	computed   Value
	precedents map[Coord]struct{}
}

// Sheet stores cell values, formulas and their reverse dependency graph.
type Sheet struct {
	mu         sync.RWMutex
	config     SheetConfig
	cells      map[Coord]cell
	dependents map[Coord]map[Coord]struct{}
	edges      int
}

func NewSheet(config SheetConfig) (*Sheet, error) {
	if config.NumCols == 0 {
		config.NumCols = 16384
	}
	if config.NumRows == 0 {
		config.NumRows = 1048576
	}
	if config.NumCols < 0 || config.NumRows < 0 {
		return nil, ErrReference
	}
	return &Sheet{config: config, cells: make(map[Coord]cell), dependents: make(map[Coord]map[Coord]struct{})}, nil
}

func (s *Sheet) inBounds(coord Coord) bool {
	return coord.Col >= 0 && coord.Row >= 0 && coord.Col < s.config.NumCols && coord.Row < s.config.NumRows
}

func (s *Sheet) coordinate(ref string) (Coord, error) {
	coord, err := ParseReference(ref)
	if err != nil || !s.inBounds(coord) {
		return Coord{}, ErrReference
	}
	return coord, nil
}

func (s *Sheet) SetValue(ref string, value Value, options EvaluateOptions) error {
	coord, err := s.coordinate(ref)
	if err != nil {
		return err
	}
	return s.assign(coord, cell{computed: value}, options)
}

func (s *Sheet) SetFormula(ref, formula string, options EvaluateOptions) error {
	if len(formula) > maxFormulaBytes {
		return ErrLimit
	}
	coord, err := s.coordinate(ref)
	if err != nil {
		return err
	}
	record := cell{formula: formula, hasFormula: true}
	record.ast, err = ParseFormula(formula)
	if err != nil {
		record.ast = nil
		record.computed = Error(Invalid, err.Error())
		return s.assign(coord, record, options)
	}
	references, err := CollectReferences(record.ast)
	if err != nil {
		record.ast = nil
		record.computed = Error(BadNum, err.Error())
		return s.assign(coord, record, options)
	}
	record.precedents = make(map[Coord]struct{})
	for _, link := range references {
		if s.inBounds(link) {
			record.precedents[link] = struct{}{}
		}
	}
	return s.assign(coord, record, options)
}

func (s *Sheet) assign(coord Coord, record cell, options EvaluateOptions) error {
	options = snapshotClock(options)
	s.mu.Lock()
	defer s.mu.Unlock()
	previous := s.cells[coord]
	if s.edges-len(previous.precedents)+len(record.precedents) > maxSheetEdges {
		return ErrLimit
	}
	s.removeEdges(coord, previous)
	for link := range record.precedents {
		if s.dependents[link] == nil {
			s.dependents[link] = make(map[Coord]struct{})
		}
		s.dependents[link][coord] = struct{}{}
		s.edges++
	}
	s.cells[coord] = record
	s.recompute(s.affectedBy(coord), options)
	return nil
}

func (s *Sheet) removeEdges(coord Coord, before cell) {
	for link := range before.precedents {
		delete(s.dependents[link], coord)
		if len(s.dependents[link]) == 0 {
			delete(s.dependents, link)
		}
		s.edges--
	}
}

func (s *Sheet) Clear(ref string, options EvaluateOptions) error {
	coord, err := s.coordinate(ref)
	if err != nil {
		return err
	}
	options = snapshotClock(options)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.removeEdges(coord, s.cells[coord])
	delete(s.cells, coord)
	s.recompute(s.affectedBy(coord), options)
	return nil
}

func (s *Sheet) GetValue(ref string) (Value, error) {
	coord, err := s.coordinate(ref)
	if err != nil {
		return Value{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cells[coord].computed, nil
}

func (s *Sheet) GetFormula(ref string) (string, bool, error) {
	coord, err := s.coordinate(ref)
	if err != nil {
		return "", false, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	record := s.cells[coord]
	return record.formula, record.hasFormula, nil
}

func (s *Sheet) EvaluateFormula(formula string, options EvaluateOptions) Value {
	node, err := ParseFormula(formula)
	if err != nil {
		return Error(Invalid, err.Error())
	}
	options = snapshotClock(options)
	s.mu.RLock()
	defer s.mu.RUnlock()
	return Evaluate(node, s.valueAt, options)
}

func (s *Sheet) RecomputeAll(options EvaluateOptions) {
	options = snapshotClock(options)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recompute(slices.Collect(maps.Keys(s.cells)), options)
}

func snapshotClock(options EvaluateOptions) EvaluateOptions {
	now := time.Now
	if options.Now != nil {
		now = options.Now
	}
	timestamp := now()
	return EvaluateOptions{Now: func() time.Time { return timestamp }}
}

func (s *Sheet) valueAt(coord Coord) Value {
	if !s.inBounds(coord) {
		return Error(BadRef, "")
	}
	return s.cells[coord].computed
}

func (s *Sheet) affectedBy(root Coord) []Coord {
	affected := map[Coord]struct{}{root: {}}
	queue := []Coord{root}
	for i := 0; i < len(queue); i++ {
		for target := range s.dependents[queue[i]] {
			if _, seen := affected[target]; !seen {
				affected[target] = struct{}{}
				queue = append(queue, target)
			}
		}
	}
	return queue
}

func (s *Sheet) recompute(keys []Coord, options EvaluateOptions) {
	order, cyclic := TopologicalSort(s.dependents, keys)
	for _, key := range order {
		if record := s.cells[key]; record.ast != nil {
			record.computed = Evaluate(record.ast, s.valueAt, options)
			s.cells[key] = record
		}
	}
	for _, key := range cyclic {
		if record, exists := s.cells[key]; exists {
			record.computed = Error(Cycle, "")
			s.cells[key] = record
		}
	}
}

func CollectReferences(node Node) ([]Coord, error) {
	todo := []Node{node}
	var coordinates []Coord
	for visited := 0; len(todo) != 0; visited++ {
		if visited >= maxFormulaTokens {
			return nil, ErrLimit
		}
		current := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		switch n := current.(type) {
		case Reference:
			coordinates = append(coordinates, n.Coord)
		case RangeReference:
			for c := range n.Range.Coordinates() {
				if len(coordinates) >= maxCellReads {
					return nil, ErrLimit
				}
				coordinates = append(coordinates, c)
			}
		case Unary:
			todo = append(todo, n.Operand)
		case Binary:
			todo = append(todo, n.Right, n.Left)
		case Call:
			for i := len(n.Arguments) - 1; i >= 0; i-- {
				todo = append(todo, n.Arguments[i])
			}
		}
		if len(coordinates) > maxCellReads {
			return nil, ErrLimit
		}
	}
	return coordinates, nil
}

func coordOrder(left, right Coord) int {
	if left.Row == right.Row {
		return cmp.Compare(left.Col, right.Col)
	}
	return cmp.Compare(left.Row, right.Row)
}

// TopologicalSort orders keys by their dependency edges and returns any blocked by a cycle.
func TopologicalSort(dependents map[Coord]map[Coord]struct{}, keys []Coord) (order, cyclic []Coord) {
	degree := make(map[Coord]int, len(keys))
	for _, key := range keys {
		degree[key] = 0
	}
	for key := range degree {
		for target := range dependents[key] {
			if _, included := degree[target]; included {
				degree[target]++
			}
		}
	}
	for key, count := range degree {
		if count == 0 {
			order = append(order, key)
		}
	}
	slices.SortFunc(order, coordOrder)
	for i := 0; i < len(order); i++ {
		var ready []Coord
		for target := range dependents[order[i]] {
			if current, included := degree[target]; included {
				degree[target] = current - 1
				if current == 1 {
					ready = append(ready, target)
				}
			}
		}
		slices.SortFunc(ready, coordOrder)
		order = append(order, ready...)
	}
	for key, count := range degree {
		if count > 0 {
			cyclic = append(cyclic, key)
		}
	}
	slices.SortFunc(cyclic, coordOrder)
	return order, cyclic
}
