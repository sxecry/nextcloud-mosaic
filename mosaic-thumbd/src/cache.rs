use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

pub type CacheKey = (u64, i64, u32); // (file_id, mtime, variant_width: 0 = grid thumb)

struct LruPool {
    map: HashMap<CacheKey, (Arc<Vec<u8>>, u64)>,
    order: VecDeque<(CacheKey, u64)>,
    gen: u64,
    total_bytes: usize,
    max_bytes: usize,
}

impl LruPool {
    fn new(max_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            gen: 0,
            total_bytes: 0,
            max_bytes,
        }
    }

    fn compact(&mut self) {
        let mut new_order = VecDeque::with_capacity(self.map.len());
        while let Some((k, g)) = self.order.pop_front() {
            if let Some((_, cur_g)) = self.map.get(&k) {
                if *cur_g == g {
                    new_order.push_back((k, g));
                }
            }
        }
        self.order = new_order;
    }

    fn get(&mut self, key: CacheKey) -> Option<Arc<Vec<u8>>> {
        let (val, new_gen) = {
            let entry = self.map.get_mut(&key)?;
            self.gen = self.gen.wrapping_add(1);
            entry.1 = self.gen;
            (entry.0.clone(), entry.1)
        };
        self.order.push_back((key, new_gen));
        if self.order.len() > self.map.len().saturating_mul(4).saturating_add(1024) {
            self.compact();
        }
        Some(val)
    }

    fn insert(&mut self, key: CacheKey, value: Arc<Vec<u8>>) {
        if self.max_bytes == 0 {
            return;
        }
        let val_len = value.len();
        if val_len > self.max_bytes {
            return;
        }
        if let Some((old_val, _)) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_val.len());
        }
        while self.total_bytes.saturating_add(val_len) > self.max_bytes {
            match self.order.pop_front() {
                Some((old_key, old_gen)) => {
                    let is_current = self
                        .map
                        .get(&old_key)
                        .map(|(_, cur_g)| *cur_g == old_gen)
                        .unwrap_or(false);
                    if is_current {
                        if let Some((old_val, _)) = self.map.remove(&old_key) {
                            self.total_bytes = self.total_bytes.saturating_sub(old_val.len());
                        }
                    }
                }
                None => break,
            }
        }
        self.gen = self.gen.wrapping_add(1);
        let g = self.gen;
        self.total_bytes = self.total_bytes.saturating_add(val_len);
        self.map.insert(key, (value, g));
        self.order.push_back((key, g));
    }

    fn stats(&self) -> (usize, usize) {
        (self.map.len(), self.total_bytes)
    }
}

pub struct RamCache {
    thumb_pool: Mutex<LruPool>,
    view_pool: Mutex<LruPool>,
}

impl RamCache {
    pub fn new(max_bytes: usize) -> Self {
        let thumb_bytes = (max_bytes.saturating_mul(3)) / 4;
        let view_bytes = max_bytes.saturating_sub(thumb_bytes);
        Self {
            thumb_pool: Mutex::new(LruPool::new(thumb_bytes)),
            view_pool: Mutex::new(LruPool::new(view_bytes)),
        }
    }

    fn pool(&self, key: CacheKey) -> &Mutex<LruPool> {
        if key.2 == 0 {
            &self.thumb_pool
        } else {
            &self.view_pool
        }
    }

    pub fn get(&self, key: CacheKey) -> Option<Arc<Vec<u8>>> {
        let mut guard = self.pool(key).lock().ok()?;
        guard.get(key)
    }

    pub fn insert(&self, key: CacheKey, value: Arc<Vec<u8>>) {
        if let Ok(mut guard) = self.pool(key).lock() {
            guard.insert(key, value);
        }
    }

    pub fn stats(&self) -> (usize, usize) {
        let (tc, tb) = self.thumb_pool.lock().map(|g| g.stats()).unwrap_or((0, 0));
        let (vc, vb) = self.view_pool.lock().map(|g| g.stats()).unwrap_or((0, 0));
        (tc + vc, tb + vb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn val(n: usize) -> Arc<Vec<u8>> {
        Arc::new(vec![0; n])
    }

    #[test]
    fn evicts_least_recently_used_first() {
        let mut p = LruPool::new(30);
        for id in 1..=3 {
            p.insert((id, 0, 0), val(10));
        }
        assert!(p.get((1, 0, 0)).is_some());
        p.insert((4, 0, 0), val(10));
        assert!(p.get((2, 0, 0)).is_none());
        assert!(p.get((1, 0, 0)).is_some());
        assert_eq!(p.stats(), (3, 30));
    }

    #[test]
    fn replacing_and_compacting_keeps_the_byte_count() {
        let mut p = LruPool::new(100);
        p.insert((1, 0, 0), val(10));
        p.insert((1, 0, 0), val(20));
        for _ in 0..5000 {
            p.get((1, 0, 0));
        }
        assert!(p.order.len() <= 1030);
        assert_eq!(p.stats(), (1, 20));
    }
}
