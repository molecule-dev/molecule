//! Owner-scoped resource templates with bounded JSON instantiation.

mod model;
mod routes;
mod store;

pub use model::{
    Create, ExpansionLimit, InstantiateResult, Scalar, Template, TemplateVariable, Update,
    VariableValues, instantiate_template, merge_variable_values, substitute, substitute_string,
};
pub use routes::TemplateRoutes;
pub use store::{Dialect, Paginated, TemplateQuery, TemplateStore};
