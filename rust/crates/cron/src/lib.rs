//! In-process cron scheduling with IANA timezones and bounded execution counts.

use std::{
    borrow::Cow,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Datelike, FixedOffset, Local, TimeDelta, Utc};
use chrono_tz::{TZ_VARIANTS, Tz};
use croner::{
    Cron,
    parser::{CronParser, Seconds},
};
use futures_util::FutureExt;
use indexmap::IndexMap;
use molecule_api::{
    cron::{CronError, CronProvider, Handler, Job, Options, Status},
    logger::{Console, Entry, Level, Logger},
};
use serde_json::{Map, Value, json};
use tokio::{sync::Notify, task::JoinSet, time::sleep};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_CLOCK_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy)]
enum Zone {
    Host,
    Iana(Tz),
    Offset(FixedOffset),
}

pub struct TokioCron {
    jobs: Mutex<IndexMap<Uuid, Arc<ScheduledJob>>>,
    timezone: Zone,
    logger: Arc<dyn Logger>,
}

impl TokioCron {
    pub fn new(timezone: &str, logger: Arc<dyn Logger>) -> Result<Self, CronError> {
        Ok(Self {
            jobs: Mutex::default(),
            timezone: parse_timezone(timezone)?,
            logger,
        })
    }

    fn get(&self, id: Uuid) -> Result<Arc<ScheduledJob>, CronError> {
        self.jobs
            .lock()
            .expect("cron jobs")
            .get(&id)
            .cloned()
            .ok_or(CronError::JobNotFound(id))
    }

    fn cancel_all(&self) {
        for (_, job) in self.jobs.lock().expect("cron jobs").drain(..) {
            job.cancel.cancel();
        }
    }
}

impl Default for TokioCron {
    fn default() -> Self {
        Self {
            jobs: Mutex::default(),
            timezone: Zone::Host,
            logger: Arc::new(Console),
        }
    }
}

impl Drop for TokioCron {
    fn drop(&mut self) {
        self.cancel_all();
    }
}

struct ScheduledJob {
    id: Uuid,
    name: String,
    text: String,
    rules: Cron,
    timezone: Zone,
    options: Options,
    handler: Handler,
    state: Mutex<JobState>,
    changed: Notify,
    cancel: CancellationToken,
}

struct JobState {
    status: Status,
    last_run: Option<DateTime<Utc>>,
    run_count: u64,
    running: usize,
}

struct Running(Arc<ScheduledJob>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.state.lock().expect("cron job state").running -= 1;
    }
}

impl ScheduledJob {
    fn next_after(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let search_from = self
            .options
            .start_date
            .filter(|start| *start > now)
            .unwrap_or(now);
        let include_start = search_from > now && search_from.timestamp_subsec_nanos() == 0;
        let next = match self.timezone {
            Zone::Host => self
                .rules
                .find_next_occurrence(&search_from.with_timezone(&Local), include_start)
                .ok()?
                .with_timezone(&Utc),
            Zone::Iana(zone) => self
                .rules
                .find_next_occurrence(&search_from.with_timezone(&zone), include_start)
                .ok()?
                .with_timezone(&Utc),
            Zone::Offset(zone) => self
                .rules
                .find_next_occurrence(&search_from.with_timezone(&zone), include_start)
                .ok()?
                .with_timezone(&Utc),
        };
        self.options
            .end_date
            .is_none_or(|end| next <= end)
            .then_some(next)
    }

    fn describe(&self, now: DateTime<Utc>) -> Job {
        let state = self.state.lock().expect("cron job state");
        Job {
            id: self.id,
            name: self.name.clone(),
            cron: self.text.clone(),
            status: state.status,
            last_run: state.last_run,
            next_run: (state.status == Status::Active)
                .then(|| self.next_after(now))
                .flatten(),
            run_count: state.run_count,
        }
    }

