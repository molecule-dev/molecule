//! Private grade records, grading scales, and academic aggregates.

mod aggregate;
mod model;
mod routes;
mod store;

pub use model::{
    CourseAverage, Gpa, Grade, GradeScale, GradeScaleRung, PostGrade, Transcript, TranscriptLine,
    UpdateGrade, resolve_letter, resolve_rung, to_percent,
};
pub use routes::{GradeRoutes, TrustedGradeClaims};
pub use store::{GradeError, GradeFilter, Grades};
