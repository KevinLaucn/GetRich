use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use crate::error::AgentError;
use crate::provider::AiProvider;

#[derive(Clone, Default)]
pub struct ProviderRegistry {
    providers: Arc<RwLock<HashMap<String, Arc<dyn AiProvider>>>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, provider: Arc<dyn AiProvider>) {
        let mut guard = self.providers.write().expect("provider registry lock");
        guard.insert(provider.id().to_string(), provider);
    }

    pub fn get(&self, provider_id: &str) -> Result<Arc<dyn AiProvider>, AgentError> {
        let guard = self.providers.read().expect("provider registry lock");
        guard
            .get(provider_id)
            .cloned()
            .ok_or_else(|| AgentError::ProviderNotFound(provider_id.to_string()))
    }

    pub fn list(&self) -> Vec<Arc<dyn AiProvider>> {
        let guard = self.providers.read().expect("provider registry lock");
        guard.values().cloned().collect()
    }
}
