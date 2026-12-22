//! Accounts that Telegram uses for many people at once.

/// Anonymous administrators of a group, people who write as a channel, and the posts of a linked
/// channel.
const SHARED_ACCOUNTS: [u64; 3] = [1_087_968_824, 136_817_688, 777_000];

/// Such an account is nobody in particular, so it has no wallet and nobody can pay or invite it.
pub fn is_shared_account(id: u64) -> bool {
    SHARED_ACCOUNTS.contains(&id)
}
