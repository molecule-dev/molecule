use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::data_store::{Comparison, Filter, Identifier, Order, Page};
use molecule_api::database::{Cell, DatabaseError, ErrorKind, Parameter, ParameterType};
use molecule_api::import_export::{
    ExportQuery, FilterOperator, ImportExportError, ImportRow, SortDirection,
};
use serde_json::Value;

use crate::CsvProvider;

pub(crate) struct ExportPage {
    pub rows: Vec<ImportRow>,
    pub columns: Option<Vec<String>>,
}

impl CsvProvider {
    pub(crate) async fn load_page(
        &self,
        table: &str,
        query: &ExportQuery,
    ) -> Result<ExportPage, ImportExportError> {
        let table = identifier(table)?;
        let columns = query
            .columns
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(identifier)
            .collect::<Result<Vec<_>, _>>()?;
        let order = query
            .order_by
            .iter()
            .map(|by| {
                Ok(Order {
                    column: identifier(&by.field)?,
                    descending: by.direction == SortDirection::Desc,
                })
            })
            .collect::<Result<Vec<_>, ImportExportError>>()?;

        let lists = query
            .filters
            .iter()
            .map(|filter| match filter.operator {
                FilterOperator::In | FilterOperator::NotIn | FilterOperator::Between => filter
                    .value
                    .as_array()
                    .ok_or(ImportExportError::InvalidInput)
                    .map(|values| values.iter().map(parameter).collect()),
                _ => Ok(Vec::new()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        let filters = query
            .filters
            .iter()
            .zip(&lists)
            .map(|(filter, values)| {
                Ok(Filter {
                    column: identifier(&filter.field)?,
                    comparison: comparison(filter.operator, &filter.value, values)?,
                })
            })
            .collect::<Result<Vec<_>, ImportExportError>>()?;
        let limit = query
            .limit
            .unwrap_or(self.config.max_export_rows)
            .min(self.config.max_export_rows);
        let result = self
            .store
            .project_page_with_fields(
                &table,
                &columns,
                &filters,
                &order,
                Page { limit, offset: 0 },
            )
            .await
            .map_err(database_error)?;
        // The published PostgreSQL driver returns int8 as text to preserve its full width.
        let bigint_columns: HashSet<_> = result
            .fields
            .iter()
            .filter(|field| field.is_postgres_int8())
            .map(|field| field.name.as_str())
            .collect();
        let rows = result
            .rows
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|(key, value)| {
                        let rendered = json_cell(value, bigint_columns.contains(key.as_str()));
                        (key, rendered)
                    })
                    .collect()
            })
            .collect();
        let columns = query.columns.clone().or_else(|| {
            (!result.fields.is_empty())
                .then(|| result.fields.into_iter().map(|field| field.name).collect())
        });
        Ok(ExportPage { rows, columns })
    }
}

pub(crate) fn identifier(name: impl AsRef<str>) -> Result<Identifier, ImportExportError> {
    Identifier::new(name.as_ref()).map_err(database_error)
}

fn database_error(error: DatabaseError) -> ImportExportError {
    if error.kind() == ErrorKind::InvalidParameters {
        ImportExportError::InvalidInput
    } else {
        ImportExportError::Unavailable
    }
}

fn comparison<'a>(
    operator: FilterOperator,
    value: &'a Value,
    members: &'a [Parameter<'a>],
) -> Result<Comparison<'a>, ImportExportError> {
    let relation = match operator {
        FilterOperator::Eq => Comparison::Equal(parameter(value)),
        FilterOperator::Neq => Comparison::NotEqual(parameter(value)),
        FilterOperator::Gt => Comparison::GreaterThan(parameter(value)),
        FilterOperator::Gte => Comparison::AtLeast(parameter(value)),
        FilterOperator::Lt => Comparison::LessThan(parameter(value)),
        FilterOperator::Lte => Comparison::AtMost(parameter(value)),
        FilterOperator::In => Comparison::In(members),
        FilterOperator::NotIn => Comparison::NotIn(members),
        FilterOperator::Between => match members {
            [start, end] => Comparison::Between(*start, *end),
            _ => return Err(ImportExportError::InvalidInput),
        },
        FilterOperator::Like => {
            Comparison::Like(value.as_str().ok_or(ImportExportError::InvalidInput)?)
        }
    };
    Ok(relation)
}

pub(crate) fn parameter(value: &Value) -> Parameter<'_> {
    match value {
        Value::Null => Parameter::Null(ParameterType::Text),
        Value::Bool(value) => Parameter::Boolean(*value),
        Value::String(value) => Parameter::Text(value),
        Value::Number(number) => number
            .as_i64()
            .map(Parameter::Integer)
            .or_else(|| number.as_f64().map(Parameter::Float))
            .unwrap_or(Parameter::Json(value)),
        _ => Parameter::Json(value),
    }
}

fn json_cell(cell: Cell, int8_as_text: bool) -> Value {
    match cell {
        Cell::Null => Value::Null,
        Cell::Boolean(value) => Value::from(value),
        Cell::Integer(value) if int8_as_text => Value::from(value.to_string()),
        Cell::Integer(value) => Value::from(value),
        Cell::Float(value) => Value::from(value),
        Cell::Text(value) => Value::from(value),
        Cell::Bytes(value) => Value::from(STANDARD.encode(value)),
        Cell::Json(value) => value,
    }
}
use std::collections::HashSet;
