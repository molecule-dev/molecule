use std::{collections::HashSet, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    bond::Registry,
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, with_transaction,
    },
};
use molecule_api_realtime::REALTIME;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    Artifact, ArtifactStatus, CreateArtifact, CreateRollout, DeviceIdentity, DeviceReport, Rollout,
    RolloutStatus, TaskStatus, UpdateArtifact,
};

const VERSIONS: &str = "firmware_versions";
const ROLLOUTS: &str = "firmware_rollouts";
const TASKS: &str = "firmware_update_tasks";
const COMMANDS: &str = "device_commands";
const MAX_TARGETS: usize = 10_000;

#[derive(Debug)]
pub enum RolloutError {
    NotFound,
    NotPublished,
    NoTargets,
    Database,
}

impl From<DatabaseError> for RolloutError {
    fn from(_error: DatabaseError) -> Self {
        Self::Database
    }
}

#[derive(Clone)]
pub struct Firmware {
    database: Arc<dyn Database>,
    registry: Arc<Registry>,
}

impl Firmware {
    pub async fn open(
        database: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        for sql in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(sql, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database, registry })
    }

    pub async fn artifact(&self, owner: Uuid, id: Uuid) -> Result<Option<Artifact>, DatabaseError> {
        self.data()
            .find_one(&column(VERSIONS), &owned(owner, id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn artifacts(
        &self,
        owner: Uuid,
        device_type: Option<&str>,
        status: Option<ArtifactStatus>,
        page: Page,
    ) -> Result<Vec<Artifact>, DatabaseError> {
        let mut filters = vec![equals("owner_id", Parameter::Uuid(owner))];
        if let Some(value) = device_type.filter(|value| !value.is_empty()) {
            filters.push(equals("device_type", Parameter::Text(value)));
        }
        if let Some(value) = status {
            filters.push(equals("status", Parameter::Text(value.as_str())));
        }
        self.data()
            .find_many(&column(VERSIONS), &filters, &newest(), page)
            .await?
            .into_iter()
            .map(decode)
            .collect()
    }

    pub async fn create(
        &self,
        owner: Uuid,
        input: CreateArtifact,
    ) -> Result<Artifact, DatabaseError> {
        let now = Parameter::Timestamp(Utc::now());
        let file_size = i64::try_from(input.file_size).map_err(|_| invalid_parameters())?;
        let row = self
            .data()
            .create(
                &column(VERSIONS),
                &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("owner_id", Parameter::Uuid(owner)),
                    ("version", Parameter::Text(&input.version)),
                    ("device_type", Parameter::Text(&input.device_type)),
                    ("release_notes", Parameter::Text(&input.release_notes)),
                    ("download_url", text(input.download_url.as_deref())),
                    ("checksum", text(input.checksum.as_deref())),
                    ("file_size", Parameter::Integer(file_size)),
                    ("created_at", now),
                    ("updated_at", now),
                ]
                .map(field),
                &[],
            )
            .await?
            .ok_or_else(invalid_row)?;
        decode(row)
    }

    pub async fn update(
        &self,
        owner: Uuid,
        id: Uuid,
        patch: UpdateArtifact,
    ) -> Result<Option<Artifact>, DatabaseError> {
        let mut fields = Vec::new();
        fields.extend(
            patch
                .release_notes
                .as_deref()
                .map(|value| field(("release_notes", Parameter::Text(value)))),
        );
        fields.extend(
            patch
                .download_url
                .as_ref()
                .map(|value| field(("download_url", text(value.as_deref())))),
        );
        fields.extend(
            patch
                .checksum
                .as_ref()
                .map(|value| field(("checksum", text(value.as_deref())))),
        );
        if let Some(bytes) = patch.file_size {
            fields.push(field((
                "file_size",
                Parameter::Integer(i64::try_from(bytes).map_err(|_| invalid_parameters())?),
            )));
        }
        fields.extend(
            patch
                .status
                .map(|value| field(("status", Parameter::Text(value.as_str())))),
        );
        fields.push(field(("updated_at", Parameter::Timestamp(Utc::now()))));
        self.data()
            .update_where(&column(VERSIONS), &owned(owner, id), &fields)
            .await?
            .into_iter()
            .next()
            .map(decode)
            .transpose()
    }

    pub async fn publish(&self, owner: Uuid, id: Uuid) -> Result<Option<Artifact>, DatabaseError> {
        let now = Parameter::Timestamp(Utc::now());
        let fields = [
            ("status", Parameter::Text("published")),
            ("released_at", now),
            ("updated_at", now),
        ]
        .map(field);
        self.data()
            .update_where(&column(VERSIONS), &owned(owner, id), &fields)
            .await?
            .into_iter()
            .next()
            .map(decode)
            .transpose()
    }

    pub async fn rollouts(
        &self,
        owner: Uuid,
        artifact: Option<Uuid>,
        status: Option<RolloutStatus>,
        page: Page,
    ) -> Result<Vec<Rollout>, DatabaseError> {
        let mut filters = vec![equals("owner_id", Parameter::Uuid(owner))];
        if let Some(id) = artifact {
            filters.push(equals("firmware_id", Parameter::Uuid(id)));
        }
        if let Some(value) = status {
            filters.push(equals("status", Parameter::Text(value.as_str())));
        }
        self.data()
            .find_many(&column(ROLLOUTS), &filters, &newest(), page)
            .await?
            .into_iter()
            .map(decode)
            .collect()
    }

    pub async fn start(&self, owner: Uuid, input: CreateRollout) -> Result<Rollout, RolloutError> {
        let firmware_id = input
            .firmware_id
            .parse()
            .map_err(|_| RolloutError::NotFound)?;
        let fleet = input
            .fleet_id
            .as_deref()
            .and_then(|id| id.parse::<Uuid>().ok());
        let result = with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let row = data.update_where(&column(VERSIONS), &owned(owner, firmware_id),
                    &[field(("id", Parameter::Uuid(firmware_id)))]).await?
                    .into_iter().next().ok_or(RolloutError::NotFound)?;
                let firmware: Artifact = decode(row)?;
                if firmware.status != ArtifactStatus::Published {
                    return Err(RolloutError::NotPublished);
                }
                let mut targets = input.device_ids.iter().filter_map(|id| id.parse::<Uuid>().ok())
                    .take(MAX_TARGETS).collect::<Vec<_>>();
                if let Some(fleet) = fleet {
                    let members = transaction.query(
                        r#"SELECT membership.device_id FROM fleet_memberships AS membership
                        JOIN fleets AS fleet ON fleet.id = membership.fleet_id
                        WHERE fleet.id = $1 AND fleet.owner_id = $2 ORDER BY membership.device_id LIMIT 10000"#,
                        &[Parameter::Uuid(fleet), Parameter::Uuid(owner)]).await?;
                    targets.extend(members.rows.iter().map(|row| read_uuid(row, "device_id"))
                        .collect::<Result<Vec<_>, _>>()?);
                }
                let mut chosen = HashSet::new();
                targets.retain(|id| chosen.insert(*id));
                targets.truncate(MAX_TARGETS);
                let mut lock_order = targets.clone();
                lock_order.sort_unstable();
                let mut owned_devices = HashSet::new();
                for id in lock_order {
                    let result = transaction.query(
                        "UPDATE iot_devices SET id = id WHERE id = $1 AND owner_id = $2 RETURNING id",
                        &[Parameter::Uuid(id), Parameter::Uuid(owner)]).await?;
                    if !result.rows.is_empty() {
                        owned_devices.insert(id);
                    }
                }
                targets.retain(|id| owned_devices.contains(id));
                if targets.is_empty() {
                    return Err(RolloutError::NoTargets);
                }
                let data = DataStore::in_transaction(transaction);
                install_rollout(&data, owner, fleet, input.strategy, firmware, targets).await.map_err(Into::into)
            })
        }).await?;
        if let Some(realtime) = self.registry.get(REALTIME) {
            for (device, command) in result.commands {
                let _rollout = realtime
                    .broadcast(
                        &format!("firmware:{device}"),
                        "rollout",
                        json!({
                            "firmware":result.artifact, "rollout_id":result.rollout.id,
                        }),
                    )
                    .await;
                let _command = realtime
                    .broadcast(
                        &format!("commands:{device}"),
                        "command",
                        json!({
                            "command":command,
                        }),
                    )
                    .await;
            }
        }
        Ok(result.rollout)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

