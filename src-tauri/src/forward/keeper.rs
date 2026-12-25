//! Keeps the source device's ports forwarded for as long as the app runs,
//! whatever is on screen. One thread owns all of it, so checks never overlap,
//! and it is not slowed down with the web view while the window is hidden.
//!
//! Between checks the thread sleeps. A check happens every few seconds while
//! all is well, at once when asked, when the connection drops, after the Mac
//! slept or its network changed, and ever less often while the device cannot
//! be reached.

use std::collections::BTreeSet;
use std::net::{IpAddr, UdpSocket};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

use super::link::{RemotePorts, SshLink};

/// Between checks while the forwards work.
const HEALTHY: Duration = Duration::from_secs(10);
/// Between attempts while the device cannot be reached; the last one repeats.
const RETRY: [Duration; 5] =
    [Duration::from_secs(2), Duration::from_secs(5), Duration::from_secs(10), Duration::from_secs(20), Duration::from_secs(30)];
/// Between sign-in attempts at a device that refused one: asking again cannot
/// help, and repeated failures can get this Mac locked out. A connection the
/// user opens meanwhile (a tile that asks for the password) is used at once.
const SIGN_IN_AGAIN: Duration = Duration::from_secs(300);
/// How often the thread looks whether the Mac slept or changed networks.
const LOOK_AROUND: Duration = Duration::from_secs(3);
/// More wall clock than running time than this between two looks means the Mac slept.
const SLEPT: Duration = Duration::from_secs(4);
/// The longest a caller waits for the check it asked for.
const ANSWER_LIMIT: Duration = Duration::from_secs(50);

/// What to forward: every eligible port of `host` from `min_port` up, minus `skip`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub host: String,
    skip: Vec<u16>,
    min_port: u16,
}

/// What the app shows. All empty while forwarding is off.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardStatus {
    /// Grows with every change, so a late answer never replaces a newer one.
    revision: u64,
    host: Option<String>,
    master_up: bool,
    /// Every listening port on the device.
    remote: Vec<u16>,
    /// The ones to forward.
    wanted: Vec<u16>,
    /// Wanted ports that are open on this Mac's loopback: forwarded here, or
    /// already mirrored by something else, which is left alone.
    forwarded: Vec<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Unreachable,
    SignIn,
}

/// The device's answer to a listing request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Listing {
    Ports(RemotePorts),
    /// It started answering but is not done: the connection works.
    Slow,
    /// Not a word: the connection may be dead although it still looks open.
    Silent,
    /// The session ended.
    Closed,
}

/// The connection to one source device (link.rs; the tests use a pretend one).
pub trait Link {
    /// The shared connection's master process, without contacting the device.
    fn master(&mut self) -> Option<u32>;
    /// Opens the shared connection.
    fn open(&mut self) -> Result<u32, Refusal>;
    /// The loopback ports the master process listens on.
    fn mirrored(&mut self, master: u32) -> BTreeSet<u16>;
    /// Lists the device's ports over the shared connection.
    fn list(&mut self) -> Listing;
    /// Ends the listing session.
    fn hang_up(&mut self);
    /// Whether the device answers on a new connection of its own.
    fn reachable(&mut self) -> bool;
    /// Takes the shared connection out of use. Terminals on it stay.
    fn retire(&mut self);
    fn forward(&mut self, port: u16) -> bool;
    fn cancel(&mut self, port: u16);
    /// Whether anything accepts connections on this loopback port.
    fn answers(&mut self, port: u16) -> bool;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Health {
    Up,
    Down,
}

pub fn wanted_from(remote: &RemotePorts, skip: &[u16], min_port: u16) -> Vec<u16> {
    remote.eligible.iter().copied().filter(|port| *port >= min_port && !skip.contains(port)).collect()
}

/// The forwards from one source device, and one check of them.
struct Route<L: Link> {
    source: Source,
    link: L,
    /// The master the forwards below belong to; they end with it.
    master: Option<u32>,
    forwards: BTreeSet<u16>,
    /// Forwarded ports the last listing no longer had. A server that restarts
    /// is gone for a moment, so a forward is cancelled at the second listing.
    absent: BTreeSet<u16>,
    refused_at: Option<Instant>,
    status: ForwardStatus,
}

impl<L: Link> Route<L> {
    fn new(source: Source, link: L) -> Self {
        let status = ForwardStatus { host: Some(source.host.clone()), ..Default::default() };
        Self { source, link, master: None, forwards: BTreeSet::new(), absent: BTreeSet::new(), refused_at: None, status }
    }

