//! Fly network policies and egress probe observation helpers.

use std::net::{Ipv4Addr, Ipv6Addr};

use molecule_api::code_sandbox::{EgressFilterState, EgressVerdict, SandboxError};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::utilities::shell_quote;

/// Default name of the egress network policy owned by this provider on each sandbox app.
pub const DEFAULT_EGRESS_POLICY_NAME: &str = "molecule-sandbox-egress";

/// Probe exit status meaning at least one raw connection to a public IP succeeded.
pub const EGRESS_PROBE_EXIT_REACHED: i32 = 9;

/// Probe exit status meaning every raw connection attempt was refused or timed out.
pub const EGRESS_PROBE_EXIT_BLOCKED: i32 = 0;

/// Default literal IPv4 and IPv6 probe targets.
pub const DEFAULT_EGRESS_PROBE_TARGETS: &str = "1.1.1.1:443,[2606:4700:4700::1111]:443";

const DNS_PORT: u16 = 53;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NetworkProtocol {
    Tcp,
    Udp,
}

impl NetworkProtocol {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyNetworkPolicyPort {
    pub protocol: NetworkProtocol,
    pub port: u16,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyNetworkPolicyRule {
    pub action: String,
    pub direction: String,
    pub ports: Vec<FlyNetworkPolicyPort>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyNetworkPolicySelector {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlyNetworkPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub selector: FlyNetworkPolicySelector,
    pub rules: Vec<FlyNetworkPolicyRule>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct EgressProbeTarget {
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug)]
pub struct EgressProbeContext {
    pub app: String,
    pub targets: Vec<EgressProbeTarget>,
    pub policy_ports: Option<Vec<FlyNetworkPolicyPort>>,
    pub applied_policy_ports: Option<Vec<FlyNetworkPolicyPort>>,
}

/// Renders a probe target as `host:port`, bracketing IPv6 literals.
pub fn format_egress_probe_target(target: &EgressProbeTarget) -> String {
    if target.host.contains(':') {
        format!("[{}]:{}", target.host, target.port)
    } else {
        format!("{}:{}", target.host, target.port)
    }
}

/// Parses comma-separated literal `ip:port` probe targets (hostnames are ignored).
pub fn parse_egress_probe_targets(raw: Option<&str>) -> Vec<EgressProbeTarget> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    parse_egress_probe_target_entries(raw.split(','))
}

/// Parses an iterator of literal `ip:port` entries into validated targets.
pub fn parse_egress_probe_target_entries<'a>(
    entries: impl IntoIterator<Item = &'a str>,
) -> Vec<EgressProbeTarget> {
    let mut targets = Vec::new();
    for entry in entries {
        let trimmed = entry.trim();
        let Some((host, port_str)) = trimmed.rsplit_once(':') else {
            continue;
        };
        if host.is_empty() {
            continue;
        }
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        if host.parse::<Ipv4Addr>().is_ok() {
            targets.push(EgressProbeTarget {
                host: host.to_owned(),
                port,
            });
        } else if let Some(inner) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
            && inner.parse::<Ipv6Addr>().is_ok()
        {
            targets.push(EgressProbeTarget {
                host: inner.to_owned(),
                port,
            });
        }
    }
    targets
}

/// Parses comma-separated `protocol:port` pairs (e.g. `tcp:3128,udp:53`; bare ports default to TCP).
pub fn parse_egress_allowed_ports(
    raw: Option<&str>,
) -> Result<Option<Vec<FlyNetworkPolicyPort>>, SandboxError> {
    let entries: Vec<&str> = raw
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    if entries.is_empty() {
        return Ok(None);
    }
    let mut ports = Vec::with_capacity(entries.len());
    for entry in entries {
        let (proto_str, port_str) = match entry.split_once(':') {
            Some((left, right)) => (left, right),
            None => ("tcp", entry),
        };
        let protocol = match proto_str.to_ascii_lowercase().as_str() {
            "tcp" => NetworkProtocol::Tcp,
            "udp" => NetworkProtocol::Udp,
            _ => return Err(SandboxError::InvalidConfiguration),
        };
        let port = port_str
            .parse::<u16>()
            .ok()
            .filter(|&port| port > 0)
            .ok_or(SandboxError::InvalidConfiguration)?;
        ports.push(FlyNetworkPolicyPort { protocol, port });
    }
    Ok(Some(ports))
}

/// Builds the `node -e` raw TCP connect probe command for a Fly Machine.
pub fn build_egress_probe_command(targets: &[EgressProbeTarget], timeout_ms: u64) -> String {
    let serialized = serde_json::to_string(targets).unwrap_or_else(|_| "[]".into());
    let script = format!(
        "const net=require('net');const ts={serialized};\
         if(!ts.length)process.exit(1);\
         let open=0,left=ts.length;\
         const done=()=>{{if(--left===0)process.exit(open>0?{EGRESS_PROBE_EXIT_REACHED}:{EGRESS_PROBE_EXIT_BLOCKED})}};\
         for(const t of ts){{const s=net.connect({{host:t.host,port:t.port}});\
         s.setTimeout({timeout_ms});\
         s.on('connect',()=>{{open++;s.destroy();done()}});\
         s.on('timeout',()=>{{s.destroy();done()}});\
         s.on('error',()=>done())}}"
    );
    format!("node -e {}", shell_quote(&script))
}

fn format_ports(ports: &[FlyNetworkPolicyPort]) -> String {
    ports
        .iter()
        .map(|p| format!("{}/{}", p.protocol.as_str(), p.port))
        .collect::<Vec<_>>()
        .join(", ")
}

fn describe_policy(policy_ports: Option<&[FlyNetworkPolicyPort]>) -> String {
    match policy_ports {
        None => "no Fly network policy applied by this provider".into(),
        Some(ports) => format!(
            "a Fly network policy allowing egress on {}",
            format_ports(ports)
        ),
    }
}

/// States what an allowed port permits publicly (excluding UDP/53 DNS).
pub fn describe_public_reach(policy_ports: Option<&[FlyNetworkPolicyPort]>) -> String {
    let reachable: Vec<FlyNetworkPolicyPort> = policy_ports
        .unwrap_or_default()
        .iter()
        .copied()
        .filter(|p| p.protocol != NetworkProtocol::Udp || p.port != DNS_PORT)
        .collect();
    if reachable.is_empty() {
        return String::new();
    }
    format!(
        "Every allowed port is open to EVERY host, not only to the private service it exists for — \
         a Fly network policy matches protocol and port with no destination field of any kind — so \
         code in this app can still reach an arbitrary public host on {}. \
         Route what must be filtered by host through an egress proxy on one of those ports.",
        format_ports(&reachable)
    )
}

/// Returns ports present in `applied` that were never configured in `intended`.
pub fn unexpected_policy_ports(
    applied: Option<&[FlyNetworkPolicyPort]>,
    intended: Option<&[FlyNetworkPolicyPort]>,
) -> Vec<FlyNetworkPolicyPort> {
    let Some(applied) = applied else {
        return Vec::new();
    };
    let wanted = intended.unwrap_or_default();
    applied
        .iter()
        .copied()
        .filter(|port| !wanted.contains(port))
        .collect()
}

/// Maps a probe exit status and readback policy onto an [`EgressVerdict`].
pub fn verdict_for_probe_exit(exit_code: i32, context: &EgressProbeContext) -> EgressVerdict {
    let targets = context
        .targets
        .iter()
        .map(format_egress_probe_target)
        .collect::<Vec<_>>()
        .join(", ");
    let policy = describe_policy(context.policy_ports.as_deref());
    let reach = describe_public_reach(
        context
            .applied_policy_ports
            .as_deref()
            .or(context.policy_ports.as_deref()),
    );

    let unexpected = unexpected_policy_ports(
        context.applied_policy_ports.as_deref(),
        context.policy_ports.as_deref(),
    );
    if !unexpected.is_empty() {
        let applied_reach = describe_public_reach(context.applied_policy_ports.as_deref());
        let detail = format!(
            "The Fly network policy in force on app \"{}\" allows {}, which this provider never configured (it applies {policy}). {applied_reach}",
            context.app,
            format_ports(&unexpected)
        );
        return EgressVerdict {
            state: EgressFilterState::Open,
            detail: detail.trim().to_owned(),
            remediation: Some(format!(
                "Something outside this provider widened the policy. Inspect it with \
                 `GET /v1/apps/{}/network_policies`, remove the rule that does not belong, \
                 and restart the Machines — Fly applies a policy at boot, so an already-running Machine \
                 keeps the wider one until it is recreated.",
                context.app
            )),
        };
    }

    if exit_code == EGRESS_PROBE_EXIT_REACHED {
        let remediation = if context.policy_ports.is_some() {
            "The policy that is in force still permits the probe's ports. A Fly network policy \
             matches protocol and port ONLY — it has no host or CIDR matching — so it cannot be a \
             host allowlist. Allow only the port of an egress proxy you control and route sandbox \
             traffic through it. See https://fly.io/docs/machines/guides-examples/network-policies/."
        } else {
            "Set config.egressAllowedPorts (or FLY_SANDBOX_EGRESS_ALLOWED_PORTS, e.g. \
             \"tcp:3128,udp:53\") so this provider applies a Fly network policy to every sandbox app. \
             Fly drops everything else in that direction once one egress rule exists. See \
             https://fly.io/docs/machines/guides-examples/network-policies/."
        };
        return EgressVerdict {
            state: EgressFilterState::Open,
            detail: format!(
                "A Machine in Fly app \"{}\" ({policy}) opened a raw TCP connection to \
                 {targets} — sandbox egress is NOT filtered.",
                context.app
            ),
            remediation: Some(remediation.into()),
        };
    }

    if exit_code == EGRESS_PROBE_EXIT_BLOCKED {
        let suffix = if reach.is_empty() {
            String::new()
        } else {
            format!(" {reach}")
        };
        return EgressVerdict {
            state: EgressFilterState::Filtered,
            detail: format!(
                "Raw TCP connects to {targets} from a Machine in Fly app \"{}\" \
                 ({policy}) were refused or timed out.{suffix}",
                context.app
            ),
            remediation: None,
        };
    }

    EgressVerdict {
        state: EgressFilterState::Inconclusive,
        detail: format!(
            "The egress probe in Fly app \"{}\" exited {exit_code}, which is neither \
             {EGRESS_PROBE_EXIT_BLOCKED} (every attempt blocked) nor {EGRESS_PROBE_EXIT_REACHED} \
             (a target was reached) — it did not complete its connection attempts, so nothing was \
             observed about egress.",
            context.app
        ),
        remediation: Some(
            "Check that the probe image can run `node -e` (override it with config.egressProbeImage), \
             and that the Fly API token may create Machines in the probe app."
                .into(),
        ),
    }
}

fn find_policy<'a>(response: &'a Value, name: &str) -> Option<&'a serde_json::Map<String, Value>> {
    let list = if let Some(array) = response.as_array() {
        array
    } else {
        let obj = response.as_object()?;
        ["policies", "network_policies", "data"]
            .into_iter()
            .find_map(|key| obj.get(key).and_then(Value::as_array))?
    };
    list.iter()
        .filter_map(Value::as_object)
        .find(|entry| entry.get("name").and_then(Value::as_str) == Some(name))
}

