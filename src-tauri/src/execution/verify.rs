//! Immediate active verification layer (`execution::verify`).
//!
//! Design contract:
//! 1. **Push-triggered verification**: Whenever a venue's private WS pushes an
//!    order/fill/position update, do NOT blindly trust the single push frame—
//!    immediately run an active authoritative REST verification (`sync_open_orders`
//!    + `fetch_positions_rest` + `wake_sync`) to cross-check real exchange state.
//! 2. **Post-action active verification**: For every trading action (open, add,
//!    reduce, close, TP/SL trigger, cancel, set_leverage)—especially actions the
//!    exchange does NOT push over WS (such as leverage changes or async `sendTx`
//!    submissions)—immediately query authoritative exchange REST state right
//!    after execution instead of waiting for periodic polling.

use std::collections::HashMap;
use std::time::Duration;

use crate::core::types::{LivePosition, OrderInfo, OrderStatus};
use crate::execution::ExecDeps;

/// Structured authoritative verification snapshot returned after any trading
/// action or explicit verification request (shared by manual UI & future signal engine).
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionVerification {
    pub action: String,
    pub account_id: String,
    pub exchange_id: String,
    pub symbol: String,
    pub verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filled_qty: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_price: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<LivePosition>,
    pub open_order_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub leverage_target: Option<u32>,
    pub note: String,
    pub verified_at: i64,
}

fn log_verify(deps: &ExecDeps, level: &str, msg: String) {
    deps.bus.log(level, "核对", msg);
}

fn find_symbol_position(positions: &[LivePosition], symbol: &str) -> Option<LivePosition> {
    positions
        .iter()
        .find(|p| p.symbol.eq_ignore_ascii_case(symbol) && p.qty.abs() > 0.0)
        .cloned()
}

fn fmt_pos_summary(pos: &Option<LivePosition>) -> String {
    match pos {
        Some(p) => {
            let side = if p.side == "long" { "多" } else { "空" };
            format!("{side} {:.6} @ {:.4}", p.qty.abs(), p.entry_price)
        }
        None => "空仓".to_string(),
    }
}

/// Actively pull authoritative REST positions + open orders for `(account_id, symbol)`
/// and wake the adapter sync loop so local state immediately converges with exchange truth.
pub async fn verify_account_symbol(
    deps: &ExecDeps,
    account_id: &str,
    symbol: &str,
    action: &str,
) -> Result<ActionVerification, String> {
    let adapter = deps
        .sync
        .adapter(account_id)
        .ok_or_else(|| "账户未连接，无法执行主动核对".to_string())?;
    let exchange_id = adapter.id().to_string();

    // Trigger immediate background full-account sync as well.
    adapter.wake_sync();

    // 1. Authoritative REST position check.
    let (pos_ok, position, pos_err) = match adapter.fetch_positions_rest().await {
        Ok(Some(list)) => {
            let matched = find_symbol_position(&list, symbol);
            (true, matched, None)
        }
        Ok(None) => {
            // Test stub without REST endpoint: fall back to live snapshot.
            let matched = deps
                .sync
                .get_live(account_id)
                .and_then(|live| find_symbol_position(&live.positions, symbol));
            (true, matched, None)
        }
        Err(e) => (false, None, Some(e)),
    };

    // 2. Authoritative REST open orders check (including TP/SL triggers).
    let (open_ok, open_count, open_err) = match crate::execution::sync_open_orders(deps, account_id).await {
        Ok(()) => {
            let cnt = deps
                .orders
                .open_for(account_id)
                .into_iter()
                .filter(|o| o.symbol.eq_ignore_ascii_case(symbol))
                .count();
            (true, cnt, None)
        }
        Err(e) => (false, 0, Some(e)),
    };

    let verified = pos_ok && open_ok;
    let note = if verified {
        format!(
            "{action} 主动核对完成：当前持仓={}，活动挂单={open_count}",
            fmt_pos_summary(&position)
        )
    } else {
        let mut errs = Vec::new();
        if let Some(e) = pos_err {
            errs.push(format!("持仓查询失败({e})"));
        }
        if let Some(e) = open_err {
            errs.push(format!("挂单查询失败({e})"));
        }
        format!("{action} 主动核对部分失败：{}", errs.join("；"))
    };

    log_verify(
        deps,
        if verified { "info" } else { "warn" },
        format!("[REST] {} {} {note}", deps.bus.account_tag(account_id), symbol),
    );

    Ok(ActionVerification {
        action: action.to_string(),
        account_id: account_id.to_string(),
        exchange_id,
        symbol: symbol.to_string(),
        verified,
        order_status: None,
        filled_qty: None,
        avg_price: None,
        position,
        open_order_count: open_count,
        leverage_target: None,
        note,
        verified_at: crate::core::util::now_ms(),
    })
}

