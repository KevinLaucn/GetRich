use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopNotificationDecision {
    ShowNative,
    SkipDuplicate,
    SkipForegroundFocused,
}

/// 与服务端统一通知契约联动：按稳定事件 ID 去重，并在窗口已聚焦且前台展示过时跳过系统原生弹窗，
/// 软件更新事件走独立生命周期通道，不混入服务端业务通知去重。
pub struct DesktopNotificationDeduper {
    capacity: usize,
    seen: HashSet<String>,
    order: VecDeque<String>,
}

impl DesktopNotificationDeduper {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(64),
            seen: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    pub fn deliver(
        &mut self,
        event_id: &str,
        app_focused: bool,
        show: impl FnOnce() -> Result<(), String>,
    ) -> Result<DesktopNotificationDecision, String> {
        if self.seen.contains(event_id) {
            return Ok(DesktopNotificationDecision::SkipDuplicate);
        }
        // A rejected OS request must neither suppress a retry nor evict an
        // already accepted ID. The caller serializes submission and insertion.
        let decision = if app_focused {
            DesktopNotificationDecision::SkipForegroundFocused
        } else {
            show()?;
            DesktopNotificationDecision::ShowNative
        };
        if self.order.len() >= self.capacity
            && let Some(oldest) = self.order.pop_front()
        {
            self.seen.remove(&oldest);
        }
        self.seen.insert(event_id.to_string());
        self.order.push_back(event_id.to_string());
        Ok(decision)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupes_event_ids_and_respects_focus() {
        let mut deduper = DesktopNotificationDeduper::new(64);
        assert_eq!(
            deduper.deliver("evt-1", true, || panic!("foreground")),
            Ok(DesktopNotificationDecision::SkipForegroundFocused)
        );
        assert_eq!(
            deduper.deliver("evt-1", false, || panic!("duplicate")),
            Ok(DesktopNotificationDecision::SkipDuplicate)
        );
        assert_eq!(
            deduper.deliver("evt-2", false, || Ok(())),
            Ok(DesktopNotificationDecision::ShowNative)
        );
    }

    #[test]
    fn rejected_submission_is_retryable_and_does_not_evict_accepted_ids() {
        let mut deduper = DesktopNotificationDeduper::new(64);
        for i in 0..64 {
            deduper.deliver(&i.to_string(), false, || Ok(())).unwrap();
        }
        assert_eq!(
            deduper.deliver("retry", false, || Err("rejected".into())),
            Err("rejected".into())
        );
        assert_eq!(
            deduper.deliver("0", false, || panic!("evicted too early")),
            Ok(DesktopNotificationDecision::SkipDuplicate)
        );
        assert_eq!(
            deduper.deliver("retry", false, || Ok(())),
            Ok(DesktopNotificationDecision::ShowNative)
        );
        assert_eq!(
            deduper.deliver("retry", false, || panic!("duplicate")),
            Ok(DesktopNotificationDecision::SkipDuplicate)
        );
        assert_eq!(
            deduper.deliver("0", false, || Ok(())),
            Ok(DesktopNotificationDecision::ShowNative)
        );
    }
}
