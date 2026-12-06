import { displaySymbol } from "../lib/symbol";
import { fmtPrice, fmtQty } from "../lib/format";
import { useCallback, useEffect, useRef, useState } from "react";
import { useInvoke } from "./useInvoke";
import { useVenueSchemas } from "./useVenueSchemas";
import { api } from "../lib/tauri";
import type { OrderBook, OrderInfo, TradeInfo } from "../lib/types";
import { useAccountStore } from "../store/useAccountStore";
import { sameOrder, useLiveStore } from "../store/useLiveStore";
import { toast } from "../store/useToastStore";
import { useVenueStore } from "../store/useVenueStore";

const isActiveOrderStatus = (st: string) =>
  st === "pending" || st === "submitted" || st === "open" || st === "partially_filled";

/**
 * Pure dual-key (`clientOrderId` OR `orderId`) order reducer.
 * Prevents ghost duplicate records and stuck open orders when an order
 * transitions from `orderId: ""` (initial submitted) to a venue-assigned `orderId`.
 */
export function applyOrderUpdates(
  prevRecords: OrderInfo[],
  prevOpenOrders: OrderInfo[],
  batch: OrderInfo[],
): { records: OrderInfo[]; openOrders: OrderInfo[] } {
  let records = prevRecords;
  let openOrders = prevOpenOrders;
  for (const o of batch) {
    const recIdx = records.findIndex((x) => sameOrder(x, o));
    if (recIdx >= 0) {
      if (records === prevRecords) records = [...prevRecords];
      records[recIdx] = o;
    } else {
      records = [o, ...records];
    }
    const filtered = openOrders.filter((x) => !sameOrder(x, o));
    openOrders = isActiveOrderStatus(o.status) ? [o, ...filtered] : filtered;
  }
  return { records, openOrders };
}

export type PositionRow = {
  accountId: string;
  adapterId: string;
  symbol: string;
  side: string;
  qty: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  currency: string;
};

/** Snapshot for close / partial-reduce confirmation. */
export type CloseTarget = {
  accountId: string;
  adapterId: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  markPrice: number;
};

export const STATUS_LABEL: Record<string, string> = {
  pending: "待发送",
  submitted: "已发送",
  open: "挂单中",
  partially_filled: "部分成交",
  filled: "已成交",
  rejected: "被拒绝",
  canceled: "已撤销",
  expired: "已过期",
  failed: "失败",
  unresolved: "未确认",
};

export function originLabel(origin: string): string {
  if (origin === "manual") return "手动";
  if (origin.startsWith("copy:")) return `跟单 ${origin.slice(5, 13)}`;
  return origin;
}

export function statusTone(status: string): "up" | "down" | "warn" | "info" | "neutral" {
  switch (status) {
    case "filled":
      return "up";
    case "partially_filled":
    case "open":
    case "submitted":
    case "pending":
      return "info";
    case "unresolved":
      return "warn";
    case "rejected":
    case "canceled":
    case "expired":
    case "failed":
      return "down";
    default:
      return "neutral";
  }
}

/** A trigger (TP/SL) order carries a trigger price. */
export function isTriggerOrder(o: OrderInfo): boolean {
  return o.triggerPx != null;
}

export function tpslLabel(
  o: OrderInfo,
  position: { side: string; markPrice: number },
): "tp" | "sl" | null {
  if (o.tpsl === "tp" || o.tpsl === "sl") return o.tpsl;
  if (o.triggerPx == null) return null;
  const above = o.triggerPx > position.markPrice;
  if (position.side === "long") return above ? "tp" : "sl";
  return above ? "sl" : "tp";
}

export function protectionFor(
  accountId: string,
  symbol: string,
  open: OrderInfo[],
  position: PositionRow,
): { tp: number | null; sl: number | null; tpCount: number; slCount: number; orders: OrderInfo[] } {
  const orders = open.filter(
    (o) => o.accountId === accountId && o.symbol === symbol && isTriggerOrder(o),
  );
  let tp: number | null = null;
  let sl: number | null = null;
  let tpCount = 0;
  let slCount = 0;
  for (const o of orders) {
    const label = tpslLabel(o, position);
    if (label === "tp") {
      tp = o.triggerPx;
      tpCount++;
    } else if (label === "sl") {
      sl = o.triggerPx;
      slCount++;
    }
  }
  return { tp, sl, tpCount, slCount, orders };
}