    /// `urgent` also tries a device that refused the sign-in a moment ago.
    fn check(&mut self, urgent: bool) -> Health {
        // A connection found dead is replaced within the same check.
        for _ in 0..2 {
            let master = match self.link.master() {
                Some(master) => master,
                None => {
                    if !urgent && self.refused_at.is_some_and(|at| at.elapsed() < SIGN_IN_AGAIN) {
                        return self.lost();
                    }
                    match self.link.open() {
                        Ok(master) => master,
                        Err(refusal) => {
                            self.refused_at = (refusal == Refusal::SignIn).then(Instant::now);
                            return self.lost();
                        }
                    }
                }
            };
            self.refused_at = None;
            if self.master != Some(master) {
                self.adopt(master);
            }
            match self.link.list() {
                Listing::Ports(ports) => {
                    self.sync(ports);
                    return Health::Up;
                }
                Listing::Slow => {
                    self.status.master_up = true;
                    return Health::Up;
                }
                Listing::Closed => self.link.hang_up(),
                // A master whose connection died without a word (sleep, another
                // network) passes its own check and keeps accepting on every
                // forwarded port. A device that answers on a new connection
                // proves it dead; otherwise the device itself is away.
                Listing::Silent => {
                    self.link.hang_up();
                    if !self.link.reachable() {
                        return self.lost();
                    }
                    for port in std::mem::take(&mut self.forwards) {
                        self.link.cancel(port);
                    }
                    self.link.retire();
                    self.master = None;
                }
            }
        }
        self.lost()
    }

    /// Another master: the forwards of the previous one are gone. This one may
    /// already carry some, from before the app was restarted.
    fn adopt(&mut self, master: u32) {
        self.link.hang_up();
        let Source { skip, min_port, .. } = &self.source;
        self.forwards = self.link.mirrored(master).into_iter().filter(|port| port >= min_port && !skip.contains(port)).collect();
        self.absent.clear();
        self.master = Some(master);
    }

    fn sync(&mut self, remote: RemotePorts) {
        let wanted = wanted_from(&remote, &self.source.skip, self.source.min_port);
        let gone: BTreeSet<u16> = self.forwards.iter().copied().filter(|port| !wanted.contains(port)).collect();
        for port in gone.intersection(&self.absent) {
            self.link.cancel(*port);
            self.forwards.remove(port);
        }
        self.absent = gone.intersection(&self.forwards).copied().collect();
        let mut forwarded = Vec::new();
        for &port in &wanted {
            // A port something else already mirrors is reachable, and not ours to bind.
            if self.forwards.contains(&port) || self.link.answers(port) {
                forwarded.push(port);
            } else if self.link.forward(port) {
                self.forwards.insert(port);
                forwarded.push(port);
            }
        }
        self.status = ForwardStatus { master_up: true, remote: remote.all, wanted, forwarded, ..self.status.clone() };
    }

    fn lost(&mut self) -> Health {
        self.status = ForwardStatus { host: self.status.host.take(), ..Default::default() };
        Health::Down
    }

    /// Cancels every forward without opening a connection to do so.
    fn release(mut self) {
        if !self.forwards.is_empty() && self.link.master() == self.master {
            for port in std::mem::take(&mut self.forwards) {
                self.link.cancel(port);
            }
        }
        self.link.hang_up();
    }
}

/// Why a check runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reason {
    /// Asked for, or the Mac slept or changed networks.
    Urgent,
    /// The connection closed.
    Dropped,
    Due,
}

