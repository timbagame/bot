//! The time that the bot and the fakes see.
//!
//! Time stands still while anybody works. When the bot only waits for timers, the harness moves the
//! clock to the end of the shortest wait. So a timer of 3 seconds ends after exactly 3 seconds, and
//! how fast the machine is does not show in a recording.

use std::fs::{File, OpenOptions};
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result};

/// 2027-01-15T12:00:00Z. Every scenario starts at this time.
pub const START_MS: u64 = 1_800_014_400_000;
const NANOS_PER_MS: u64 = 1_000_000;
/// Steps start at multiples of this, plus `STEP_OFFSET`. The bot likes timers of whole seconds, and the
/// JavaScript engine sometimes needs some milliseconds for itself. The odd times keep both away from the
/// start of a step: timers that began with the bot, and timers that began in an earlier step.
const STEP: Duration = Duration::from_millis(10_007);
const STEP_OFFSET: Duration = Duration::from_millis(250);

// The layout of `struct shared_clock` in clock.c.
const NOW_AT: u64 = 8;
const DEADLINES_AT: u64 = 32;
const SLOTS: usize = 256;

pub struct Clock {
    file: File,
    /// Nanoseconds since the start of the scenario.
    now: AtomicU64,
}

impl Clock {
    /// Creates the file that the bot and the harness share.
    pub fn create(path: &Path) -> Result<Self> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(path)
            .with_context(|| format!("create {}", path.display()))?;
        // The bot can run as another user in its container, and it has to write its waits.
        file.set_permissions(std::fs::Permissions::from_mode(0o666))?;
        file.write_all_at(&(START_MS * NANOS_PER_MS).to_le_bytes(), 0)?;
        file.set_len(DEADLINES_AT + 8 * SLOTS as u64)?;
        Ok(Self { file, now: AtomicU64::new(0) })
    }

    /// Bot time since the start of the scenario.
    pub fn passed(&self) -> Duration {
        Duration::from_nanos(self.now.load(Ordering::SeqCst))
    }

    pub fn now_ms(&self) -> u64 {
        START_MS + self.now.load(Ordering::SeqCst) / NANOS_PER_MS
    }

    pub fn now_secs(&self) -> u64 {
        self.now_ms() / 1000
    }

    /// Moves the clock to this time since the start. It never goes back.
    pub fn move_to(&self, time: Duration) -> Result<()> {
        let nanos = u64::try_from(time.as_nanos())?;
        let now = self.now.fetch_max(nanos, Ordering::SeqCst).max(nanos);
        Ok(self.file.write_all_at(&now.to_le_bytes(), NOW_AT)?)
    }

    /// The time when the shortest wait of the bot ends.
    pub fn next_deadline(&self) -> Result<Option<Duration>> {
        let mut bytes = [0; 8 * SLOTS];
        self.file.read_exact_at(&mut bytes, DEADLINES_AT)?;
        let deadlines = bytes.chunks_exact(8).filter_map(|slot| slot.try_into().ok()).map(u64::from_le_bytes);
        Ok(deadlines.filter(|nanos| *nanos > 0).min().map(Duration::from_nanos))
    }

    /// Forgets the waits of a bot that does not run any more.
    pub fn clear_deadlines(&self) -> Result<()> {
        Ok(self.file.write_all_at(&[0; 8 * SLOTS], DEADLINES_AT)?)
    }

    /// When the next step can start.
    pub fn next_step(&self) -> Duration {
        let begun = self.passed().saturating_sub(STEP_OFFSET).as_millis() / STEP.as_millis() + 1;
        STEP * u32::try_from(begun).unwrap_or(u32::MAX) + STEP_OFFSET
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_clock_moves_forward_only_when_told() {
        let path = std::env::temp_dir().join(format!("parity-clock-{}", std::process::id()));
        let clock = Clock::create(&path).unwrap();
        assert_eq!((clock.now_ms(), clock.next_step()), (START_MS, Duration::from_millis(10_257)));
        clock.move_to(Duration::from_millis(10_257)).unwrap();
        clock.move_to(Duration::from_secs(3)).unwrap();
        assert_eq!((clock.now_ms(), clock.next_step()), (START_MS + 10_257, Duration::from_millis(20_264)));
        assert_eq!(clock.next_deadline().unwrap(), None);
        for (slot, nanos) in [(3, 7_u64), (9, 5)] {
            clock.file.write_all_at(&nanos.to_le_bytes(), DEADLINES_AT + 8 * slot).unwrap();
        }
        assert_eq!(clock.next_deadline().unwrap(), Some(Duration::from_nanos(5)));
        clock.clear_deadlines().unwrap();
        assert_eq!(clock.next_deadline().unwrap(), None);
        std::fs::remove_file(path).unwrap();
    }
}