/** Close price: sell a long 20 bps under best bid, buy a short 20 bps over best ask. */
export function closePrice(position: Pick<PositionRow, "side">, book: OrderBook | undefined): number | null {
  if (!book) return null;
  if (position.side === "long") {
    const bid = book.bids[0]?.[0];
    return bid == null ? null : bid * (1 - 0.002);
  }
  const ask = book.asks[0]?.[0];
  return ask == null ? null : ask * (1 + 0.002);
}

/** Aggressive IOC entry price: buy 20 bps over best ask, sell 20 bps under best bid. */
export function openPrice(side: "buy" | "sell", book: OrderBook | undefined, fallbackMark?: number): number | null {
  if (book && bookFresh(book)) {
    if (side === "buy") {
      const ask = book.asks[0]?.[0];
      if (ask != null && ask > 0) return ask * (1 + 0.002);
    } else {
      const bid = book.bids[0]?.[0];
      if (bid != null && bid > 0) return bid * (1 - 0.002);
    }
  }
  if (fallbackMark != null && fallbackMark > 0) {
    return side === "buy" ? fallbackMark * (1 + 0.003) : fallbackMark * (1 - 0.003);
  }
  return null;
}

/** The book counts as fresh for 5s. */
export function bookFresh(book: OrderBook | undefined): boolean {
  return book != null && Date.now() - book.ts <= 5000;
}

export function validateProtect(
  side: string,
  mark: number,
  tp: string,
  sl: string,
): { tp?: string; sl?: string } {
  const out: { tp?: string; sl?: string } = {};
  const check = (raw: string, field: "tp" | "sl"): number | null => {
    if (raw.trim() === "") return null;
    const n = Number(raw);
    if (!(n > 0)) {
      out[field] = `${field === "tp" ? "止盈" : "止损"}价必须是大于 0 的数字`;
      return null;
    }
    return n;
  };
  const tpNum = check(tp, "tp");
  const slNum = check(sl, "sl");
  if (tpNum != null && out.tp == null) {
    if (side === "long" && tpNum <= mark) out.tp = `多仓止盈价必须高于现价 ${mark}`;
    if (side !== "long" && tpNum >= mark) out.tp = `空仓止盈价必须低于现价 ${mark}`;
  }
  if (slNum != null && out.sl == null) {
    if (side === "long" && slNum >= mark) out.sl = `多仓止损价必须低于现价 ${mark}`;
    if (side !== "long" && slNum <= mark) out.sl = `空仓止损价必须高于现价 ${mark}`;
  }
  return out;
}

