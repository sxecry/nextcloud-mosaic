//! Generation scheduler. Acceptor threads never decode anything themselves: they answer cache hits
//! immediately and hand misses over to the worker lanes together with a callback.

use crate::cache::{CacheKey, RamCache};
use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

pub type Bytes = Arc<Vec<u8>>;
pub type Waiter = Box<dyn FnOnce(Option<Bytes>) + Send>;
type Work = Box<dyn FnOnce() -> Option<Vec<u8>> + Send>;

const MAX_LOW_QUEUE: usize = 512;
const FAILURE_TTL: Duration = Duration::from_secs(300);
const MAX_FAILURES: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Priority {
    /// Somebody is waiting for the result.
    High,
    /// Prewarm / lookahead.
    Low,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    Image,
    Video,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct QueueState {
    high: VecDeque<CacheKey>,
    low: VecDeque<CacheKey>,
    low_running: usize,
}

struct Queue {
    state: Mutex<QueueState>,
    cvar: Condvar,
    /// Low priority jobs may never occupy every worker of the lane.
    max_low: usize,
}

impl Queue {
    fn new(workers: usize) -> Self {
        Self {
            state: Mutex::new(QueueState::default()),
            cvar: Condvar::new(),
            max_low: (workers / 2).max(1),
        }
    }

    fn pop(&self) -> (CacheKey, Priority) {
        let mut st = lock(&self.state);
        loop {
            if let Some(key) = st.high.pop_front() {
                return (key, Priority::High);
            }
            if st.low_running < self.max_low {
                if let Some(key) = st.low.pop_front() {
                    st.low_running += 1;
                    return (key, Priority::Low);
                }
            }
            st = self.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn low_done(&self) {
        lock(&self.state).low_running -= 1;
        self.cvar.notify_one();
    }

    /// Returns the stale low priority key that had to make room, if any.
    fn push(&self, key: CacheKey, prio: Priority) -> Option<CacheKey> {
        let mut st = lock(&self.state);
        let mut dropped = None;
        match prio {
            Priority::High => st.high.push_back(key),
            Priority::Low => {
                if st.low.len() >= MAX_LOW_QUEUE {
                    dropped = st.low.pop_front();
                }
                st.low.push_back(key);
            }
        }
        drop(st);
        self.cvar.notify_one();
        dropped
    }
}

struct Entry {
    /// `None` once a worker has started it.
    work: Option<Work>,
    high: bool,
    waiters: Vec<Waiter>,
}

pub struct Scheduler {
    cache: Arc<RamCache>,
    pending: Mutex<HashMap<CacheKey, Entry>>,
    failed: Mutex<HashMap<CacheKey, Instant>>,
    image: Queue,
    video: Queue,
}

impl Scheduler {
    pub fn start(cache: Arc<RamCache>, image_workers: usize, video_workers: usize) -> Arc<Self> {
        let s = Arc::new(Self {
            cache,
            pending: Mutex::new(HashMap::new()),
            failed: Mutex::new(HashMap::new()),
            image: Queue::new(image_workers),
            video: Queue::new(video_workers),
        });
        for (lane, n) in [(Lane::Image, image_workers), (Lane::Video, video_workers)] {
            for _ in 0..n {
                let s = s.clone();
                thread::spawn(move || loop {
                    let (key, prio) = s.queue(lane).pop();
                    s.run(key);
                    if prio == Priority::Low {
                        s.queue(lane).low_done();
                    }
                });
            }
        }
        s
    }

    fn queue(&self, lane: Lane) -> &Queue {
        match lane {
            Lane::Image => &self.image,
            Lane::Video => &self.video,
        }
    }

    fn recently_failed(&self, key: CacheKey) -> bool {
        let mut failed = lock(&self.failed);
        match failed.get(&key) {
            Some(at) if at.elapsed() < FAILURE_TTL => true,
            Some(_) => {
                failed.remove(&key);
                false
            }
            None => false,
        }
    }

    fn remember_failure(&self, key: CacheKey) {
        let mut failed = lock(&self.failed);
        if failed.len() >= MAX_FAILURES {
            failed.clear();
        }
        failed.insert(key, Instant::now());
    }

    /// `Some(result)` if the answer is already known (cached, or known to be impossible).
    pub fn lookup(&self, key: CacheKey) -> Option<Option<Bytes>> {
        if let Some(hit) = self.cache.get(key) {
            return Some(Some(hit));
        }
        self.recently_failed(key).then_some(None)
    }

    /// Queues `work` unless the same key is already pending; then only the waiter is attached and,
    /// if necessary, the queued job is promoted to high priority.
    pub fn submit<F>(&self, key: CacheKey, lane: Lane, prio: Priority, waiter: Option<Waiter>, work: F)
    where
        F: FnOnce() -> Option<Vec<u8>> + Send + 'static,
    {
        let high = prio == Priority::High;
        let mut pending = lock(&self.pending);
        if let Some(entry) = pending.get_mut(&key) {
            entry.waiters.extend(waiter);
            if high && !entry.high {
                entry.high = true;
                if entry.work.is_some() {
                    self.queue(lane).push(key, Priority::High);
                }
            }
            return;
        }
        pending.insert(
            key,
            Entry {
                work: Some(Box::new(work)),
                high,
                waiters: waiter.into_iter().collect(),
            },
        );
        if let Some(old) = self.queue(lane).push(key, prio) {
            let stale = pending
                .get(&old)
                .is_some_and(|e| !e.high && e.work.is_some() && e.waiters.is_empty());
            if stale {
                pending.remove(&old);
            }
        }
    }

    fn run(&self, key: CacheKey) {
        // Already started or finished through the other queue
        let Some(work) = lock(&self.pending).get_mut(&key).and_then(|e| e.work.take()) else {
            return;
        };
        let result = self.cache.get(key).or_else(|| {
            // Decoders run on untrusted files: a panic must not take the worker or the daemon down.
            let bytes = catch_unwind(AssertUnwindSafe(work)).unwrap_or(None).map(Arc::new);
            match &bytes {
                Some(b) => self.cache.insert(key, b.clone()),
                None => self.remember_failure(key),
            }
            bytes
        });
        let waiters = lock(&self.pending).remove(&key).map(|e| e.waiters).unwrap_or_default();
        for waiter in waiters {
            let result = result.clone();
            let _ = catch_unwind(AssertUnwindSafe(move || waiter(result)));
        }
    }
}

/// Byte budget shared by all in-process decodes, so parallel large images cannot exhaust memory.
pub struct Budget {
    pub max: usize,
    used: Mutex<usize>,
    cvar: Condvar,
}

pub struct BudgetGuard<'a> {
    budget: &'a Budget,
    bytes: usize,
}

impl Budget {
    pub fn new(max: usize) -> Self {
        Self {
            max,
            used: Mutex::new(0),
            cvar: Condvar::new(),
        }
    }

    /// Blocks until `bytes` fit. `None` if they never can.
    pub fn acquire(&self, bytes: usize) -> Option<BudgetGuard<'_>> {
        if bytes > self.max {
            return None;
        }
        let mut used = lock(&self.used);
        while *used + bytes > self.max {
            used = self.cvar.wait(used).unwrap_or_else(|e| e.into_inner());
        }
        *used += bytes;
        Some(BudgetGuard { budget: self, bytes })
    }
}

impl Drop for BudgetGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.budget.used) -= self.bytes;
        self.budget.cvar.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    const WAIT: Duration = Duration::from_secs(5);

    fn sched(workers: usize) -> Arc<Scheduler> {
        Scheduler::start(Arc::new(RamCache::new(1 << 20)), workers, 1)
    }

    fn waiter(tx: &mpsc::Sender<(u64, Option<Bytes>)>, id: u64) -> Option<Waiter> {
        let tx = tx.clone();
        Some(Box::new(move |r| tx.send((id, r)).unwrap()))
    }

    #[test]
    fn concurrent_requests_share_one_job() {
        let s = sched(4);
        let runs = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel();
        for id in 0..10 {
            let runs = runs.clone();
            s.submit((1, 0, 0), Lane::Image, Priority::High, waiter(&tx, id), move || {
                runs.fetch_add(1, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(50));
                Some(vec![7])
            });
        }
        for _ in 0..10 {
            assert_eq!(*rx.recv_timeout(WAIT).unwrap().1.unwrap(), vec![7]);
        }
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert!(matches!(s.lookup((1, 0, 0)), Some(Some(_))));
    }

    #[test]
    fn panicking_job_is_reported_and_remembered() {
        let s = sched(1);
        let (tx, rx) = mpsc::channel();
        s.submit((1, 0, 0), Lane::Image, Priority::High, waiter(&tx, 1), || panic!("bad file"));
        assert!(rx.recv_timeout(WAIT).unwrap().1.is_none());
        assert!(matches!(s.lookup((1, 0, 0)), Some(None)));
        s.submit((2, 0, 0), Lane::Image, Priority::High, waiter(&tx, 2), || Some(vec![1]));
        assert!(rx.recv_timeout(WAIT).unwrap().1.is_some());
    }

    #[test]
    fn requested_item_overtakes_queued_prewarm() {
        let s = sched(1);
        let (tx, rx) = mpsc::channel();
        let slow = || {
            thread::sleep(Duration::from_millis(30));
            Some(vec![1])
        };
        for id in 0..6 {
            s.submit((id, 0, 0), Lane::Image, Priority::Low, waiter(&tx, id), slow);
        }
        s.submit((5, 0, 0), Lane::Image, Priority::High, None, slow);
        let order: Vec<u64> = (0..6).map(|_| rx.recv_timeout(WAIT).unwrap().0).collect();
        assert!(order.iter().position(|&id| id == 5).unwrap() <= 1, "{order:?}");
    }

    #[test]
    fn budget_rejects_impossible_and_releases() {
        let b = Budget::new(10);
        assert!(b.acquire(11).is_none());
        drop(b.acquire(10));
        assert!(b.acquire(10).is_some());
    }
}
