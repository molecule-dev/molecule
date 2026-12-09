use std::collections::{BTreeMap, BTreeSet, VecDeque};

use chrono::Utc;

use crate::{Ast, Cell, Error, EvaluateOptions, Value, evaluate, parse_formula};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Config {
    pub columns: u32,
    pub rows: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            columns: 16_384,
            rows: 1_048_576,
        }
    }
}

#[derive(Default)]
pub struct Sheet {
    config: Config,
    cells: BTreeMap<Cell, Record>,
    dependents: BTreeMap<Cell, BTreeSet<Cell>>,
}

struct Record {
    formula: Option<String>,
    ast: Option<Ast>,
    value: Value,
    precedents: BTreeSet<Cell>,
}

impl Sheet {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            ..Self::default()
        }
    }

    pub fn set_value(
        &mut self,
        reference: &str,
        value: Value,
        options: EvaluateOptions,
    ) -> Result<(), Error> {
        let coordinate = self.coordinate(reference)?;
        self.assign(
            coordinate,
            Record {
                formula: None,
                ast: None,
                value,
                precedents: BTreeSet::new(),
            },
            options,
        );
        Ok(())
    }

    pub fn set_formula(
        &mut self,
        reference: &str,
        formula: &str,
        options: EvaluateOptions,
    ) -> Result<(), Error> {
        let coordinate = self.coordinate(reference)?;
        let prepared = parse_formula(formula)
            .map_err(|_| Error::Value)
            .and_then(|ast| precedents(&ast).map(|references| (ast, references)));
        let formula = formula.to_owned();
        let record = match prepared {
            Ok((ast, precedents)) => Record {
                formula: Some(formula),
                ast: Some(ast),
                value: Value::Empty,
                precedents,
            },
            Err(error) => Record {
                formula: Some(formula),
                ast: None,
                value: Value::Error(error),
                precedents: BTreeSet::new(),
            },
        };
        self.assign(coordinate, record, options);
        Ok(())
    }

    pub fn clear(&mut self, reference: &str, options: EvaluateOptions) -> Result<(), Error> {
        let coordinate = self.coordinate(reference)?;
        self.detach(coordinate);
        let affected = self.affected(coordinate);
        self.recompute(&affected, options);
        Ok(())
    }

    pub fn get_value(&self, reference: &str) -> Result<Value, Error> {
        Ok(self.resolve(self.coordinate(reference)?))
    }

    pub fn get_formula(&self, reference: &str) -> Result<Option<&str>, Error> {
        Ok(self
            .cells
            .get(&self.coordinate(reference)?)
            .and_then(|record| record.formula.as_deref()))
    }

    pub fn evaluate_formula(&self, formula: &str, options: EvaluateOptions) -> Value {
        let Ok(ast) = parse_formula(formula) else {
            return Value::Error(Error::Value);
        };
        evaluate(&ast, |coordinate| self.resolve(coordinate), options)
    }

    pub fn recompute_all(&mut self, options: EvaluateOptions) {
        let affected = self.cells.keys().copied().collect();
        self.recompute(&affected, options);
    }

    fn assign(&mut self, coordinate: Cell, record: Record, options: EvaluateOptions) {
        self.detach(coordinate);
        for antecedent in &record.precedents {
            self.dependents
                .entry(*antecedent)
                .or_default()
                .insert(coordinate);
        }
        self.cells.insert(coordinate, record);
        let affected = self.affected(coordinate);
        self.recompute(&affected, options);
    }

    fn detach(&mut self, coordinate: Cell) {
        if let Some(record) = self.cells.remove(&coordinate) {
            for antecedent in record.precedents {
                if let Some(dependents) = self.dependents.get_mut(&antecedent) {
                    dependents.remove(&coordinate);
                    if dependents.is_empty() {
                        self.dependents.remove(&antecedent);
                    }
                }
            }
        }
    }

    fn affected(&self, coordinate: Cell) -> BTreeSet<Cell> {
        let mut affected = BTreeSet::new();
        let mut pending = VecDeque::from([coordinate]);
        while let Some(cell) = pending.pop_front() {
            if affected.insert(cell) {
                if let Some(dependents) = self.dependents.get(&cell) {
                    pending.extend(dependents);
                }
            }
        }
        affected
    }

    fn recompute(&mut self, affected: &BTreeSet<Cell>, mut options: EvaluateOptions) {
        options.now.get_or_insert_with(Utc::now);
        let graph = topological_sort(&self.dependents, affected.iter().copied());
        for cell in graph.order {
            let evaluated = self
                .cells
                .get(&cell)
                .and_then(|record| record.ast.as_ref())
                .map(|ast| evaluate(ast, |ref_cell| self.resolve(ref_cell), options));
            if let (Some(value), Some(record)) = (evaluated, self.cells.get_mut(&cell)) {
                record.value = value;
            }
        }
        for cell in graph.cycle {
            if let Some(record) = self.cells.get_mut(&cell) {
                record.value = Value::Error(Error::Circular);
            }
        }
    }

    fn coordinate(&self, reference: &str) -> Result<Cell, Error> {
        Cell::parse(reference)
            .filter(|cell| self.within(*cell))
            .ok_or(Error::Reference)
    }

    fn resolve(&self, coordinate: Cell) -> Value {
        self.cells
            .get(&coordinate)
            .map_or(Value::Empty, |record| record.value.clone())
    }

    fn within(&self, coordinate: Cell) -> bool {
        coordinate.col < self.config.columns && coordinate.row < self.config.rows
    }
}