/// When the next check is due.
#[derive(Default)]
struct Pace {
    /// Failed checks in a row.
    failures: usize,
    /// Connections in a row that dropped before the next check was due.
    drops: usize,
}

impl Pace {
    fn note(&mut self, reason: Reason, health: Health) {
        // An urgent check starts the wait over: what kept the device away may have changed.
        let before = if reason == Reason::Urgent { 0 } else { self.failures };
        self.failures = if health == Health::Down { before + 1 } else { 0 };
        self.drops = if reason == Reason::Dropped { self.drops + 1 } else { 0 };
    }

    fn healthy(&self) -> bool {
        self.failures == 0
    }

    fn next_check(&self) -> Duration {
        self.failures.checked_sub(1).map_or(HEALTHY, |index| RETRY[index.min(RETRY.len() - 1)])
    }

    /// A first drop is repaired at once, a connection that keeps dropping less and less eagerly.
    fn after_drop(&self) -> Duration {
        self.drops.checked_sub(1).map_or(Duration::ZERO, |index| RETRY[index.min(RETRY.len() - 1)])
    }
}

/// This Mac's address on its default route; None while it is offline. A UDP
/// socket only picks its route on connect: nothing is sent.
fn local_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    socket.local_addr().ok().map(|address| address.ip())
}

/// Notices that the Mac slept or moved to another network.
struct Surroundings {
    wall: SystemTime,
    running: Instant,
    address: Option<IpAddr>,
}

impl Surroundings {
    /// `running` does not advance while the Mac sleeps, the wall clock does.
    fn changed(&mut self, wall: SystemTime, running: Instant, address: Option<IpAddr>) -> bool {
        let awake = running.saturating_duration_since(self.running);
        let slept = wall.duration_since(self.wall).is_ok_and(|passed| passed > awake + SLEPT);
        let moved = address.is_some() && address != self.address;
        *self = Self { wall, running, address };
        slept || moved
    }
}

#[derive(Default)]
struct State {
    source: Option<Source>,
    started: bool,
    /// Checks asked for, and the latest of them that is done.
    asked: u64,
    done: u64,
    /// The connection closed since the last check.
    dropped: bool,
    status: ForwardStatus,
}

struct Turn {
    source: Option<Source>,
    ticket: u64,
    reason: Reason,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn drop_noticed(&self) {
        self.lock().dropped = true;
        self.changed.notify_all();
    }

    /// Sleeps until the next check is due.
    fn next_turn(&self, pace: &Pace, surroundings: &mut Surroundings, last: Instant) -> Turn {
        let mut state = self.lock();
        loop {
            let (wait, reason) = if state.dropped && pace.healthy() {
                (pace.after_drop(), Reason::Dropped)
            } else {
                (pace.next_check(), Reason::Due)
            };
            let due = last + wait;
            let now = Instant::now();
            let asked = state.asked > state.done;
            let urgent = asked || (state.source.is_some() && surroundings.changed(SystemTime::now(), now, local_address()));
            if urgent || (state.source.is_some() && now >= due) {
                state.dropped = false;
                let reason = if urgent { Reason::Urgent } else { reason };
                return Turn { source: state.source.clone(), ticket: state.asked, reason };
            }
            state = if state.source.is_none() {
                self.changed.wait(state).unwrap_or_else(PoisonError::into_inner)
            } else {
                let pause = due.saturating_duration_since(now).min(LOOK_AROUND);
                self.changed.wait_timeout(state, pause).unwrap_or_else(PoisonError::into_inner).0
            };
        }
    }

    /// Records a check's result; the status when it changed.
    fn finish(&self, ticket: u64, mut status: ForwardStatus) -> Option<ForwardStatus> {
        let mut state = self.lock();
        state.done = ticket;
        self.changed.notify_all();
        status.revision = state.status.revision;
        if status == state.status {
            return None;
        }
        status.revision += 1;
        state.status = status.clone();
        Some(status)
    }
}

