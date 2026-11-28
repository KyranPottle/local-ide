mod access;
mod assets;
pub mod calibration;
mod catalog;
pub mod config;
mod connection;
mod routes;
mod run;
mod run_lock;
mod store;

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::Router;
use axum::middleware::{from_fn, from_fn_with_state};
use inference::{InferenceClient, InferenceError};
use serde_json::Value;
use session_store::{SessionStore, StoreError};
use tokio::net::TcpListener;

use crate::access::AccessPolicy;
use crate::catalog::ModelCatalog;
use crate::config::Config;
use crate::run_lock::RunLock;
use crate::store::Store;

const STORE_FILE: &str = "sessions.sqlite";

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("cannot create the data directory {0}: {1}")]
    DataDir(std::path::PathBuf, std::io::Error),
    #[error("cannot open the session store: {0}")]
    Store(#[from] StoreError),
    #[error("cannot set up the inference client: {0}")]
    Inference(#[from] InferenceError),
    #[error("the HTTP server failed: {0}")]
    Serve(#[from] std::io::Error),
}

struct RunSettings {
    step_limit: u32,
    tool_output_limit: usize,
    tool_timeout: Duration,
    system_rules: Option<String>,
}

struct Engine {
    settings: RunSettings,
    store: Store,
    catalog: ModelCatalog,
    inference: InferenceClient,
    run_lock: Arc<RunLock>,
    // Correction of the token estimate per model id, kept in memory only
    token_scales: Mutex<HashMap<String, f32>>,
    // Last prompt sent to each model. A later prompt reuses the slot only when it extends this list
    prompt_prefixes: Mutex<HashMap<String, Vec<Value>>>,
}

impl Engine {
    fn token_scale(&self, model: &str) -> f32 {
        self.token_scales
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(model)
            .copied()
            .unwrap_or(1.0)
    }

    fn set_token_scale(&self, model: &str, scale: f32) {
        self.token_scales
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(model.to_owned(), scale);
    }

    fn note_prompt(&self, model: &str, messages: &Value) -> bool {
        let Value::Array(next) = messages else {
            return false;
        };
        let mut prefixes = self
            .prompt_prefixes
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let reuse = prefixes
            .get(model)
            .is_some_and(|previous| extends_cached_prompt(previous, next));
        prefixes.insert(model.to_owned(), next.clone());
        reuse
    }
}

fn extends_cached_prompt(previous: &[Value], next: &[Value]) -> bool {
    next.len() > previous.len()
        && next
            .iter()
            .zip(previous)
            .all(|(next, previous)| next == previous)
}

pub async fn serve(
    config: Config,
    listener: TcpListener,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<(), StartError> {
    std::fs::create_dir_all(&config.data_dir)
        .map_err(|error| StartError::DataDir(config.data_dir.clone(), error))?;
    let session_store = SessionStore::open(&config.data_dir.join(STORE_FILE), unix_millis)?;
    let engine = Arc::new(Engine {
        settings: RunSettings {
            step_limit: config.step_limit,
            tool_output_limit: config.tool_output_limit,
            tool_timeout: config.tool_timeout,
            system_rules: config.system_rules,
        },
        store: Store::new(session_store),
        catalog: ModelCatalog::new(config.models),
        inference: InferenceClient::new(config.inference)?,
        run_lock: Arc::default(),
        token_scales: Mutex::default(),
        prompt_prefixes: Mutex::default(),
    });
    let policy = Arc::new(AccessPolicy {
        allowed_peers: config.allowed_peers,
        public_origin: config.public_origin,
    });
    let application = Router::new()
        .merge(routes::router(engine))
        .merge(assets::router(&config.assets_dir))
        .layer(from_fn_with_state(policy, access::enforce))
        .layer(from_fn(access::add_security_headers));
    axum::serve(
        listener,
        application.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await?;
    Ok(())
}

fn unix_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::extends_cached_prompt;

    #[test]
    fn only_a_longer_copy_of_the_same_prefix_extends_the_cache() {
        let previous = [json!("system"), json!("first")];
        let extended = [json!("system"), json!("first"), json!("answer")];
        let fresh = [json!("system"), json!("other")];
        assert!(extends_cached_prompt(&previous, &extended));
        assert!(!extends_cached_prompt(&extended, &previous));
        assert!(!extends_cached_prompt(&previous, &previous));
        assert!(!extends_cached_prompt(&previous, &fresh));
    }
}
