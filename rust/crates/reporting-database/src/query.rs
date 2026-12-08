use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
    num::NonZeroU32,
};

use molecule_api::{
    database::Parameter,
    reporting::{
        AggregateFunction, AggregateQuery, Condition, Filter, Measure, ReportError, Scalar,
        SortDirection, TimeInterval, TimeSeriesQuery,
    },
};

use crate::Dialect;

pub struct Query<'a> {
    pub sql: String,
    pub parameters: Vec<Parameter<'a>>,
    pub(crate) columns: Vec<String>,
}

impl<'a> Query<'a> {
    fn new(sql: String, columns: Vec<String>) -> Self {
        Self {
            sql,
            parameters: Vec::new(),
            columns,
        }
    }

    fn slot(&mut self, value: Parameter<'a>) -> String {
        self.parameters.push(value);
        format!("${}", self.parameters.len())
    }

    fn filters(
        &mut self,
        filters: &'a [Filter],
        keyword: &str,
        aliases: &BTreeMap<String, String>,
    ) -> Result<(), ReportError> {
        for (index, filter) in filters.iter().enumerate() {
            self.sql
                .push_str(if index == 0 { keyword } else { " AND " });
            let column = match aliases.get(filter.field.as_str()) {
                Some(expression) => expression.clone(),
                None => quote(&filter.field)?,
            };
            let condition = self.condition(&column, &filter.condition)?;
            self.sql.push_str(&condition);
        }
        Ok(())
    }

    fn condition(&mut self, column: &str, condition: &'a Condition) -> Result<String, ReportError> {
        let operator = match condition {
            Condition::Eq(Scalar::Null) => return Ok(format!("{column} IS NULL")),
            Condition::Neq(Scalar::Null) => return Ok(format!("{column} IS NOT NULL")),
            Condition::Eq(value) => ("=", value),
            Condition::Neq(value) => ("!=", value),
            Condition::Gt(value) => (">", value),
            Condition::Gte(value) => (">=", value),
            Condition::Lt(value) => ("<", value),
            Condition::Lte(value) => ("<=", value),
            Condition::Like(pattern) => {
                let parameter = self.slot(Parameter::Text(pattern));
                return Ok(format!("{column} LIKE {parameter} ESCAPE '\\'"));
            }
            Condition::Between([low, high]) => {
                let low = self.slot(scalar(low)?);
                let high = self.slot(scalar(high)?);
                return Ok(format!("{column} BETWEEN {low} AND {high}"));
            }
            Condition::In(values) | Condition::NotIn(values) => {
                let exclude = matches!(condition, Condition::NotIn(_));
                if values.is_empty() {
                    return Ok(if exclude { "1 = 1" } else { "1 = 0" }.to_owned());
                }
                let parameters = values
                    .iter()
                    .map(|value| scalar(value).map(|value| self.slot(value)))
                    .collect::<Result<Vec<_>, _>>()?;
                return Ok(format!(
                    "{column} {}IN ({})",
                    if exclude { "NOT " } else { "" },
                    parameters.join(", ")
                ));
            }
        };
        let slot = self.slot(scalar(operator.1)?);
        Ok(format!("{column} {} {slot}", operator.0))
    }
}

pub fn sanitize_identifier(name: &str) -> String {
    name.chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' {
                character
            } else {
                '_'
            }
        })
        .collect()
}

pub fn aggregate(query: &AggregateQuery, maximum: NonZeroU32) -> Result<Query<'_>, ReportError> {
    let mut built = aggregate_inner(query)?;
    if !query.order_by.is_empty() {
        let clauses = query
            .order_by
            .iter()
            .map(|order| {
                let direction = match order.direction {
                    SortDirection::Asc => "ASC",
                    SortDirection::Desc => "DESC",
                };
                Ok(format!("{} {direction}", quote(&order.field)?))
            })
            .collect::<Result<Vec<_>, ReportError>>()?;
        write!(built.sql, " ORDER BY {}", clauses.join(", ")).expect("infallible string write");
    }
    let limit = query.limit.unwrap_or(maximum).min(maximum);
    let slot = built.slot(Parameter::Integer(i64::from(limit.get())));
    write!(built.sql, " LIMIT {slot}").expect("infallible string write");
    Ok(built)
}

pub fn aggregate_count(query: &AggregateQuery) -> Result<Query<'_>, ReportError> {
    if query.dimensions.is_empty() && query.having.is_empty() {
        let mut built = Query::new(
            format!("SELECT COUNT(*) AS total FROM {}", quote(&query.table)?),
            vec!["total".into()],
        );
        built.filters(&query.filters, " WHERE ", &BTreeMap::new())?;
        return Ok(built);
    }
    let inner = aggregate_inner(query)?;
    Ok(Query {
        sql: format!("SELECT COUNT(*) AS total FROM ({}) AS counted", inner.sql),
        parameters: inner.parameters,
        columns: vec!["total".into()],
    })
}

