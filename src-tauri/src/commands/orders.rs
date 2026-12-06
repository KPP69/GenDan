use crate::AppState;
use std::sync::Arc;
use tauri::State;

// ---------------------------------------------------------------------------
// Orders — every write goes through the execution engine
// (intent -> risk -> execution -> adapter -> immediate active verification).
// ---------------------------------------------------------------------------

fn exec_deps(state: &State<'_, Arc<AppState>>) -> crate::execution::ExecDeps {
    crate::execution::ExecDeps {
        orders: state.orders.clone(),
        sync: state.sync.clone(),
        streams: state.streams.clone(),
        catalog: state.catalog.clone(),
        bus: state.bus.clone(),
    }
}

/// Place one order (open, add, reduce, close, or TP/SL trigger), followed by
/// immediate active REST verification of order state, real position, and open orders.
#[tauri::command]
pub async fn place_order(
    state: State<'_, Arc<AppState>>,
    input: crate::core::types::PlaceOrderInput,
) -> Result<crate::core::types::OrderInfo, String> {
    let deps = exec_deps(&state);
    let reduce_only = input.reduce_only.unwrap_or(false);
    let action = if input.trigger_px.is_some() {
        "止盈止损"
    } else if reduce_only {
        "平仓/减仓"
    } else {
        "开仓/加仓"
    };
    let info = crate::execution::place_order(
        &deps,
        crate::execution::PlaceIntent {
            account_id: input.account_id,
            symbol: input.symbol.trim().to_string(),
            side: input.side,
            order_type: input.order_type,
            quantity: input.quantity,
            price: input.price,
            reduce_only,
            trigger_px: input.trigger_px,
            tpsl: input.tpsl,
            is_market: input.is_market,
            trigger_is_market: input.trigger_is_market,
            origin: "manual".to_string(),
        },
    )
    .await?;
    let _ = crate::execution::verify::verify_order_action(&deps, &info, action).await;
    Ok(info)
}

/// Update leverage for one symbol on a connected account, followed by immediate
/// active REST verification (since exchanges do not push leverage changes over WS).
#[tauri::command]
pub async fn set_leverage(
    state: State<'_, Arc<AppState>>,
    account_id: String,
    symbol: String,
    leverage: u32,
) -> Result<u32, String> {
    let deps = exec_deps(&state);
    let sym = symbol.trim().to_string();
    let updated = crate::execution::set_leverage(&deps, &account_id, &sym, leverage).await?;
    let _ = crate::execution::verify::verify_leverage_action(&deps, &account_id, &sym, updated).await;
    Ok(updated)
}

/// Cancel one order and immediately verify open orders & positions via REST.
#[tauri::command]
pub async fn cancel_order(
    state: State<'_, Arc<AppState>>,
    account_id: String,
    order_id: String,
    symbol: String,
) -> Result<crate::core::types::OrderInfo, String> {
    let deps = exec_deps(&state);
    let info = crate::execution::cancel_order(&deps, &account_id, &order_id, &symbol).await?;
    let _ = crate::execution::verify::verify_cancel_action(&deps, &info).await;
    Ok(info)
}

/// Explicitly trigger an immediate authoritative REST verification for one
/// `(account_id, symbol)` pair — returns verified real position & open order count.
#[tauri::command]
pub async fn verify_account_symbol(
    state: State<'_, Arc<AppState>>,
    account_id: String,
    symbol: String,
) -> Result<crate::execution::verify::ActionVerification, String> {
    let deps = exec_deps(&state);
    crate::execution::verify::verify_account_symbol(&deps, &account_id, symbol.trim(), "主动核对").await
}

/// Live open orders from the exchange, merged with our records.
#[tauri::command]
pub async fn list_open_orders(
    state: State<'_, Arc<AppState>>,
    account_id: String,
) -> Result<Vec<crate::core::types::OrderInfo>, String> {
    let deps = exec_deps(&state);
    crate::execution::list_open_orders(&deps, &account_id).await
}

/// Order records kept by the execution engine (newest first).
#[tauri::command]
pub fn list_order_records(state: State<'_, Arc<AppState>>) -> Vec<crate::core::types::OrderInfo> {
    state.orders.list()
}

/// Recorded fills (newest first).
#[tauri::command]
pub fn list_order_fills(state: State<'_, Arc<AppState>>) -> Vec<crate::core::types::TradeInfo> {
    state.orders.list_fills()
}
