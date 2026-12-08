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
        let formula = if formula.trim_start().starts_with('=') {
            formula.to_owned()
        } else {
            format!("={formula}")
        };
        let prepared = parse_formula(&formula)
            .map_err(|_| Error::Value)
            .and_then(|ast| precedents(&ast).map(|references| (ast, references)));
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
        let mut indegree = BTreeMap::new();
        let mut pending = VecDeque::new();
        for cell in affected {
            let count = self
                .cells
                .get(cell)
                .map_or(0, |record| record.precedents.intersection(affected).count());
            if count == 0 {
                pending.push_back(*cell);
            }
            indegree.insert(*cell, count);
        }
        while let Some(cell) = pending.pop_front() {
            indegree.remove(&cell);
            let evaluated = self
                .cells
                .get(&cell)
                .and_then(|record| record.ast.as_ref())
                .map(|ast| evaluate(ast, |ref_cell| self.resolve(ref_cell), options));
            if let (Some(value), Some(record)) = (evaluated, self.cells.get_mut(&cell)) {
                record.value = value;
            }
            if let Some(dependents) = self.dependents.get(&cell) {
                for dependent in dependents {
                    if let Some(remaining) = indegree.get_mut(dependent) {
                        *remaining = remaining.saturating_sub(1);
                        if *remaining == 0 {
                            pending.push_back(*dependent);
                        }
                    }
                }
            }
        }
        for cell in indegree.into_keys() {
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
        if !self.within(coordinate) {
            return Value::Error(Error::Reference);
        }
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
    let mut pending = vec![ast];
    while let Some(node) = pending.pop() {
        match node {
            Ast::Literal(_) => {}
            Ast::Reference(cell) => {
                references.insert(*cell);
            }
            Ast::Range(range) => references.extend(range.cells()?),
            Ast::Unary(_, value) => pending.push(value),
            Ast::Binary(_, left, right) => pending.extend([left.as_ref(), right.as_ref()]),
            Ast::Call(_, arguments) => pending.extend(arguments),
        }
        if references.len() > 65_536 {
            return Err(Error::Reference);
        }
    }
    Ok(references)
}
