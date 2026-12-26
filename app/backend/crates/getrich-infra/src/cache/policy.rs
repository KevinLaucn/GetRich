use rand::Rng;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CachePolicyId {
    MailUnreadCount,
    MailTotalCount,
    MailSidebarCounts,
    MailInboxFirstPage,
    MailThreadFirstPage,
    MailDraftSummary,
    ChatConnectionList,
    ChatInboxFirstPage,
    ChatMessagesFirstPage,
}

#[derive(Debug, Clone, Copy)]
pub struct CachePolicy {
    pub id: CachePolicyId,
    pub domain: &'static str,
    pub ttl: Duration,
    pub jitter_pct: u8,
}

impl CachePolicy {
    pub fn resolve(id: CachePolicyId) -> Self {
        match id {
            CachePolicyId::MailUnreadCount => Self {
                id,
                domain: "mail_counts",
                ttl: Duration::from_secs(10),
                jitter_pct: 20,
            },
            CachePolicyId::MailTotalCount => Self {
                id,
                domain: "mail_counts",
                ttl: Duration::from_secs(30),
                jitter_pct: 15,
            },
            CachePolicyId::MailSidebarCounts => Self {
                id,
                domain: "mail_counts",
                ttl: Duration::from_secs(20),
                jitter_pct: 15,
            },
            CachePolicyId::MailInboxFirstPage => Self {
                id,
                domain: "mail_inbox",
                ttl: Duration::from_secs(45),
                jitter_pct: 15,
            },
            CachePolicyId::MailThreadFirstPage => Self {
                id,
                domain: "mail_thread",
                ttl: Duration::from_secs(120),
                jitter_pct: 15,
            },
            // A provider list must prove the immutable Gmail message ID
            // before looking up this entry. Never cache draft text or revision.
            CachePolicyId::MailDraftSummary => Self {
                id,
                domain: "mail_draft_summary",
                ttl: Duration::from_secs(300),
                jitter_pct: 10,
            },
            CachePolicyId::ChatConnectionList => Self {
                id,
                domain: "chat_connections",
                ttl: Duration::from_secs(30),
                jitter_pct: 10,
            },
            CachePolicyId::ChatInboxFirstPage => Self {
                id,
                domain: "chat_inbox",
                ttl: Duration::from_secs(20),
                jitter_pct: 15,
            },
            CachePolicyId::ChatMessagesFirstPage => Self {
                id,
                domain: "chat_messages",
                ttl: Duration::from_secs(30),
                jitter_pct: 15,
            },
        }
    }

    pub fn ttl_with_jitter(&self) -> Duration {
        if self.jitter_pct == 0 {
            return self.ttl;
        }
        let base_ms = self.ttl.as_millis() as u64;
        let span = (base_ms * u64::from(self.jitter_pct)) / 100;
        if span == 0 {
            return self.ttl;
        }
        let offset = rand::rng().random_range(0..=span);
        Duration::from_millis(base_ms + offset)
    }
}
