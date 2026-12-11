//! Private grade records, grading scales, and academic aggregates.

mod aggregate;
mod model;
mod routes;
mod store;

pub use aggregate::{
    average as compute_course_average, grade_point_average as compute_gpa,
    transcript as compute_transcript,
};
pub use model::{
    CourseAverage, Gpa, Grade, GradeScale, GradeScaleRung, PostGrade, Transcript, TranscriptLine,
    UpdateGrade, resolve_letter, resolve_rung, to_percent,
};
pub use routes::{
    GRADE_ADMIN_PERMISSION, GRADE_PERMISSION_ACTION, GRADE_PERMISSION_RESOURCE, GradeRoutes,
    TrustedGradeClaims,
};
pub use store::{GradeError, GradeFilter, Grades};