struct Installed {
    artifact: Artifact,
    rollout: Rollout,
    commands: Vec<(Uuid, Value)>,
}

async fn install_rollout(
    data: &DataStore<'_>,
    owner: Uuid,
    fleet: Option<Uuid>,
    strategy: crate::RolloutStrategy,
    artifact: Artifact,
    targets: Vec<Uuid>,
) -> Result<Installed, DatabaseError> {
    let rollout_id = Uuid::new_v4();
    let count = targets.len();
    let target_document = json!(targets);
    let now = Parameter::Timestamp(Utc::now());
    let rollout = data
        .create(
            &column(ROLLOUTS),
            &[
                ("id", Parameter::Uuid(rollout_id)),
                ("owner_id", Parameter::Uuid(owner)),
                ("firmware_id", Parameter::Uuid(artifact.id)),
                ("fleet_id", uuid(fleet)),
                ("device_ids", Parameter::Json(&target_document)),
                ("strategy", Parameter::Text(strategy.as_str())),
                ("target_count", Parameter::Integer(count as i64)),
                ("created_at", now),
                ("updated_at", now),
            ]
            .map(field),
            &[],
        )
        .await?
        .ok_or_else(invalid_row)?;
    let rollout = decode(rollout)?;
    let payload = json!({
        "firmware_id":artifact.id, "version":artifact.version, "download_url":artifact.download_url,
        "checksum":artifact.checksum, "rollout_id":rollout_id,
    });
    let mut commands = Vec::with_capacity(count);
    for target in targets {
        data.create(
            &column(TASKS),
            &[
                ("id", Parameter::Uuid(Uuid::new_v4())),
                ("rollout_id", Parameter::Uuid(rollout_id)),
                ("firmware_id", Parameter::Uuid(artifact.id)),
                ("device_id", Parameter::Uuid(target)),
                ("created_at", now),
                ("updated_at", now),
            ]
            .map(field),
            &[],
        )
        .await?
        .ok_or_else(invalid_row)?;
        let command = data
            .create(
                &column(COMMANDS),
                &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("device_id", Parameter::Uuid(target)),
                    ("command_type", Parameter::Text("firmware_update")),
                    ("payload", Parameter::Json(&payload)),
                    ("priority", Parameter::Text("high")),
                    ("status", Parameter::Text("pending")),
                    ("created_at", now),
                    ("updated_at", now),
                ]
                .map(field),
                &[],
            )
            .await?
            .ok_or_else(invalid_row)?;
        commands.push((target, Value::Object(record(command)?)));
    }
    Ok(Installed {
        artifact,
        rollout,
        commands,
    })
}

