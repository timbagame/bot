//! Everything the bot did, in the order in which the fakes saw it.

use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::sync::lock;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// A Bot API call. `chat` is the lane: calls of one chat have a fixed order.
    Telegram { method: String, params: Value, refused: Option<String> },
    /// A transaction that reached the chain for the first time.
    Transaction(Value),
    /// A call to another service.
    Service { service: String, call: String, request: Value, writes: bool },
    /// A person pressed the button with this callback data.
    Press(String),
    /// Something the bot answered to the harness, such as an internal HTTP endpoint.
    Answer(Value),
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub step: usize,
    pub event: Event,
}

/// The time span of one step, used to describe times in the transcript.
#[derive(Debug, Clone)]
pub struct StepSpan {
    pub title: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

pub struct Recorder {
    entries: Mutex<Vec<Entry>>,
    steps: Mutex<Vec<StepSpan>>,
    raw: Mutex<File>,
    /// Requests that are being answered now.
    in_flight: AtomicI64,
    /// Counts the requests that show that the bot is busy.
    busy: AtomicU64,
    last_change: Mutex<Instant>,
    problems: Mutex<Vec<String>>,
}

pub struct OpenRequest<'a>(&'a Recorder);

impl Drop for OpenRequest<'_> {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(1, Ordering::SeqCst);
        self.0.touch();
    }
}

impl Recorder {
    pub fn create(raw: &Path) -> Result<Self> {
        Ok(Self {
            entries: Mutex::new(Vec::new()),
            steps: Mutex::new(Vec::new()),
            raw: Mutex::new(File::create(raw).with_context(|| format!("create {}", raw.display()))?),
            in_flight: AtomicI64::new(0),
            busy: AtomicU64::new(0),
            last_change: Mutex::new(Instant::now()),
            problems: Mutex::new(Vec::new()),
        })
    }

    pub fn start_step(&self, title: &str, now_ms: u64) {
        let mut steps = lock(&self.steps);
        if let Some(last) = steps.last_mut() {
            last.end_ms = now_ms;
        }
        steps.push(StepSpan { title: title.to_owned(), start_ms: now_ms, end_ms: now_ms });
        drop(steps);
        self.debug(now_ms, "step", &json!(title));
    }

    pub fn finish(&self, now_ms: u64) {
        if let Some(last) = lock(&self.steps).last_mut() {
            last.end_ms = now_ms;
        }
    }

    pub fn steps(&self) -> Vec<StepSpan> {
        lock(&self.steps).clone()
    }

    pub fn entries(&self) -> Vec<Entry> {
        lock(&self.entries).clone()
    }

    pub fn add(&self, event: Event) {
        let step = lock(&self.steps).len().saturating_sub(1);
        lock(&self.entries).push(Entry { step, event });
    }

    /// Writes one line to the raw log. Nothing compares this file; it helps to find a cause.
    pub fn debug(&self, now_ms: u64, kind: &str, value: &Value) {
        let line = json!({ "ms": now_ms.saturating_sub(crate::clock::START_MS), "kind": kind, "value": value });
        // The raw log is a help for people. A full disk must not change the recording.
        let _ = writeln!(lock(&self.raw), "{line}");
    }

    /// A request that the fakes do not know. The run fails, because the recording would be wrong.
    pub fn problem(&self, text: impl Into<String>) {
        let text = text.into();
        let mut problems = lock(&self.problems);
        if !problems.contains(&text) {
            problems.push(text);
        }
    }

    pub fn problems(&self) -> Vec<String> {
        lock(&self.problems).clone()
    }

    /// Something happened that is no request yet, such as a new connection.
    pub fn touch(&self) {
        *lock(&self.last_change) = Instant::now();
    }

    /// Counts a request as open until the returned value is gone. The bot can die before the answer.
    pub fn begin(&self, counts: bool) -> OpenRequest<'_> {
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        if counts {
            self.busy.fetch_add(1, Ordering::SeqCst);
        }
        self.touch();
        OpenRequest(self)
    }

    pub fn busy(&self) -> u64 {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn open_requests(&self) -> i64 {
        self.in_flight.load(Ordering::SeqCst)
    }

    /// True when no request is open and nothing happened for this long.
    pub fn is_quiet(&self, quiet: Duration) -> bool {
        self.open_requests() == 0 && lock(&self.last_change).elapsed() >= quiet
    }
}
