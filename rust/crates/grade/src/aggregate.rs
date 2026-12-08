use indexmap::IndexMap;
use uuid::Uuid;

use crate::{
    CourseAverage, Gpa, Grade, GradeScale, Transcript, TranscriptLine, resolve_rung, to_percent,
};

#[derive(Default)]
struct Points {
    earned: f64,
    possible: f64,
    count: usize,
}

impl Points {
    fn add(&mut self, grade: &Grade) {
        self.earned += grade.score_points;
        self.possible += grade.max_points;
        self.count += 1;
    }

    fn percent(&self) -> Option<f64> {
        to_percent(self.earned, self.possible)
    }
}

pub(crate) fn average(grades: &[Grade], scale: Option<&GradeScale>) -> Option<CourseAverage> {
    let first = grades.first()?;
    let mut points = Points::default();
    for grade in grades {
        points.add(grade);
    }
    let average_percent = points.percent();
    let letter = average_percent
        .and_then(|percent| resolve_rung(percent, scale?))
        .map(|rung| rung.letter.clone());
    Some(CourseAverage {
        enrollment_id: first.enrollment_id,
        user_id: first.user_id,
        course_id: first.course_id,
        earned_points: points.earned,
        possible_points: points.possible,
        average_percent,
        letter,
        grade_count: points.count,
    })
}

pub(crate) fn grade_point_average(grades: &[Grade], scale: &GradeScale) -> Option<Gpa> {
    let (transcript, course_count) = transcript(grades, Some(scale))?;
    Some(Gpa {
        user_id: transcript.user_id,
        gpa: transcript.gpa?,
        course_count,
    })
}

pub(crate) fn transcript(
    grades: &[Grade],
    scale: Option<&GradeScale>,
) -> Option<(Transcript, usize)> {
    let user_id = grades.first()?.user_id;
    let mut courses = IndexMap::<Uuid, (Uuid, Points)>::new();
    for grade in grades {
        courses
            .entry(grade.course_id)
            .or_insert_with(|| (grade.enrollment_id, Points::default()))
            .1
            .add(grade);
    }
    let mut total = 0.0;
    let mut course_count = 0;
    let lines = courses
        .into_iter()
        .map(|(course_id, (enrollment_id, points))| {
            let average_percent = points.percent();
            let rung = average_percent.and_then(|percent| resolve_rung(percent, scale?));
            if let Some(rung) = rung.filter(|rung| rung.gpa_points.is_finite()) {
                total += rung.gpa_points;
                course_count += 1;
            }
            TranscriptLine {
                course_id,
                enrollment_id,
                average_percent,
                letter: rung.map(|rung| rung.letter.clone()),
                grade_count: points.count,
            }
        })
        .collect();
    Some((
        Transcript {
            user_id,
            lines,
            gpa: (course_count > 0).then(|| total / course_count as f64),
        },
        course_count,
    ))
}
