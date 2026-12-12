//! Storage and access checks for courses, modules, and enrollments.

mod model;
mod store;

pub use model::{
    Course, CourseError, CoursePage, CourseStatus, CreateCourse, CreateEnrollment, CreateModule,
    CreateModuleItem, Enrollment, EnrollmentRole, EnrollmentStatus, ListCourses, ListEnrollments,
    Module, ModuleItem, ModuleItemKind, UpdateCourse, UpdateEnrollment, UpdateModule,
    UpdateModuleItem,
};
pub use store::{
    COURSE_ENROLLMENTS_TABLE, COURSE_MODULE_ITEMS_TABLE, COURSE_MODULES_TABLE, COURSES_TABLE,
    Courses,
};