impl Firmware {
    /// Apply an authenticated device report exactly once after a terminal result.
    pub async fn report(
        &self,
        identity: DeviceIdentity,
        rollout_id: Uuid,
        report: DeviceReport,
    ) -> Result<bool, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let device = identity.device_id;
                let data = DataStore::in_transaction(transaction);
                let rollout = data
                    .update_where(
                        &column(ROLLOUTS),
                        &owned(identity.owner_id, rollout_id),
                        &[field(("id", Parameter::Uuid(rollout_id)))],
                    )
                    .await?
                    .into_iter()
                    .next()
                    .map(decode::<Rollout>)
                    .transpose()?;
                let Some(rollout) = rollout else {
                    return Ok(false);
                };
                let result = transaction.query(
                    "UPDATE iot_devices SET id = id WHERE id = $1 AND owner_id = $2 RETURNING id",
                    &[Parameter::Uuid(device), Parameter::Uuid(identity.owner_id)]).await?;
                if result.rows.is_empty() {
                    return Ok(false);
                }
                let data = DataStore::in_transaction(transaction);
                let filters = [
                    equals("rollout_id", Parameter::Uuid(rollout.id)),
                    equals("device_id", Parameter::Uuid(device)),
                ];
                let Some(task) = data.find_one(&column(TASKS), &filters).await? else {
                    return Ok(false);
                };
                let task_id = read_uuid(&task, "id")?;
                let previous = task
                    .get("status")
                    .ok_or_else(invalid_row)
                    .and_then(task_status)?;
                if previous.terminal() || rollout.status == RolloutStatus::Canceled {
                    return Ok(true);
                }
                let now = Parameter::Timestamp(Utc::now());
                let completed = if report.status.terminal() {
                    now
                } else {
                    Parameter::Null(ParameterType::Timestamp)
                };
                data.update_by_id(
                    &column(TASKS),
                    Parameter::Uuid(task_id),
                    &[
                        ("status", Parameter::Text(report.status.as_str())),
                        ("error_message", text(report.error_message.as_deref())),
                        ("completed_at", completed),
                        ("updated_at", now),
                    ]
                    .map(field),
                )
                .await?;
                if !report.status.terminal() {
                    return Ok(true);
                }
                let completed = data
                    .count(
                        &column(TASKS),
                        &[
                            equals("rollout_id", Parameter::Uuid(rollout.id)),
                            equals("status", Parameter::Text("completed")),
                        ],
                    )
                    .await?;
                let failed = data
                    .count(
                        &column(TASKS),
                        &[
                            equals("rollout_id", Parameter::Uuid(rollout.id)),
                            equals("status", Parameter::Text("failed")),
                        ],
                    )
                    .await?;
                let done = completed + failed;
                let target = u64::from(rollout.target_count);
                let percent = (done.saturating_mul(100).saturating_add(target / 2))
                    .checked_div(target)
                    .unwrap_or(100)
                    .min(100);
                let status = if done < target {
                    RolloutStatus::Active
                } else if failed == 0 {
                    RolloutStatus::Completed
                } else {
                    RolloutStatus::Failed
                };
                data.update_by_id(
                    &column(ROLLOUTS),
                    Parameter::Uuid(rollout.id),
                    &[
                        ("completed_count", Parameter::Integer(completed as i64)),
                        ("failed_count", Parameter::Integer(failed as i64)),
                        ("progress_percent", Parameter::Integer(percent as i64)),
                        ("status", Parameter::Text(status.as_str())),
                        ("updated_at", now),
                    ]
                    .map(field),
                )
                .await?;
                if report.status == TaskStatus::Completed {
                    let firmware = data
                        .find_one(
                            &column(VERSIONS),
                            &owned(identity.owner_id, rollout.firmware_id),
                        )
                        .await?
                        .map(decode::<Artifact>)
                        .transpose()?
                        .ok_or_else(invalid_row)?;
                    transaction
                        .query(
                            r#"UPDATE iot_devices SET firmware_version = $3, updated_at = $4
                        WHERE id = $1 AND owner_id = $2"#,
                            &[
                                Parameter::Uuid(device),
                                Parameter::Uuid(identity.owner_id),
                                Parameter::Text(&firmware.version),
                                now,
                            ],
                        )
                        .await?;
                }
                Ok(true)
            })
        })
        .await
    }
}

