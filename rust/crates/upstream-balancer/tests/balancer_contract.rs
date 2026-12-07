use std::{
    num::NonZeroU16,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use molecule_api::{
    bond::Registry,
    upstream_balancer::{
        PickError, Policy, UPSTREAM_BALANCER, UpstreamAddress, UpstreamBalancerProvider,
        UpstreamMember, pick, pick_retry,
    },
};
use molecule_api_upstream_balancer_default::Balancer;

fn member(port: u16) -> UpstreamMember {
    UpstreamMember {
        address: UpstreamAddress {
            host: "127.0.0.1".to_owned(),
            port: NonZeroU16::new(port).unwrap(),
        },
        draining: false,
    }
}

#[test]
fn upstream_bond_rotates_each_host_and_preserves_single_member_identity() {
    let registry = Registry::default();
    let members = [member(8181), member(8182), member(8183)];
    assert_eq!(
        pick(&registry, "rust-site", &members),
        Err(PickError::MissingProvider)
    );
    assert_eq!(
        pick_retry(&registry, "rust-site", &members[0].address, &members),
        Err(PickError::MissingProvider)
    );
    registry.bond(UPSTREAM_BALANCER, Arc::new(Balancer::default()));
    assert_eq!(
        registry.require(UPSTREAM_BALANCER).unwrap().name(),
        "default"
    );
    assert_eq!(pick(&registry, "rust-site", &[]), Err(PickError::Empty));
    for (host, index) in [
        ("rust-first", 0),
        ("rust-first", 1),
        ("rust-second", 0),
        ("rust-first", 2),
        ("rust-second", 1),
        ("rust-first", 0),
    ] {
        assert!(std::ptr::eq(
            pick(&registry, host, &members).unwrap(),
            &members[index]
        ));
    }
    assert!(std::ptr::eq(
        pick(&registry, "rust-first", &members[..1]).unwrap(),
        &members[0],
    ));
    assert!(std::ptr::eq(
        pick(&registry, "rust-first", &members).unwrap(),
        &members[1],
    ));
}

#[test]
fn cooldown_expires_at_the_boundary_and_all_marked_members_still_rotate() {
    let time = Arc::new(AtomicU64::new(0));
    let now = Arc::clone(&time);
    let provider = Balancer::with_clock(
        Policy {
            failure_cooldown: Duration::from_millis(100),
        },
        move || Duration::from_millis(now.load(Ordering::SeqCst)),
    );
    let members = [member(8181), member(8182), member(8183)];
    provider.note_failure(&members[0].address);
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[1]);
    time.store(99, Ordering::SeqCst);
    assert!(provider.is_suspect(&members[0].address));
    time.store(100, Ordering::SeqCst);
    assert!(!provider.is_suspect(&members[0].address));
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[2]);
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[0]);

    for upstream in &members {
        provider.note_failure(&upstream.address);
    }
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[1]);
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[2]);
    provider.note_success(&members[0].address);
    assert!(!provider.is_suspect(&members[0].address));
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[0]);
}

#[test]
fn retries_avoid_the_failed_address_and_prefer_healthy_non_draining_members() {
    let provider = Balancer::default();
    let mut members = [member(8181), member(8182), member(8183)];
    members[1].draining = true;
    assert!(provider.is_draining(&members[1]));
    assert_eq!(
        provider
            .pick_retry("rust-site", &members[0].address, &members)
            .unwrap(),
        &members[2]
    );
    provider.mark_draining(&members[2].address);
    provider.note_failure(&members[2].address);
    assert!(provider.is_draining(&members[2]));
    assert_eq!(
        provider
            .pick_retry("rust-site", &members[0].address, &members)
            .unwrap(),
        &members[1]
    );
    let duplicates = [members[0].clone(), members[0].clone()];
    assert!(std::ptr::eq(
        provider
            .pick_retry("rust-site", &members[0].address, &duplicates)
            .unwrap(),
        &duplicates[0],
    ));
    assert_eq!(
        provider.pick_retry("rust-site", &members[0].address, &[]),
        Err(PickError::Empty),
    );
    provider.clear_draining(&members[2].address);
    provider.mark_draining(&members[0].address);
    assert!(!provider.is_draining(&members[2]));
    provider.reset();
    assert!(!provider.is_draining(&members[0]));
    assert!(!provider.is_suspect(&members[2].address));
    assert_eq!(provider.pick("rust-site", &members).unwrap(), &members[0]);
}

#[test]
fn simultaneous_requests_share_one_round_robin_cursor() {
    let provider = Balancer::default();
    let members = [member(8181), member(8182), member(8183)];
    let counters = std::array::from_fn::<_, 3, _>(|_| AtomicU64::new(0));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            let (provider, members, counters) = (&provider, &members, &counters);
            scope.spawn(move || {
                for _ in 0..150 {
                    let port = provider
                        .pick("rust-site", members)
                        .unwrap()
                        .address
                        .port
                        .get();
                    counters[usize::from(port - 8181)].fetch_add(1, Ordering::SeqCst);
                }
            });
        }
    });
    assert_eq!(counters.map(|item| item.into_inner()), [200; 3]);
}