/// Extracts the matching network policy ID from a defensive LIST response.
pub fn extract_policy_id(response: &Value, name: &str) -> Option<String> {
    find_policy(response, name)?
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Extracts the egress allowed ports from a defensive LIST response for the named policy.
pub fn extract_policy_ports(response: &Value, name: &str) -> Option<Vec<FlyNetworkPolicyPort>> {
    let rules = find_policy(response, name)?.get("rules")?.as_array()?;
    let mut ports = Vec::new();
    for rule in rules {
        let Some(rule_obj) = rule.as_object() else {
            continue;
        };
        if rule_obj.get("direction").and_then(Value::as_str) != Some("egress") {
            continue;
        }
        let Some(rule_ports) = rule_obj.get("ports").and_then(Value::as_array) else {
            continue;
        };
        for item in rule_ports {
            let Some(item_obj) = item.as_object() else {
                continue;
            };
            let protocol = match item_obj.get("protocol").and_then(Value::as_str) {
                Some("tcp") => NetworkProtocol::Tcp,
                Some("udp") => NetworkProtocol::Udp,
                _ => continue,
            };
            let Some(port) = item_obj
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
            else {
                continue;
            };
            let entry = FlyNetworkPolicyPort { protocol, port };
            if !ports.contains(&entry) {
                ports.push(entry);
            }
        }
    }
    Some(ports)
}
