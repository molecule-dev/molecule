use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Serialize, Serializer};
use uuid::Uuid;

/// Server-owned transitions. Defaults to a 24-hour reset window and no freezes.
#[derive(Clone, Copy, Default)]
pub struct Overrides {
    pub reset_window: Option<Duration>,
    pub freezes_per_period: u32,
}

/// Activity kind and time limits for a trusted service caller.
#[derive(Clone)]
pub struct Config {
    pub activity_kind: String,
    pub overrides: Overrides,
}

impl Config {
    pub fn new(activity_kind: impl Into<String>) -> Self {
        Self {
            activity_kind: activity_kind.into(),
            overrides: Overrides::default(),
        }
    }

    fn window(&self) -> Duration {
        self.overrides
            .reset_window
            .unwrap_or(Duration::from_secs(86_400))
    }
}

/// Public state for an authenticated user's activity kind.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Streak {
    pub user_id: Uuid,
    pub activity_kind: String,
    pub current_streak: u32,
    pub longest_streak: u32,
    #[serde(serialize_with = "serialize_activity_date")]
    pub last_activity_date: Option<DateTime<Utc>>,
    pub freezes_used: u32,
}

impl Streak {
    pub fn empty(user_id: Uuid, activity_kind: &str) -> Self {
        Self {
            user_id,
            activity_kind: activity_kind.to_owned(),
            current_streak: 0,
            longest_streak: 0,
            last_activity_date: None,
            freezes_used: 0,
        }
    }

    pub fn initial(user_id: Uuid, activity_kind: &str, when: DateTime<Utc>) -> Self {
        Self {
            current_streak: 1,
            longest_streak: 1,
            last_activity_date: Some(when),
            ..Self::empty(user_id, activity_kind)
        }
    }
}

fn serialize_activity_date<S: Serializer>(
    value: &Option<DateTime<Utc>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    value
        .map(|when| when.to_rfc3339_opts(SecondsFormat::Millis, true))
        .serialize(serializer)
}

/// Next state and the flags returned by the public routes.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub state: Streak,
    pub freeze_consumed: bool,
    pub reset: bool,
}

impl Update {
    pub(crate) fn unchanged(state: Streak) -> Self {
        Self {
            state,
            freeze_consumed: false,
            reset: false,
        }
    }
}

/// Compute the next record without performing I/O.
pub fn compute_update(
    previous: Option<Streak>,
    user_id: Uuid,
    config: &Config,
    when: DateTime<Utc>,
) -> Update {
    let Some((mut previous, last)) =
        previous.and_then(|state| state.last_activity_date.map(|last| (state, last)))
    else {
        return Update::unchanged(Streak::initial(user_id, &config.activity_kind, when));
    };
    let Ok(elapsed) = (when - last).to_std() else {
        return Update::unchanged(previous);
    };
    previous.last_activity_date = Some(when);
    let window = config.window();
    if elapsed < window {
        return Update::unchanged(previous);
    }
    if elapsed < window.saturating_mul(2) {
        increment(&mut previous);
        return Update::unchanged(previous);
    }
    let mut result = consume_freeze(previous, config);
    if result.freeze_consumed {
        increment(&mut result.state);
    } else {
        result.state.current_streak = 1;
        result.state.freezes_used = 0;
        result.reset = true;
    }
    result
}

fn increment(state: &mut Streak) {
    state.current_streak = state.current_streak.saturating_add(1);
    state.longest_streak = state.longest_streak.max(state.current_streak);
}

/// Apply an explicit freeze if the server configured a remaining allowance.
pub fn consume_freeze(mut state: Streak, config: &Config) -> Update {
    let freeze_consumed = state.freezes_used < config.overrides.freezes_per_period;
    state.freezes_used += u32::from(freeze_consumed);
    Update {
        state,
        freeze_consumed,
        reset: false,
    }
}

/// A streak expires after two full windows without activity.
pub fn is_stale(state: &Streak, config: &Config, now: DateTime<Utc>) -> bool {
    state
        .last_activity_date
        .and_then(|last| (now - last).to_std().ok())
        .is_some_and(|elapsed| elapsed >= config.window().saturating_mul(2))
}