/// The app's one keeper of forwarded ports.
#[derive(Clone, Default)]
pub struct Keeper {
    shared: Arc<Shared>,
}

impl Keeper {
    /// Forwards from `source` from now on, or stops forwarding (None), and
    /// returns once that is done. `report` gets every change of the status; only
    /// the first call's is used.
    pub fn keep(&self, source: Option<Source>, report: impl Fn(&ForwardStatus) + Send + 'static) -> Result<ForwardStatus, String> {
        let mut state = self.shared.lock();
        if !state.started {
            if source.is_none() {
                return Ok(state.status.clone());
            }
            let shared = self.shared.clone();
            std::thread::Builder::new()
                .name("port-forwarding".into())
                .spawn(move || run(&shared, report))
                .map_err(|error| format!("Port forwarding could not start: {error}"))?;
            state.started = true;
        }
        state.source = source;
        Ok(self.ask(state))
    }

    /// Checks right now, and returns the result.
    pub fn check(&self) -> ForwardStatus {
        let state = self.shared.lock();
        if state.source.is_none() {
            return state.status.clone();
        }
        self.ask(state)
    }

    fn ask(&self, mut state: MutexGuard<'_, State>) -> ForwardStatus {
        state.asked += 1;
        let ticket = state.asked;
        self.shared.changed.notify_all();
        let (state, _) = self
            .shared
            .changed
            .wait_timeout_while(state, ANSWER_LIMIT, |state| state.done < ticket)
            .unwrap_or_else(PoisonError::into_inner);
        state.status.clone()
    }
}