    fn at_limit(&self, state: &JobState) -> bool {
        self.options
            .max_runs
            .is_some_and(|max| state.run_count >= max.get())
    }

    fn admit(
        self: &Arc<Self>,
        now: DateTime<Utc>,
        manual: bool,
    ) -> Result<Option<Running>, CronError> {
        let mut state = self.state.lock().expect("cron job state");
        if self.cancel.is_cancelled() {
            return Err(CronError::Cancelled);
        }
        if self.at_limit(&state) {
            return Err(CronError::ExecutionLimit);
        }
        if !manual
            && (state.status != Status::Active
                || self.options.start_date.is_some_and(|start| now < start)
                || self.options.end_date.is_some_and(|end| now > end)
                || (self.options.no_overlap && state.running > 0))
        {
            return Ok(None);
        }
        state.last_run = Some(now);
        state.run_count += 1;
        state.running += 1;
        if self.at_limit(&state) {
            state.status = Status::Completed;
            self.changed.notify_one();
        }
        Ok(Some(Running(self.clone())))
    }

    async fn execute(&self, _running: Running) -> Result<(), CronError> {
        tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(CronError::Cancelled),
            outcome = AssertUnwindSafe(async { (self.handler)().await }).catch_unwind() => {
                match outcome {
                    Ok(Ok(())) => Ok(()),
                    _ => Err(CronError::HandlerFailed),
                }
            }
        }
    }

    fn update_status(&self, status: Status) {
        let mut state = self.state.lock().expect("cron job state");
        state.status = if status == Status::Active && self.at_limit(&state) {
            Status::Completed
        } else {
            status
        };
        self.changed.notify_one();
    }

    fn next_wake(&self, now: DateTime<Utc>) -> Option<(DateTime<Utc>, bool)> {
        let mut state = self.state.lock().expect("cron job state");
        if state.status != Status::Active {
            return None;
        }
        if self.options.end_date.is_some_and(|end| now > end) {
            state.status = Status::Completed;
            return None;
        }
        self.next_after(now).map(|tick| (tick, true)).or_else(|| {
            self.options
                .end_date
                .and_then(|end| end.checked_add_signed(TimeDelta::nanoseconds(1)))
                .map(|end| (end, false))
        })
    }
}

#[async_trait]
impl CronProvider for TokioCron {
    async fn schedule(
        &self,
        name: &str,
        cron: &str,
        handler: Handler,
        options: Options,
    ) -> Result<Uuid, CronError> {
        if name.trim().is_empty() {
            return Err(CronError::InvalidName);
        }
        if cron.len() > 256 {
            return Err(CronError::InvalidExpression);
        }
        let expression = normalize_expression(cron)?;
        let rules = CronParser::builder()
            .seconds(Seconds::Optional)
            .dom_and_dow(true)
            .build()
            .parse(&expression)
            .map_err(|_| CronError::InvalidExpression)?;
        let timezone = options
            .timezone
            .as_deref()
            .map(parse_timezone)
            .transpose()?
            .unwrap_or(self.timezone);
        validate_window(&options)?;
        let run_on_init = options.run_on_init;
        let now = Utc::now();
        let status = if run_on_init && options.end_date.is_some_and(|end| now > end) {
            Status::Completed
        } else {
            Status::Active
        };
        let id = Uuid::new_v4();
        let job = Arc::new(ScheduledJob {
            id,
            name: name.to_owned(),
            text: cron.to_owned(),
            rules,
            timezone,
            options,
            handler,
            state: Mutex::new(JobState {
                status,
                last_run: None,
                run_count: 0,
                running: 0,
            }),
            changed: Notify::new(),
            cancel: CancellationToken::new(),
        });
        let initial = if run_on_init {
            job.admit(now, false)?
        } else {
            None
        };
        self.jobs.lock().expect("cron jobs").insert(id, job.clone());
        tokio::spawn(run_timer(job.clone(), self.logger.clone()));
        if let Some(running) = initial {
            run_scheduled(&job, running, &*self.logger).await;
        }
        Ok(id)
    }

