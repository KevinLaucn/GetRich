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

    pub fn evaluate(&mut self, event_id: &str, app_focused: bool) -> DesktopNotificationDecision {
        if self.seen.contains(event_id) {
            return DesktopNotificationDecision::SkipDuplicate;
        }
        if self.order.len() >= self.capacity
            && let Some(oldest) = self.order.pop_front()
        {
            self.seen.remove(&oldest);
        }
        self.seen.insert(event_id.to_string());
        self.order.push_back(event_id.to_string());
        if app_focused {
            DesktopNotificationDecision::SkipForegroundFocused
        } else {
            DesktopNotificationDecision::ShowNative
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupes_event_ids_and_respects_focus() {
        let mut deduper = DesktopNotificationDeduper::new(64);
        assert_eq!(
            deduper.evaluate("evt-1", true),
            DesktopNotificationDecision::SkipForegroundFocused
        );
        assert_eq!(
            deduper.evaluate("evt-1", false),
            DesktopNotificationDecision::SkipDuplicate
        );
        assert_eq!(
            deduper.evaluate("evt-2", false),
            DesktopNotificationDecision::ShowNative
        );
    }
}