/// Immediately verify an order placement (open / add / reduce / close / trigger)
/// against authoritative exchange REST state. If the order is still async (`Submitted` /
/// `Pending` / `Unresolved`), actively re-queries order status before checking positions.
pub async fn verify_order_action(
    deps: &ExecDeps,
    info: &OrderInfo,
    action: &str,
) -> ActionVerification {
    let mut latest = info.clone();
    // For async venues (e.g. Lighter sendTx) or Unresolved outcomes, actively poll
    // the exchange order state in short bursts rather than waiting for periodic timers.
    if matches!(
        latest.status,
        OrderStatus::Pending | OrderStatus::Submitted | OrderStatus::Unresolved
    ) {
        if let Some(adapter) = deps.sync.adapter(&info.account_id) {
            for delay_ms in [150u64, 350, 700] {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let queried = if !latest.client_order_id.is_empty() {
                    adapter
                        .query_order_by_cloid(&latest.account_id, &latest.client_order_id)
                        .await
                } else if let Ok(oid) = latest.order_id.parse::<u64>() {
                    adapter.query_order_by_oid(&latest.account_id, oid).await
                } else {
                    break;
                };
                if let Ok(q) = queried {
                    latest.status = q.status;
                    if q.filled_qty > latest.filled_qty {
                        latest.filled_qty = q.filled_qty;
                    }
                    if q.avg_price.is_some() {
                        latest.avg_price = q.avg_price;
                    }
                    if !q.order_id.is_empty() {
                        latest.order_id = q.order_id;
                    }
                    deps.orders.upsert(latest.clone());
                    if matches!(
                        latest.status,
                        OrderStatus::Filled
                            | OrderStatus::Open
                            | OrderStatus::Canceled
                            | OrderStatus::Rejected
                            | OrderStatus::Expired
                            | OrderStatus::Failed
                    ) {
                        break;
                    }
                }
            }
        }
    }

    let mut report = match verify_account_symbol(deps, &latest.account_id, &latest.symbol, action).await {
        Ok(r) => r,
        Err(e) => ActionVerification {
            action: action.to_string(),
            account_id: latest.account_id.clone(),
            exchange_id: latest.adapter_id.clone(),
            symbol: latest.symbol.clone(),
            verified: false,
            order_status: None,
            filled_qty: None,
            avg_price: None,
            position: None,
            open_order_count: 0,
            leverage_target: None,
            note: e,
            verified_at: crate::core::util::now_ms(),
        },
    };
    report.order_status = Some(format!("{:?}", latest.status).to_lowercase());
    report.filled_qty = Some(latest.filled_qty);
    report.avg_price = latest.avg_price;
    report
}