fn aggregate_inner(query: &AggregateQuery) -> Result<Query<'_>, ReportError> {
    if query.measures.is_empty() {
        return Err(ReportError::InvalidQuery);
    }
    let mut columns = query
        .dimensions
        .iter()
        .map(|name| sanitize_identifier(name))
        .collect::<Vec<_>>();
    let mut selections = query
        .dimensions
        .iter()
        .map(|name| quote(name))
        .collect::<Result<Vec<_>, _>>()?;
    let mut aliases = BTreeMap::new();
    for measure in &query.measures {
        let constructed = default_alias(measure);
        let alias = measure.alias.as_deref().unwrap_or(&constructed);
        let expression = measure_expression(measure)?;
        selections.push(format!("{expression} AS {}", quote(alias)?));
        columns.push(sanitize_identifier(alias));
        if let Some(alias) = &measure.alias {
            aliases.insert(alias.clone(), expression.clone());
        }
        aliases
            .entry(sanitize_identifier(alias))
            .or_insert(expression);
    }
    ensure_distinct(&columns)?;
    let mut built = Query::new(
        format!(
            "SELECT {} FROM {}",
            selections.join(", "),
            quote(&query.table)?
        ),
        columns,
    );
    built.filters(&query.filters, " WHERE ", &BTreeMap::new())?;
    if !query.dimensions.is_empty() {
        write!(
            built.sql,
            " GROUP BY {}",
            selections[..query.dimensions.len()].join(", ")
        )
        .expect("infallible string write");
    }
    built.filters(&query.having, " HAVING ", &aliases)?;
    Ok(built)
}

pub fn time_series(
    query: &TimeSeriesQuery,
    dialect: Dialect,
    maximum: NonZeroU32,
) -> Result<Query<'_>, ReportError> {
    if query.measures.is_empty()
        || query
            .start_date
            .zip(query.end_date)
            .is_some_and(|(from, to)| from > to)
    {
        return Err(ReportError::InvalidQuery);
    }
    let date = quote(&query.date_field)?;
    let bucket = date_bucket(&date, query.interval, dialect);
    let mut selected = vec![format!(r#"{bucket} AS "date""#)];
    let mut columns = vec!["date".to_owned()];
    for measure in &query.measures {
        let default = default_alias(measure);
        let alias = measure.alias.as_deref().unwrap_or(&default);
        selected.push(format!(
            "{} AS {}",
            measure_expression(measure)?,
            quote(alias)?
        ));
        columns.push(sanitize_identifier(alias));
    }
    ensure_distinct(&columns)?;
    let mut built = Query::new(
        format!(
            "SELECT {} FROM {} WHERE {date} IS NOT NULL",
            selected.join(", "),
            quote(&query.table)?
        ),
        columns,
    );
    built.filters(&query.filters, " AND ", &BTreeMap::new())?;
    for (operator, value) in [(">=", query.start_date), ("<=", query.end_date)] {
        if let Some(timestamp) = value {
            let parameter = built.slot(Parameter::Timestamp(timestamp));
            write!(built.sql, " AND {date} {operator} {parameter}")
                .expect("infallible string write");
        }
    }
    let limit = built.slot(Parameter::Integer(i64::from(maximum.get())));
    write!(
        built.sql,
        " GROUP BY {bucket} ORDER BY {bucket} ASC LIMIT {limit}"
    )
    .expect("infallible string write");
    Ok(built)
}

fn date_bucket(date: &str, interval: TimeInterval, dialect: Dialect) -> String {
    if dialect == Dialect::Postgres {
        return format!(
            "date_trunc('{}', {date}::timestamptz, 'UTC')",
            interval.as_str()
        );
    }
    match interval {
        TimeInterval::Hour => format!("strftime('%Y-%m-%dT%H:00:00.000Z', {date})"),
        TimeInterval::Day => format!("strftime('%Y-%m-%dT00:00:00.000Z', {date})"),
        TimeInterval::Week => {
            format!("strftime('%Y-%m-%dT00:00:00.000Z', {date}, '-6 days', 'weekday 1')")
        }
        TimeInterval::Month => format!("strftime('%Y-%m-01T00:00:00.000Z', {date})"),
        TimeInterval::Year => format!("strftime('%Y-01-01T00:00:00.000Z', {date})"),
    }
}

fn measure_expression(measure: &Measure) -> Result<String, ReportError> {
    if measure.field == "*" {
        return Ok("COUNT(*)".into());
    }
    let field = quote(&measure.field)?;
    Ok(match measure.function {
        AggregateFunction::Count => format!("COUNT({field})"),
        AggregateFunction::CountDistinct => format!("COUNT(DISTINCT {field})"),
        AggregateFunction::Sum => format!("SUM({field})"),
        AggregateFunction::Avg => format!("AVG({field})"),
        AggregateFunction::Min => format!("MIN({field})"),
        AggregateFunction::Max => format!("MAX({field})"),
    })
}

fn default_alias(measure: &Measure) -> String {
    format!("{}_{}", measure.field, measure.function.as_str())
}

fn quote(value: &str) -> Result<String, ReportError> {
    let name = sanitize_identifier(value);
    if name.is_empty() || name.len() > 63 {
        return Err(ReportError::InvalidQuery);
    }
    Ok(format!("\"{name}\""))
}

fn ensure_distinct(columns: &[String]) -> Result<(), ReportError> {
    let mut seen = BTreeSet::new();
    if columns.iter().any(|column| !seen.insert(column)) {
        return Err(ReportError::InvalidQuery);
    }
    Ok(())
}

fn scalar(value: &Scalar) -> Result<Parameter<'_>, ReportError> {
    match value {
        Scalar::Boolean(value) => Ok(Parameter::Boolean(*value)),
        Scalar::Integer(value) => Ok(Parameter::Integer(*value)),
        Scalar::Float(value) if value.is_finite() => Ok(Parameter::Float(*value)),
        Scalar::Text(value) => Ok(Parameter::Text(value)),
        Scalar::Timestamp { timestamp } => Ok(Parameter::Timestamp(*timestamp)),
        Scalar::Uuid { uuid } => Ok(Parameter::Uuid(*uuid)),
        Scalar::Null | Scalar::Float(_) => Err(ReportError::InvalidQuery),
    }
}