fn run(shared: &Arc<Shared>, report: impl Fn(&ForwardStatus)) {
    let bell = shared.clone();
    let on_drop: Arc<dyn Fn() + Send + Sync> = Arc::new(move || bell.drop_noticed());
    let mut route: Option<Route<SshLink>> = None;
    let mut pace = Pace::default();
    let mut surroundings = Surroundings { wall: SystemTime::now(), running: Instant::now(), address: local_address() };
    let mut last = Instant::now();
    loop {
        let turn = shared.next_turn(&pace, &mut surroundings, last);
        if route.as_ref().map(|route| &route.source) != turn.source.as_ref() {
            if let Some(previous) = route.take() {
                previous.release();
            }
            pace = Pace::default();
            route = turn.source.map(|source| {
                let link = SshLink::new(source.host.clone(), on_drop.clone());
                Route::new(source, link)
            });
        }
        let status = route.as_mut().map_or_else(ForwardStatus::default, |route| {
            let health = route.check(turn.reason == Reason::Urgent);
            pace.note(turn.reason, health);
            route.status.clone()
        });
        last = Instant::now();
        if let Some(status) = shared.finish(turn.ticket, status) {
            report(&status);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pretend device and shared connection. Every call is logged.
    #[derive(Default)]
    struct Pretend {
        master: Option<u32>,
        next_master: u32,
        away: Option<Refusal>,
        /// The connection is dead, but its master has not noticed.
        frozen: bool,
        ports: Vec<u16>,
        /// Listeners of the master, and of other programs on this Mac.
        listeners: BTreeSet<u16>,
        others: BTreeSet<u16>,
        log: Vec<String>,
    }

    impl Pretend {
        fn with_ports(ports: &[u16]) -> Self {
            Self { next_master: 100, ports: ports.to_vec(), ..Default::default() }
        }

        fn master_dies(&mut self) {
            self.master = None;
            self.listeners.clear();
        }

        fn took(&mut self) -> Vec<String> {
            std::mem::take(&mut self.log)
        }
    }

    impl Link for Pretend {
        fn master(&mut self) -> Option<u32> {
            self.master
        }
        fn open(&mut self) -> Result<u32, Refusal> {
            self.log.push("open".into());
            if let Some(refusal) = self.away {
                return Err(refusal);
            }
            self.next_master += 1;
            self.frozen = false;
            self.master = Some(self.next_master);
            Ok(self.next_master)
        }
        fn mirrored(&mut self, _master: u32) -> BTreeSet<u16> {
            self.listeners.clone()
        }
        fn list(&mut self) -> Listing {
            if self.frozen {
                return Listing::Silent;
            }
            Listing::Ports(RemotePorts { all: self.ports.clone(), eligible: self.ports.clone() })
        }
        fn hang_up(&mut self) {}
        fn reachable(&mut self) -> bool {
            self.log.push("probe".into());
            self.away.is_none()
        }
        fn retire(&mut self) {
            self.log.push("retire".into());
            self.master = None;
        }
        fn forward(&mut self, port: u16) -> bool {
            self.log.push(format!("+{port}"));
            self.listeners.insert(port)
        }
        fn cancel(&mut self, port: u16) {
            self.log.push(format!("-{port}"));
            self.listeners.remove(&port);
        }
        fn answers(&mut self, port: u16) -> bool {
            self.listeners.contains(&port) || self.others.contains(&port)
        }
    }

    fn source() -> Source {
        Source { host: "devbox".into(), skip: vec![22, 5190], min_port: 1024 }
    }

    fn route(link: Pretend) -> Route<Pretend> {
        Route::new(source(), link)
    }

    #[test]
    fn a_healthy_check_only_adds_what_is_new() {
        let mut route = route(Pretend::with_ports(&[22, 80, 3000, 5190]));
        assert_eq!(route.check(true), Health::Up);
        assert_eq!(route.link.took(), ["open", "+3000"]);
        assert_eq!((route.status.master_up, route.status.forwarded.clone()), (true, vec![3000]));
        assert_eq!(route.check(false), Health::Up);
        assert!(route.link.took().is_empty(), "nothing changed, so nothing is touched");
        route.link.ports.push(8080);
        route.check(false);
        assert_eq!(route.link.took(), ["+8080"]);
        assert_eq!(route.status.forwarded, vec![3000, 8080]);
    }

    #[test]
    fn a_replaced_master_gets_every_forward_again() {
        let mut route = route(Pretend::with_ports(&[3000, 8080]));
        route.check(true);
        route.link.took();
        // It idled out, and a tile opened a new one before the next check.
        route.link.master_dies();
        route.link.master = Some(900);
        assert_eq!(route.check(false), Health::Up);
        assert_eq!(route.link.took(), ["+3000", "+8080"]);
        // It died and nobody replaced it.
        route.link.master_dies();
        assert_eq!(route.check(false), Health::Up);
        assert_eq!(route.link.took(), ["open", "+3000", "+8080"]);
        assert_eq!(route.status.forwarded, vec![3000, 8080]);
    }

    #[test]
    fn a_dead_connection_that_still_looks_open_is_replaced() {
        let mut route = route(Pretend::with_ports(&[3000]));
        route.check(true);
        route.link.took();
        route.link.frozen = true;
        assert_eq!(route.check(false), Health::Up);
        // Freed on the old master before the new one binds the same port.
        assert_eq!(route.link.took(), ["probe", "-3000", "retire", "open", "+3000"]);
    }

    #[test]
    fn a_connection_is_kept_while_the_device_itself_is_away() {
        let mut route = route(Pretend::with_ports(&[3000]));
        route.check(true);
        route.link.took();
        route.link.frozen = true;
        route.link.away = Some(Refusal::Unreachable);
        assert_eq!(route.check(false), Health::Down);
        assert_eq!(route.link.took(), ["probe"]);
        assert_eq!((route.status.master_up, route.status.forwarded.is_empty()), (false, true));
        // The same connection came back to life: its forwards never left.
        route.link.frozen = false;
        route.link.away = None;
        assert_eq!(route.check(false), Health::Up);
        assert!(route.link.took().is_empty());
        assert_eq!(route.status.forwarded, vec![3000]);
    }

    #[test]
    fn a_restarting_server_keeps_its_forward_and_a_stopped_one_loses_it() {
        let mut route = route(Pretend::with_ports(&[3000]));
        route.check(true);
        route.link.took();
        route.link.ports.clear();
        route.check(false);
        assert!(route.link.took().is_empty() && route.status.forwarded.is_empty());
        route.link.ports.push(3000);
        route.check(false);
        assert!(route.link.took().is_empty());
        assert_eq!(route.status.forwarded, vec![3000]);
        route.link.ports.clear();
        route.check(false);
        route.check(false);
        assert_eq!(route.link.took(), ["-3000"]);
    }

    #[test]
    fn a_port_another_program_holds_is_left_alone_until_it_is_free() {
        let mut route = route(Pretend::with_ports(&[3000]));
        route.link.others.insert(3000);
        route.check(true);
        assert_eq!(route.link.took(), ["open"]);
        assert_eq!(route.status.forwarded, vec![3000]);
        route.link.others.clear();
        route.check(false);
        assert_eq!(route.link.took(), ["+3000"]);
    }

    #[test]
    fn forwards_of_an_earlier_run_are_taken_over() {
        let mut link = Pretend::with_ports(&[3000]);
        link.master = Some(7);
        link.listeners = BTreeSet::from([22, 3000, 4000]);
        let mut route = route(link);
        route.check(true);
        assert!(route.link.took().is_empty());
        route.check(false);
        assert_eq!(route.link.took(), ["-4000"], "left over, and its server is gone; 22 is never touched");
    }

    #[test]
    fn a_refused_sign_in_is_not_repeated_but_a_connection_the_user_opens_is_used() {
        let mut route = route(Pretend::with_ports(&[3000]));
        route.link.away = Some(Refusal::SignIn);
        assert_eq!(route.check(false), Health::Down);
        assert_eq!(route.check(false), Health::Down);
        assert_eq!(route.link.took(), ["open"]);
        assert_eq!(route.check(true), Health::Down);
        assert_eq!(route.link.took(), ["open"], "asking tries again");
        route.link.master = Some(500);
        assert_eq!(route.check(false), Health::Up);
        assert_eq!(route.link.took(), ["+3000"]);
    }

    #[test]
    fn checks_slow_down_while_the_device_is_away_and_recover_at_once() {
        let mut pace = Pace::default();
        assert_eq!(pace.next_check(), HEALTHY);
        let waits: Vec<u64> = (0..7)
            .map(|_| {
                pace.note(Reason::Due, Health::Down);
                pace.next_check().as_secs()
            })
            .collect();
        assert_eq!(waits, [2, 5, 10, 20, 30, 30, 30]);
        pace.note(Reason::Urgent, Health::Down);
        assert_eq!(pace.next_check(), RETRY[0]);
        pace.note(Reason::Due, Health::Up);
        assert_eq!(pace.next_check(), HEALTHY);
        // The first drop is repaired at once; a connection that keeps dropping is not hammered.
        assert_eq!(pace.after_drop(), Duration::ZERO);
        pace.note(Reason::Dropped, Health::Up);
        pace.note(Reason::Dropped, Health::Up);
        assert_eq!(pace.after_drop(), RETRY[1]);
        pace.note(Reason::Due, Health::Up);
        assert_eq!(pace.after_drop(), Duration::ZERO);
    }

    #[test]
    fn sleep_and_a_new_network_are_noticed() {
        let (wall, running) = (SystemTime::now(), Instant::now());
        let home = Some(IpAddr::from([192, 168, 1, 20]));
        let step = Duration::from_secs(3);
        let mut around = Surroundings { wall, running, address: home };
        assert!(!around.changed(wall + step, running + step, home));
        assert!(around.changed(wall + step * 100, running + step * 2, home), "the wall clock went on without the app");
        assert!(!around.changed(wall + step * 101, running + step * 3, home));
        assert!(!around.changed(wall + step * 102, running + step * 4, None), "offline: nothing to reach yet");
        assert!(around.changed(wall + step * 103, running + step * 5, home));
        assert!(around.changed(wall + step * 104, running + step * 6, Some(IpAddr::from([10, 0, 0, 5]))));
    }
}
