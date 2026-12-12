use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::secrets::SecretValue;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Building,
    Publishing,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Progress {
    Phase(Phase),
    Log(String),
}

/// Runtime values for a server deployment and optional, nonblocking progress delivery.
#[derive(Clone, Copy, Default)]
pub struct DeployContext<'a> {
    pub environment: Option<&'a BTreeMap<String, SecretValue>>,
    pub progress: Option<&'a mpsc::Sender<Progress>>,
}

impl DeployContext<'_> {
    pub fn report_phase(self, phase: Phase) {
        if let Some(progress) = self.progress {
            let _ = progress.try_send(Progress::Phase(phase));
        }
    }

    /// Omit lines that contain a configured runtime secret.
    pub fn report_log(self, line: &str) {
        let Some(progress) = self.progress else {
            return;
        };
        let contains_secret = self.environment.is_some_and(|environment| {
            environment
                .values()
                .map(SecretValue::expose)
                .any(|value| !value.is_empty() && line.contains(value))
        });
        if !contains_secret {
            let _ = progress.try_send(Progress::Log(line.to_owned()));
        }
    }
}