/// Immediately verify a cancel action against authoritative exchange REST open orders & positions.
pub async fn verify_cancel_action(deps: &ExecDeps, info: &OrderInfo) -> ActionVerification {
    let mut report = match verify_account_symbol(deps, &info.account_id, &info.symbol, "撤单").await {
        Ok(r) => r,
        Err(e) => ActionVerification {
            action: "撤单".to_string(),
            account_id: info.account_id.clone(),
            exchange_id: info.adapter_id.clone(),
            symbol: info.symbol.clone(),
            verified: false,
            order_status: None,
            filled_qty: None,
            avg_price: None,
            position: None,
            open_order_count: 0,
            leverage_target: None,
            note: e,
            verified_at: crate::core::util::now_ms(),
        },
    };
    report.order_status = Some(format!("{:?}", info.status).to_lowercase());
    report
}

/// Immediately verify a leverage update via active REST query (exchanges do not push
/// leverage changes over private WS).
pub async fn verify_leverage_action(
    deps: &ExecDeps,
    account_id: &str,
    symbol: &str,
    leverage: u32,
) -> ActionVerification {
    let mut report = match verify_account_symbol(deps, account_id, symbol, "调整杠杆").await {
        Ok(r) => r,
        Err(e) => ActionVerification {
            action: "调整杠杆".to_string(),
            account_id: account_id.to_string(),
            exchange_id: String::new(),
            symbol: symbol.to_string(),
            verified: false,
            order_status: None,
            filled_qty: None,
            avg_price: None,
            position: None,
            open_order_count: 0,
            leverage_target: Some(leverage),
            note: e,
            verified_at: crate::core::util::now_ms(),
        },
    };
    report.leverage_target = Some(leverage);
    report
}

/// Background task: whenever ANY private WS pushes an `OrderUpdate`, immediately
/// schedule a debounced (250ms) active REST verification (`sync_open_orders` +
/// `fetch_positions_rest` + `wake_sync`) for that account so pushed events are
/// always cross-checked against authoritative exchange REST state.
pub async fn run_push_verifier(deps: ExecDeps) {
    let mut rx = deps.bus.subscribe();
    let mut pending: HashMap<String, String> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Ok(crate::bus::AppEvent::OrderUpdate(o)) => {
                        pending.insert(o.account_id, o.symbol);
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = tick.tick(), if !pending.is_empty() => {
                let batch: Vec<(String, String)> = pending.drain().collect();
                for (account_id, symbol) in batch {
                    let _ = verify_account_symbol(&deps, &account_id, &symbol, "推送核对").await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use crate::bus::EventBus;
    use crate::data_engine::realtime::RealtimeEngine;
    use crate::execution::testkit::{live_account, FakeStrategyAdapter};
    use crate::market::catalog::MarketCatalog;
    use crate::market::sync::SyncManager;
    use crate::store::orders::OrderStore;

    #[tokio::test]
    async fn verify_account_symbol_succeeds_for_connected_account() {
        let bus = EventBus::new(16);
        let catalog = Arc::new(MarketCatalog::new(bus.clone()));
        let sync = Arc::new(SyncManager::new());
        let streams = Arc::new(RealtimeEngine::new(bus.clone(), catalog.clone(), None));
        let orders = Arc::new(OrderStore::new());
        let fake = Arc::new(FakeStrategyAdapter::new("hyperliquid"));
        sync.insert("acc-1".to_string(), fake);
        {
            let map = sync.live_map();
            let mut m = map.write().unwrap();
            m.insert(
                "acc-1".to_string(),
                live_account(
                    "acc-1",
                    "hyperliquid",
                    vec![LivePosition {
                        symbol: "BTC".to_string(),
                        side: "long".to_string(),
                        qty: 0.05,
                        entry_price: 95000.0,
                        mark_price: 95100.0,
                        unrealized_pnl: 5.0,
                    }],
                    1_000,
                ),
            );
        }
        let deps = ExecDeps {
            orders,
            sync,
            streams,
            catalog,
            bus,
        };
        let report = verify_account_symbol(&deps, "acc-1", "BTC", "开仓")
            .await
            .expect("verify should succeed");
        assert!(report.verified);
        assert_eq!(report.symbol, "BTC");
        assert_eq!(report.position.as_ref().map(|p| p.qty), Some(0.05));
    }
}