fn newest() -> [Order; 2] {
    ["created_at", "id"].map(|name| Order {
        column: column(name),
        descending: true,
    })
}

fn owned(owner: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        equals("owner_id", Parameter::Uuid(owner)),
        equals("id", Parameter::Uuid(id)),
    ]
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed firmware table or column")
}

fn uuid(value: Option<Uuid>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn read_uuid(row: &Row, name: &str) -> Result<Uuid, DatabaseError> {
    if let Some(Cell::Text(value)) = row.get(name) {
        return value.parse().map_err(|_| invalid_row());
    }
    Err(invalid_row())
}

fn task_status(cell: &Cell) -> Result<TaskStatus, DatabaseError> {
    match cell {
        Cell::Text(value) => {
            serde_json::from_value(Value::String(value.clone())).map_err(|_| invalid_row())
        }
        _ => Err(invalid_row()),
    }
}

fn invalid_parameters() -> DatabaseError {
    DatabaseError::new(ErrorKind::InvalidParameters, None, None)
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    serde_json::from_value(Value::Object(record(row)?)).map_err(|_| invalid_row())
}

fn record(row: Row) -> Result<Map<String, Value>, DatabaseError> {
    row.into_iter()
        .map(|(name, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Integer(value) => Value::from(value),
                Cell::Json(value) => value,
                Cell::Text(value) if matches!(name.as_str(), "device_ids" | "payload") => {
                    serde_json::from_str(&value).map_err(|_| invalid_row())?
                }
                Cell::Text(value)
                    if matches!(
                        name.as_str(),
                        "created_at" | "updated_at" | "released_at" | "completed_at"
                    ) =>
                {
                    DateTime::parse_from_rfc3339(&value).map_or(Value::String(value), |date| {
                        Value::String(
                            date.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(value) => Value::String(value),
                _ => return Err(invalid_row()),
            };
            Ok((name, value))
        })
        .collect()
}