pub fn precedents(ast: &Ast) -> Result<BTreeSet<Cell>, Error> {
    let mut references = BTreeSet::new();
    walk_references(ast, |cell| {
        references.insert(cell);
        (references.len() <= 65_536)
            .then_some(())
            .ok_or(Error::Reference)
    })?;
    Ok(references)
}

/// List referenced cells in expression order, including duplicates.
pub fn collect_references(ast: &Ast) -> Result<Vec<Cell>, Error> {
    let mut references = Vec::new();
    walk_references(ast, |cell| {
        if references.len() == 131_072 {
            return Err(Error::Reference);
        }
        references.push(cell);
        Ok(())
    })?;
    Ok(references)
}

fn walk_references(
    ast: &Ast,
    mut visit: impl FnMut(Cell) -> Result<(), Error>,
) -> Result<(), Error> {
    let mut pending = vec![ast];
    while let Some(node) = pending.pop() {
        match node {
            Ast::Literal(_) => {}
            Ast::Reference(cell) => visit(*cell)?,
            Ast::Range(range) => range.cells()?.try_for_each(&mut visit)?,
            Ast::Unary(_, value) => pending.push(value),
            Ast::Binary(_, left, right) => pending.extend([right.as_ref(), left.as_ref()]),
            Ast::Call(_, arguments) => pending.extend(arguments.iter().rev()),
        }
    }
    Ok(())
}

/// A dependency order and the cells participating in or downstream of cycles.
#[derive(Debug, Eq, PartialEq)]
pub struct GraphOrder {
    pub order: Vec<Cell>,
    pub cycle: BTreeSet<Cell>,
}

/// Topologically sort the selected cells by forward edges to dependents.
pub fn topological_sort(
    dependents: &BTreeMap<Cell, BTreeSet<Cell>>,
    keys: impl IntoIterator<Item = Cell>,
) -> GraphOrder {
    let mut indegree = BTreeMap::new();
    let mut selected = Vec::new();
    for cell in keys {
        if indegree.insert(cell, 0usize).is_none() {
            selected.push(cell);
        }
    }
    for cell in &selected {
        for dependent in dependents.get(cell).into_iter().flatten() {
            if let Some(count) = indegree.get_mut(dependent) {
                *count += 1;
            }
        }
    }
    let mut ready = selected
        .into_iter()
        .filter(|cell| indegree[cell] == 0)
        .collect::<VecDeque<_>>();
    let mut order = Vec::with_capacity(indegree.len());
    while let Some(cell) = ready.pop_front() {
        indegree.remove(&cell);
        order.push(cell);
        for dependent in dependents.get(&cell).into_iter().flatten() {
            if let Some(count) = indegree.get_mut(dependent) {
                *count -= 1;
                if *count == 0 {
                    ready.push_back(*dependent);
                }
            }
        }
    }
    GraphOrder {
        order,
        cycle: indegree.into_keys().collect(),
    }
}
