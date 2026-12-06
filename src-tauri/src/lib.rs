pub mod accounts;
pub mod bus;
pub mod commands;
pub mod core;
pub mod data_engine;
pub mod execution;
pub mod logging;
pub mod market;
pub mod net;
pub mod portable;
pub mod store;
pub mod vault;
pub mod venues;

#[cfg(test)]
mod core_props;

use std::sync::Arc;
use std::time::Duration;

use bus::EventBus;
use market::catalog::MarketCatalog;
use market::sync::SyncManager;
use portable::PortablePaths;
use store::orders::OrderStore;

pub struct AppState {
    pub paths: PortablePaths,
    pub bus: EventBus,
    pub db: Arc<data_engine::DataEngine>,
    pub vault: Arc<vault::VaultHandle>,
    pub sync: Arc<SyncManager>,
    pub catalog: Arc<MarketCatalog>,
    pub streams: Arc<data_engine::realtime::RealtimeEngine>,
    /// Order records + fills (memory cache + SQLite `order_history`
    /// for terminal orders; the exchange is the source of truth).
    pub orders: Arc<OrderStore>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Route every panic to ./data/logs/crash.log (portable dir),
    // so failures during init or in setup() are never silent.
    portable::install_panic_hook();
    // Install `ring` as the process-wide rustls CryptoProvider before any
    // HTTP (reqwest) or WS (tokio-rustls) client is built.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let paths = PortablePaths::resolve();
    paths.ensure_dirs().expect("create ./data");
    logging::init(&paths.log_dir);
    let db = Arc::new(data_engine::DataEngine::open(paths.clone()).expect("open gendan.db"));
    let vault = Arc::new(vault::VaultHandle::open(&paths));
    if let Some(err) = vault.init_error() {
        eprintln!("[vault] running with vault unavailable: {err}");
    }
    let bus = EventBus::new(4096);
    let sync = Arc::new(SyncManager::new());
    let catalog = Arc::new(MarketCatalog::with_db(bus.clone(), db.clone()));
    let streams = Arc::new(data_engine::realtime::RealtimeEngine::new(
        bus.clone(),
        catalog.clone(),
        Some(sync.clone()),
    ));
    let orders = Arc::new(OrderStore::with_runtime(db.clone(), bus.clone()));
    let state = Arc::new(AppState {
        paths,
        bus,
        db,
        vault,
        sync,
        catalog,
        streams,
        orders,
    });
    let s2 = state.clone();
    let sync_state = state.clone();
    let catalog_state = state.clone();
    let verify_state = state.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(state)
        .setup(move |app| {
            // Defer 90-day SQLite retention pruning off the main thread.
            {
                let prune_db = s2.db.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = tokio::task::spawn_blocking(move || {
                        prune_db.prune_order_history(90);
                    })
                    .await;
                });
            }
            // Open-orders sync: healthy private WS -> every 60s; degraded/REST -> every 10s.
            {
                let state = sync_state.clone();
                tauri::async_runtime::spawn(async move {
                    let mut tick = tokio::time::interval(Duration::from_secs(10));
                    let mut last_sync: std::collections::HashMap<String, std::time::Instant> =
                        std::collections::HashMap::new();
                    loop {
                        tick.tick().await;
                        let deps = crate::execution::ExecDeps {
                            orders: state.orders.clone(),
                            sync: state.sync.clone(),
                            streams: state.streams.clone(),
                            catalog: state.catalog.clone(),
                            bus: state.bus.clone(),
                        };
                        for (account_id, exchange_id) in state.sync.connected_accounts() {
                            let trading = crate::venues::all()
                                .iter()
                                .find(|v| v.id() == exchange_id.as_str())
                                .map(|v| v.capabilities().trading)
                                .unwrap_or(false);
                            if !trading {
                                continue;
                            }
                            let ws_healthy = state
                                .sync
                                .adapter(&account_id)
                                .map(|a| a.ws_healthy())
                                .unwrap_or(false);
                            let due = last_sync
                                .get(&account_id)
                                .map(|t| t.elapsed() >= Duration::from_secs(60))
                                .unwrap_or(true);
                            if ws_healthy && !due {
                                continue;
                            }
                            let _ = crate::execution::sync_open_orders(&deps, &account_id).await;
                            last_sync.insert(account_id, std::time::Instant::now());
                        }
                    }
                });
            }
            // Portable WebView2 cache next to exe in ./data/webview.
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("GenDan")
            .inner_size(1280.0, 800.0)
            .min_inner_size(960.0, 640.0)
            .data_directory(portable::data_dir().join("webview"))
            .build()?;
            let handle = app.handle().clone();
            commands::spawn_bus_forwarder(handle, s2.clone());
            // Push-triggered active REST verifier: every private WS OrderUpdate
            // immediately triggers a debounced active REST cross-check.
            {
                let state = verify_state.clone();
                tauri::async_runtime::spawn(async move {
                    let deps = crate::execution::ExecDeps {
                        orders: state.orders.clone(),
                        sync: state.sync.clone(),
                        streams: state.streams.clone(),
                        catalog: state.catalog.clone(),
                        bus: state.bus.clone(),
                    };
                    crate::execution::verify::run_push_verifier(deps).await;
                });
            }
            // Market catalog & metadata refresh at startup, then every 6h.
            {
                let state = catalog_state.clone();
                tauri::async_runtime::spawn(async move {
                    let ids: Vec<String> = crate::venues::all()
                        .iter()
                        .map(|v| v.id().to_string())
                        .collect();
                    state.catalog.refresh_exchanges(&ids, false).await;
                    loop {
                        tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
                        state.catalog.refresh_exchanges(&ids, false).await;
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::system::get_app_info,
            commands::accounts::list_accounts,
            commands::accounts::create_account,
            commands::accounts::update_account,
            commands::accounts::delete_account,
            commands::accounts::get_vault_status,
            commands::accounts::connect_account,
            commands::accounts::disconnect_account,
            commands::accounts::list_account_live,
            commands::system::get_runtime_snapshot,
            commands::system::get_proxy,
            commands::system::set_proxy,
            commands::market::search_market_info,
            commands::market::refresh_market_catalog,
            commands::market::refresh_quotes,
            commands::market::get_catalog_status,
            commands::market::get_venue_schemas,
            commands::market::set_stream_symbols,
            commands::orders::place_order,
            commands::orders::cancel_order,
            commands::orders::set_leverage,
            commands::orders::verify_account_symbol,
            commands::orders::list_open_orders,
            commands::orders::list_order_records,
            commands::orders::list_order_fills
        ])
        .build(tauri::generate_context!())
        .expect("error while building GenDan")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                    for (account_id, _) in state.sync.connected_accounts() {
                        state.sync.abort_task(&account_id);
                        if let Some(adapter) = state.sync.remove(&account_id) {
                            tauri::async_runtime::block_on(async {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(2),
                                    adapter.disconnect(),
                                )
                                .await;
                            });
                        }
                        state.sync.remove_live(&account_id);
                    }
                    state.db.flush_order_history();
                }
            }
        });
}