export function useTradingData() {
  const live = useLiveStore((s) => s.live);
  const orderUpdateSeq = useLiveStore((s) => s.orderUpdateSeq);
  const accounts = useAccountStore((s) => s.accounts);
  const positions: PositionRow[] = Object.values(live).flatMap((a) =>
    a.positions.map((p) => ({
      ...p,
      accountId: a.accountId,
      adapterId: a.adapterId,
      currency: a.currency,
    })),
  );
  const labelOf = (accountId: string) =>
    accounts.find((a) => a.id === accountId)?.label ?? accountId;

  const { schemas } = useVenueSchemas();
  const tradable = new Set(
    (schemas ?? [])
      .filter((s) => s.capabilities?.trading ?? s.supportsTrading)
      .map((s) => s.id),
  );
  const tradableKey = [...tradable].sort().join(",");
  const tradeAccounts = accounts.filter((a) => tradable.has(a.exchangeId));
  const connectedTradeAccounts = tradeAccounts.filter((a) => Boolean(live[a.id]));

  const lists = useInvoke(async () => {
    const ids = accounts
      .filter((a) => tradable.has(a.exchangeId))
      .map((a) => a.id);
    const [open, records, fills] = await Promise.all([
      Promise.all(ids.map((id) => api.listOpenOrders(id))).then((l) => l.flat()),
      api.listOrderRecords(),
      api.listOrderFills(),
    ]);
    return { open, records, fills };
  }, [accounts, tradableKey]);

  const [openOrders, setOpenOrders] = useState<OrderInfo[]>([]);
  const [records, setRecords] = useState<OrderInfo[]>([]);
  const [fills, setFills] = useState<TradeInfo[]>([]);

  useEffect(() => {
    if (!lists.data) return;
    setOpenOrders(lists.data.open);
    setRecords(lists.data.records);
    setFills(lists.data.fills);
  }, [lists.data]);

  const fillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const state = useLiveStore.getState();
    const batch = state.drainOrderUpdates();
    const sawFill = state.consumeOrderFillFlag();
    if (batch.length === 0 && !sawFill) return;

    if (batch.length > 0) {
      setRecords((prev) => applyOrderUpdates(prev, [], batch).records);
      setOpenOrders((prev) => applyOrderUpdates([], prev, batch).openOrders);
    }

    if (sawFill || batch.some((o) => o.status === "filled" || o.status === "partially_filled")) {
      if (fillTimerRef.current) clearTimeout(fillTimerRef.current);
      fillTimerRef.current = setTimeout(() => {
        fillTimerRef.current = null;
        void api.listOrderFills().then(setFills).catch(() => {});
      }, 500);
    }
  }, [orderUpdateSeq]);

  useEffect(
    () => () => {
      if (fillTimerRef.current) clearTimeout(fillTimerRef.current);
    },
    [],
  );

  const listsLoading = lists.loading && lists.data == null;
  const listsError = lists.error;

  const [manualRefreshing, setManualRefreshing] = useState(false);
  const manualSeenLoadingRef = useRef(false);
  const refreshManual = useCallback(() => {
    manualSeenLoadingRef.current = false;
    setManualRefreshing(true);
    lists.refresh();
  }, [lists.refresh]);
  useEffect(() => {
    if (!manualRefreshing) return;
    if (lists.loading) {
      manualSeenLoadingRef.current = true;
      return;
    }
    if (manualSeenLoadingRef.current) {
      manualSeenLoadingRef.current = false;
      setManualRefreshing(false);
    }
  }, [manualRefreshing, lists.loading]);

  useEffect(() => {
    const t = setInterval(() => {
      lists.refresh();
    }, 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const names = useVenueStore((s) => s.names);
  const venueName = (id: string) => names[id] ?? id;

  const positionKeys = positions
    .filter((p) => tradable.has(p.adapterId))
    .map((p) => `${p.adapterId}:${p.symbol}`)
    .sort()
    .join(",");

  useEffect(() => {
    const keys = positions
      .filter((p) => tradable.has(p.adapterId))
      .map((p) => ({ exchangeId: p.adapterId, symbol: p.symbol }));
    void api.setStreamSymbols(keys).catch(() => {});
    return () => {
      void api.setStreamSymbols([]).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positionKeys, tradableKey]);

  const [cancelingId, setCancelingId] = useState<string | null>(null);

  const cancel = async (order: OrderInfo) => {
    setCancelingId(order.orderId || order.clientOrderId);
    try {
      const info = await api.cancelOrder(
        order.accountId,
        order.orderId || order.clientOrderId,
        order.symbol,
      );
      const sym = displaySymbol(info.symbol || order.symbol);
      const sideLabel = (info.side || order.side) === "buy" ? "买入" : "卖出";
      const qtyStr = fmtQty(info.quantity || order.quantity);
      const px = info.price ?? order.price;
      const pxStr = px != null ? ` @ ${fmtPrice(px)}` : "";
      const summary = `${sym} ${sideLabel} ${qtyStr}${pxStr}`;
      if (info.error) {
        toast.error(`${summary}：${info.error}`);
      } else if (info.status === "canceled") {
        toast.success(`已撤销：${summary}`);
      } else if (info.status === "filled") {
        toast.success(`订单已成交：${summary}`);
      } else {
        const st = STATUS_LABEL[info.status] ?? info.status;
        toast.error(`撤单未完成（当前${st}）：${summary}`);
      }
    } catch (e) {
      toast.error(`撤单失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCancelingId(null);
      lists.refresh();
    }
  };

  const askClose = (p: PositionRow): CloseTarget => {
    const book = useLiveStore.getState().books[`${p.adapterId}:${p.symbol}`];
    const livePx = closePrice(p, book);
    const fallbackPx =
      p.side === "long" ? p.markPrice * (1 - 0.003) : p.markPrice * (1 + 0.003);
    return {
      accountId: p.accountId,
      adapterId: p.adapterId,
      symbol: p.symbol,
      side: p.side,
      qty: Math.abs(p.qty),
      price: livePx ?? fallbackPx,
      markPrice: p.markPrice,
    };
  };

  return {
    positions,
    openOrders,
    records,
    fills,
    tradable,
    degraded: Object.values(live).some((a) => a.degraded),
    labelOf,
    venueName,
    tradeAccounts,
    connectedTradeAccounts,
    listsLoading,
    listsError,
    manualRefreshing,
    refreshManual,
    refresh: lists.refresh,
    cancel,
    cancelingId,
    askClose,
  };
}
