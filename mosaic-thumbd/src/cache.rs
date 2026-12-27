use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex};

pub type CacheKey = (u64, i64, u32); // (file_id, mtime, variant_width: 0 = grid thumb)

struct CacheInner {
    map: HashMap<CacheKey, Arc<Vec<u8>>>,
    order: VecDeque<CacheKey>,
    total_bytes: usize,
    max_bytes: usize,
}

pub struct RamCache {
    inner: Mutex<CacheInner>,
}

impl RamCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(CacheInner {
                map: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
                max_bytes,
            }),
        }
    }

    pub fn get(&self, key: CacheKey) -> Option<Arc<Vec<u8>>> {
        let guard = self.inner.lock().ok()?;
        guard.map.get(&key).cloned()
    }

    pub fn insert(&self, key: CacheKey, value: Arc<Vec<u8>>) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.max_bytes == 0 {
                return;
            }
            let val_len = value.len();
            if val_len > guard.max_bytes || guard.map.contains_key(&key) {
                return;
            }
            while guard.total_bytes + val_len > guard.max_bytes {
                if let Some(old_key) = guard.order.pop_front() {
                    if let Some(old_val) = guard.map.remove(&old_key) {
                        guard.total_bytes = guard.total_bytes.saturating_sub(old_val.len());
                    }
                } else {
                    break;
                }
            }
            guard.total_bytes += val_len;
            guard.map.insert(key, value);
            guard.order.push_back(key);
        }
    }

    pub fn stats(&self) -> (usize, usize) {
        if let Ok(guard) = self.inner.lock() {
            (guard.map.len(), guard.total_bytes)
        } else {
            (0, 0)
        }
    }
}

type FlightSlot = Arc<(Mutex<Option<Option<Arc<Vec<u8>>>>>, Condvar)>;

pub struct Singleflight {
    map: Mutex<HashMap<CacheKey, FlightSlot>>,
}

impl Singleflight {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    /// Deduplicates concurrent image decodes for the same (file_id, mtime, variant).
    pub fn run<F>(&self, key: CacheKey, work: F) -> Option<Arc<Vec<u8>>>
    where
        F: FnOnce() -> Option<Arc<Vec<u8>>>,
    {
        let (slot, is_leader) = {
            let mut guard = self.map.lock().unwrap();
            if let Some(existing) = guard.get(&key) {
                (existing.clone(), false)
            } else {
                let s = Arc::new((Mutex::new(None), Condvar::new()));
                guard.insert(key, s.clone());
                (s, true)
            }
        };

        if !is_leader {
            let (lock, cvar) = &*slot;
            let mut res = lock.lock().unwrap();
            while res.is_none() {
                res = cvar.wait(res).unwrap();
            }
            return res.clone().unwrap_or(None);
        }

        let result = work();

        {
            let (lock, cvar) = &*slot;
            let mut res = lock.lock().unwrap();
            *res = Some(result.clone());
            cvar.notify_all();
        }
        if let Ok(mut guard) = self.map.lock() {
            guard.remove(&key);
        }

        result
    }
}
