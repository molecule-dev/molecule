use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grade {
    pub id: Uuid,
    pub enrollment_id: Uuid,
    pub assignment_id: Uuid,
    pub user_id: Uuid,
    pub course_id: Uuid,
    pub score_points: f64,
    pub max_points: f64,
    pub letter: Option<String>,
    pub comment: Option<String>,
    pub posted_at: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradeScaleRung {
    pub letter: String,
    pub min_percent: f64,
    pub gpa_points: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct GradeScale {
    pub name: String,
    pub rungs: Vec<GradeScaleRung>,
}

impl Default for GradeScale {
    fn default() -> Self {
        Self {
            name: "US 4.0 plus/minus".into(),
            rungs: [
                ("A", 93.0, 4.0),
                ("A-", 90.0, 3.7),
                ("B+", 87.0, 3.3),
                ("B", 83.0, 3.0),
                ("B-", 80.0, 2.7),
                ("C+", 77.0, 2.3),
                ("C", 73.0, 2.0),
                ("C-", 70.0, 1.7),
                ("D+", 67.0, 1.3),
                ("D", 60.0, 1.0),
                ("F", 0.0, 0.0),
            ]
            .into_iter()
            .map(|(letter, min_percent, gpa_points)| GradeScaleRung {
                letter: letter.into(),
                min_percent,
                gpa_points,
            })
            .collect(),
        }
    }
}

pub fn resolve_rung(percent: f64, scale: &GradeScale) -> Option<&GradeScaleRung> {
    scale
        .rungs
        .iter()
        .filter(|rung| percent >= rung.min_percent)
        .fold(None, |best: Option<&GradeScaleRung>, current| match best {
            Some(best) if best.min_percent >= current.min_percent => Some(best),
            _ => Some(current),
        })
}

pub fn resolve_letter(percent: f64, scale: &GradeScale) -> Option<&str> {
    resolve_rung(percent, scale).map(|rung| rung.letter.as_str())
}

pub fn to_percent(score_points: f64, max_points: f64) -> Option<f64> {
    (score_points.is_finite() && max_points.is_finite() && max_points > 0.0)
        .then_some((score_points / max_points) * 100.0)
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostGrade {
    pub enrollment_id: Option<Uuid>,
    pub assignment_id: Option<Uuid>,
    pub user_id: Option<Uuid>,
    pub course_id: Option<Uuid>,
    pub score_points: Option<f64>,
    pub max_points: Option<f64>,
    pub comment: Option<String>,
    pub scale: Option<GradeScale>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateGrade {
    pub score_points: Option<f64>,
    pub max_points: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    pub comment: Option<Option<String>>,
    pub scale: Option<GradeScale>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseAverage {
    pub enrollment_id: Uuid,
    pub user_id: Uuid,
    pub course_id: Uuid,
    pub earned_points: f64,
    pub possible_points: f64,
    pub average_percent: Option<f64>,
    pub letter: Option<String>,
    pub grade_count: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpa {
    pub user_id: Uuid,
    pub gpa: f64,
    pub course_count: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptLine {
    pub course_id: Uuid,
    pub enrollment_id: Uuid,
    pub average_percent: Option<f64>,
    pub letter: Option<String>,
    pub grade_count: usize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub user_id: Uuid,
    pub lines: Vec<TranscriptLine>,
    pub gpa: Option<f64>,
}
