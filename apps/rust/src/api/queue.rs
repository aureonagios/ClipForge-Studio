//! A concurrency-limited job queue — a port of `apps/api/src/queue/index.ts`.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use super::logger;

type Task = Pin<Box<dyn Future<Output = ()> + Send>>;

#[derive(Default)]
struct QueueState {
    pending: VecDeque<(String, Task)>,
    running: usize,
}

/// A simple concurrency-limited job queue.
pub struct JobQueue {
    limit: AtomicUsize,
    state: Mutex<QueueState>,
}

impl JobQueue {
    pub fn new(concurrency: usize) -> Arc<JobQueue> {
        let queue = Arc::new(JobQueue {
            limit: AtomicUsize::new(concurrency.max(1)),
            state: Mutex::new(QueueState::default()),
        });
        let pump = queue.clone();
        tokio::spawn(async move { pump.run().await });
        queue
    }

    pub fn set_concurrency(&self, n: usize) {
        self.limit.store(n.max(1), Ordering::Relaxed);
    }

    pub fn enqueue<F>(&self, id: &str, task: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        if let Ok(mut state) = self.state.lock() {
            state.pending.push_back((id.to_string(), Box::pin(task)));
        }
    }

    /// The queue's counters — `{ pending, running, limit }`.
    pub fn stats(&self) -> serde_json::Value {
        let (pending, running) = match self.state.lock() {
            Ok(state) => (state.pending.len(), state.running),
            Err(_) => (0, 0),
        };
        serde_json::json!({
            "pending": pending,
            "running": running,
            "limit": self.limit.load(Ordering::Relaxed),
        })
    }

    async fn run(self: Arc<Self>) {
        loop {
            let next = {
                let mut state = match self.state.lock() {
                    Ok(state) => state,
                    Err(_) => return,
                };
                if state.running < self.limit.load(Ordering::Relaxed) {
                    match state.pending.pop_front() {
                        Some(task) => {
                            state.running += 1;
                            Some(task)
                        }
                        None => None,
                    }
                } else {
                    None
                }
            };

            match next {
                Some((id, task)) => {
                    let queue = self.clone();
                    tokio::spawn(async move {
                        task.await;
                        if let Ok(mut state) = queue.state.lock() {
                            state.running = state.running.saturating_sub(1);
                        }
                        logger::debug("queue", &format!("task {id} finished"));
                    });
                }
                None => tokio::time::sleep(std::time::Duration::from_millis(25)).await,
            }
        }
    }
}