    async fn cancel(&self, id: Uuid) -> Result<(), CronError> {
        let mut jobs = self.jobs.lock().expect("cron jobs");
        let job = jobs.shift_remove(&id).ok_or(CronError::JobNotFound(id))?;
        job.cancel.cancel();
        Ok(())
    }

    async fn list(&self) -> Vec<Job> {
        let now = Utc::now();
        self.jobs
            .lock()
            .expect("cron jobs")
            .values()
            .map(|job| job.describe(now))
            .collect()
    }

    async fn pause(&self, id: Uuid) -> Result<(), CronError> {
        self.get(id)?.update_status(Status::Paused);
        Ok(())
    }

    async fn resume(&self, id: Uuid) -> Result<(), CronError> {
        self.get(id)?.update_status(Status::Active);
        Ok(())
    }

    async fn run_now(&self, id: Uuid) -> Result<(), CronError> {
        let job = self.get(id)?;
        let running = job.admit(Utc::now(), true)?.expect("manual cron admission");
        job.execute(running).await
    }

    async fn close(&self) {
        self.cancel_all();
    }
}

fn normalize_expression(input: &str) -> Result<Cow<'_, str>, CronError> {
    let trimmed = input.trim();
    if trimmed.starts_with('@') {
        let nickname = match trimmed.to_ascii_lowercase().as_str() {
            "@yearly" | "@annually" => "0 0 1 1 *",
            "@monthly" => "0 0 1 * *",
            "@weekly" => "0 0 * * 0",
            "@daily" | "@midnight" => "0 0 * * *",
            "@hourly" => "0 * * * *",
            _ => return Err(CronError::InvalidExpression),
        };
        return Ok(Cow::Borrowed(nickname));
    }
    let fields: Vec<_> = trimmed.split_whitespace().collect();
    if !matches!(fields.len(), 5 | 6) {
        return Err(CronError::InvalidExpression);
    }
    if !trimmed.contains('-') {
        return Ok(Cow::Borrowed(trimmed));
    }
    let offset = 6 - fields.len();
    let fields = fields
        .into_iter()
        .enumerate()
        .map(|(index, field)| {
            field
                .split(',')
                .map(|token| normalize_range(token, index + offset))
                .collect::<Vec<_>>()
                .join(",")
        })
        .collect::<Vec<_>>();
    Ok(Cow::Owned(fields.join(" ")))
}

fn normalize_range(token: &str, position: usize) -> Cow<'_, str> {
    const BOUNDS: [(usize, usize); 6] = [(0, 59), (0, 59), (0, 23), (1, 31), (1, 12), (0, 6)];
    let (range, step) = token.split_once('/').unwrap_or((token, "1"));
    let Some((first, last)) = range.split_once('-') else {
        return Cow::Borrowed(token);
    };
    let (low, high) = BOUNDS[position];
    let (Some(start), Some(end), Ok(step)) = (
        range_bound(first, position),
        range_bound(last, position),
        step.parse::<usize>(),
    ) else {
        return Cow::Borrowed(token);
    };
    // Preserve malformed input for the parser. Valid ranges may wrap within a field.
    if step == 0 || !(low..=high).contains(&start) || !(low..=high).contains(&end) {
        return Cow::Borrowed(token);
    }
    let width = high - low + 1;
    let distance = (end + width - start) % width;
    Cow::Owned(
        (0..=distance)
            .step_by(step)
            .map(|advance| (low + (start - low + advance) % width).to_string())
            .collect::<Vec<_>>()
            .join(","),
    )
}

