use getrich_core::chat::ChatCoreError;

#[derive(Clone, Copy, Debug)]
pub enum ZernioReadError {
    Http(u16),
    Unavailable,
}

#[derive(Debug)]
pub enum ZernioSendError {
    WindowClosed,
    NotSent(u16),
    Uncertain,
}

impl From<ZernioReadError> for ChatCoreError {
    fn from(err: ZernioReadError) -> Self {
        match err {
            ZernioReadError::Http(401 | 403) => Self::Unauthorized,
            ZernioReadError::Http(404) => Self::InvalidTarget,
            ZernioReadError::Http(429) => Self::RateLimited,
            ZernioReadError::Http(_) | ZernioReadError::Unavailable => Self::UpstreamUnavailable,
        }
    }
}

impl From<ZernioSendError> for ChatCoreError {
    fn from(err: ZernioSendError) -> Self {
        match err {
            ZernioSendError::WindowClosed => Self::ReplyWindowClosed,
            ZernioSendError::NotSent(401 | 403) => Self::Unauthorized,
            ZernioSendError::NotSent(404) => Self::InvalidTarget,
            ZernioSendError::NotSent(429) => Self::RateLimited,
            ZernioSendError::NotSent(409) => Self::Conflict("inbox_reply_conflict"),
            ZernioSendError::NotSent(status) => Self::Refused {
                status,
                detail: None,
            },
            ZernioSendError::Uncertain => Self::UncertainDelivery,
        }
    }
}