fn range_bound(value: &str, position: usize) -> Option<usize> {
    if let Ok(number) = value.parse() {
        return Some(if position == 5 && number == 7 {
            0
        } else {
            number
        });
    }
    let (names, minimum): (&[&str], usize) = match position {
        4 => (
            &[
                "January",
                "February",
                "March",
                "April",
                "May",
                "June",
                "July",
                "August",
                "September",
                "October",
                "November",
                "December",
            ],
            1,
        ),
        5 => (
            &[
                "Sunday",
                "Monday",
                "Tuesday",
                "Wednesday",
                "Thursday",
                "Friday",
                "Saturday",
            ],
            0,
        ),
        _ => return None,
    };
    names
        .iter()
        .position(|name| name.eq_ignore_ascii_case(value) || name[..3].eq_ignore_ascii_case(value))
        .map(|index| index + minimum)
}

async fn run_timer(job: Arc<ScheduledJob>, logger: Arc<dyn Logger>) {
    let mut running = JoinSet::new();
    loop {
        let next = job.next_wake(Utc::now());
        tokio::select! {
            biased;
            () = job.cancel.cancelled() => return,
            () = job.changed.notified() => continue,
            () = wait_for_clock(next.map(|(at, _)| at)) => {},
            _ = running.join_next(), if !running.is_empty() => continue,
        }
        let now = Utc::now();
        if next.is_some_and(|(at, tick)| tick && now >= at) {
            if let Ok(Some(run)) = job.admit(now, false) {
                let job = job.clone();
                let logger = logger.clone();
                running.spawn(async move { run_scheduled(&job, run, &*logger).await });
            }
        }
    }
}

async fn wait_for_clock(next: Option<DateTime<Utc>>) {
    match next {
        Some(next) => {
            sleep(
                (next - Utc::now())
                    .to_std()
                    .unwrap_or_default()
                    .min(MAX_CLOCK_WAIT),
            )
            .await
        }
        None => std::future::pending().await,
    }
}

async fn run_scheduled(job: &ScheduledJob, running: Running, logger: &dyn Logger) {
    if job.execute(running).await == Err(CronError::HandlerFailed) {
        let fields = Map::from_iter([
            ("jobId".to_owned(), json!(job.id)),
            ("name".to_owned(), Value::String(job.name.clone())),
        ]);
        logger.emit(Entry {
            level: Level::Error,
            message: "Cron job handler failed. The job stays scheduled for its next tick.",
            fields: &fields,
        });
    }
}

fn parse_timezone(value: &str) -> Result<Zone, CronError> {
    if matches!(value.as_bytes().first(), Some(b'+' | b'-')) {
        return parse_offset(value)
            .map(Zone::Offset)
            .ok_or(CronError::InvalidTimezone);
    }
    TZ_VARIANTS
        .iter()
        .copied()
        .find(|zone| zone.name().eq_ignore_ascii_case(value))
        .map(Zone::Iana)
        .ok_or(CronError::InvalidTimezone)
}

fn parse_offset(value: &str) -> Option<FixedOffset> {
    let (sign, body) = value.split_at_checked(1)?;
    let (hour, tail) = body.split_at_checked(2)?;
    let hour = offset_digits(hour)?;
    let minute = if tail.is_empty() {
        0
    } else {
        offset_digits(tail.strip_prefix(':').unwrap_or(tail))?
    };
    if minute >= 60 {
        return None;
    }
    let seconds = hour * 3600 + minute * 60;
    FixedOffset::east_opt(if sign == "+" { seconds } else { -seconds })
}

fn offset_digits(value: &str) -> Option<i32> {
    if value.len() == 2 && value.bytes().all(|digit| digit.is_ascii_digit()) {
        value.parse().ok()
    } else {
        None
    }
}

fn validate_window(options: &Options) -> Result<(), CronError> {
    if options
        .start_date
        .zip(options.end_date)
        .is_some_and(|(start, end)| start > end)
        || [options.start_date, options.end_date]
            .into_iter()
            .flatten()
            .any(|at| !(1..=9999).contains(&at.year()))
    {
        return Err(CronError::InvalidWindow);
    }
    Ok(())
}
