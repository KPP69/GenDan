import React, { useEffect, useMemo, useState } from "react";
import { Button, Input, Modal, SegmentedControl, SelectDropdown } from "../ui";
import { fmtPrice, fmtUsd } from "../../lib/format";
import { displaySymbol } from "../../lib/symbol";
import { api } from "../../lib/tauri";
import type { AccountView, MarketInfo } from "../../lib/types";
import { openPrice, type PositionRow } from "../../hooks/useTradingData";
import { useLiveStore } from "../../store/useLiveStore";
import { toast } from "../../store/useToastStore";

const LEV_PRESETS = [1, 3, 5, 10, 20] as const;

export type OpenOrderMode =
  | { kind: "open" }
  | { kind: "add"; position: PositionRow };

/**
 * Unified real-trading Open Position & Add-to-Position modal.
 * Supports:
 * - Selecting any connected tradable account (Hyperliquid / Lighter / AsterDEX)
 * - Dynamic symbol search from the exchange's live catalog (no coin restriction)
 * - Long / Short, Market (IOC) / Limit
 * - Optional pre-order leverage update
 * - Optional attached TP / SL trigger orders
 */
export default function OpenOrderModal({
  mode,
  accounts,
  venueName,
  onClose,
  onSuccess,
}: {
  mode: OpenOrderMode | null;
  accounts: AccountView[];
  venueName: (id: string) => string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const isAdd = mode?.kind === "add";
  const addPos = mode?.kind === "add" ? mode.position : null;

  const [accountId, setAccountId] = useState("");
  const [symbolQuery, setSymbolQuery] = useState("");
  const [selectedMarket, setSelectedMarket] = useState<MarketInfo | null>(null);
  const [matches, setMatches] = useState<MarketInfo[]>([]);
  const [searching, setSearching] = useState(false);

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [orderType, setOrderType] = useState<"ioc" | "limit">("ioc");
  const [qtyInput, setQtyInput] = useState("");
  const [priceInput, setPriceInput] = useState("");
  const [levInput, setLevInput] = useState("");
  const [tpInput, setTpInput] = useState("");
  const [slInput, setSlInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.id === accountId) ?? null,
    [accounts, accountId],
  );

  // Reset form whenever modal opens
  useEffect(() => {
    if (!mode) return;
    setError(null);
    setOrderType("ioc");
    setQtyInput("");
    setPriceInput("");
    setLevInput("");
    setTpInput("");
    setSlInput("");
    setMatches([]);
    if (mode.kind === "add") {
      setAccountId(mode.position.accountId);
      setSymbolQuery(mode.position.symbol);
      setSelectedMarket(null);
      setSide(mode.position.side === "long" ? "buy" : "sell");
      setPriceInput(mode.position.markPrice > 0 ? String(mode.position.markPrice) : "");
    } else {
      setAccountId(accounts[0]?.id ?? "");
      setSymbolQuery("");
      setSelectedMarket(null);
      setSide("buy");
    }
  }, [mode, accounts]);

  // Search venue catalog when opening a new position
  useEffect(() => {
    if (!mode || isAdd || !activeAccount) return;
    const q = symbolQuery.trim();
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void api
        .searchMarketInfo(q, [activeAccount.exchangeId])
        .then((rows) => {
          if (cancelled) return;
          setMatches(rows.slice(0, 12));
          const exact = rows.find((r) => r.symbol.toLowerCase() === q.toLowerCase());
          if (exact) setSelectedMarket(exact);
        })
        .catch(() => {
          if (!cancelled) setMatches([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, isAdd, activeAccount, symbolQuery]);

  const effectiveSymbol = isAdd ? addPos?.symbol ?? "" : selectedMarket?.symbol ?? symbolQuery.trim();
  const refMark = isAdd
    ? addPos?.markPrice ?? 0
    : selectedMarket?.markPx ?? selectedMarket?.midPx ?? 0;

  const estNotional = useMemo(() => {
    const q = Number(qtyInput);
    const p = orderType === "limit" ? Number(priceInput) : refMark;
    if (!(q > 0) || !(p > 0)) return null;
    return q * p;
  }, [qtyInput, priceInput, orderType, refMark]);

  const submit = async () => {
    if (!mode || busy) return;
    setError(null);
    if (!accountId || !activeAccount) {
      setError("请先在账户中心连接至少一个交易所账户");
      return;
    }
    if (!effectiveSymbol) {
      setError("请选择或输入交易标的");
      return;
    }
    const qty = Number(qtyInput);
    if (!Number.isFinite(qty) || qty <= 0) {
      setError("下单数量必须大于 0");
      return;
    }

    let orderPx: number | null = null;
    if (orderType === "limit") {
      const p = Number(priceInput);
      if (!Number.isFinite(p) || p <= 0) {
        setError("限价必须大于 0");
        return;
      }
      orderPx = p;
    } else {
      const book = useLiveStore.getState().books[`${activeAccount.exchangeId}:${effectiveSymbol}`];
      orderPx = openPrice(side, book, refMark > 0 ? refMark : undefined);
      if (orderPx == null || orderPx <= 0) {
        setError("未获取到参考价格，请先选中标的或改用限价下单");
        return;
      }
    }

    const tpNum = tpInput.trim() ? Number(tpInput) : null;
    const slNum = slInput.trim() ? Number(slInput) : null;
    if (tpNum != null && (!Number.isFinite(tpNum) || tpNum <= 0)) {
      setError("止盈价必须是大于 0 的数字");
      return;
    }
    if (slNum != null && (!Number.isFinite(slNum) || slNum <= 0)) {
      setError("止损价必须是大于 0 的数字");
      return;
    }

    const levNum = levInput.trim() ? Math.floor(Number(levInput)) : null;
    if (levNum != null && (!Number.isFinite(levNum) || levNum < 1 || levNum > 100)) {
      setError("杠杆倍数须在 1 ~ 100 之间");
      return;
    }

    setBusy(true);
    try {
      if (levNum != null) {
        await api.setLeverage(accountId, effectiveSymbol, levNum);
      }
      const placed = await api.placeOrder({
        accountId,
        symbol: effectiveSymbol,
        side,
        orderType,
        quantity: qty,
        price: orderPx,
        reduceOnly: false,
      });
      if (placed.error) {
        toast.error(placed.error);
        setError(placed.error);
        onSuccess();
        return;
      }

      // Optional TP / SL attachment after main order placement
      const closeSide = side === "buy" ? "sell" : "buy";
      for (const [px, tpsl] of [
        [tpNum, "tp"],
        [slNum, "sl"],
      ] as const) {
        if (px == null) continue;
        try {
          const prot = await api.placeOrder({
            accountId,
            symbol: effectiveSymbol,
            side: closeSide,
            orderType: "trigger",
            quantity: qty,
            price: px,
            reduceOnly: true,
            triggerPx: px,
            tpsl,
            isMarket: true,
            triggerIsMarket: true,
          });
          if (prot.error) {
            toast.error(`${tpsl === "tp" ? "止盈" : "止损"}挂单提示：${prot.error}`);
          }
        } catch (err) {
          toast.error(`${tpsl === "tp" ? "止盈" : "止损"}挂单失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }

      toast.success(
        `${isAdd ? "已提交加仓" : "已提交开仓"}：${displaySymbol(effectiveSymbol)} ${side === "buy" ? "做多" : "做空"} ${qty}`,
      );
      onSuccess();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const accountOptions = useMemo(
    () =>
      accounts.map((a) => ({
        value: a.id,
        label: `${a.label} (${venueName(a.exchangeId)})`,
      })),
    [accounts, venueName],
  );

  return (
    <Modal
      open={mode != null}
      title={isAdd ? "持仓加仓" : "新建开仓"}
      onClose={() => {
        if (!busy) onClose();
      }}
      widthClass="w-[480px]"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={accounts.length === 0}
            onClick={() => void submit()}
          >
            {isAdd ? "确认加仓" : side === "buy" ? "买入做多" : "卖出做空"}
          </Button>
        </>
      }
    >
      {mode && (
        <div className="space-y-3.5 pb-1">
          {accounts.length === 0 ? (
            <div className="text-xs text-ds-down py-2">
              暂无已连接的交易账户，请先在「账户」页连接 Hyperliquid / Lighter / AsterDEX 账户。
            </div>
          ) : (
            <>
              {!isAdd ? (
                <>
                  <div>
                    <label className="block text-xs text-ds-text-2 mb-1">交易账户</label>
                    <SelectDropdown
                      value={accountId}
                      options={accountOptions}
                      onChange={(val) => {
                        setAccountId(val);
                        setSelectedMarket(null);
                      }}
                    />
                  </div>

                  <div>
                    <label className="block text-xs text-ds-text-2 mb-1">交易标的</label>
                    <Input
                      placeholder="输入标的搜索，如 BTC、ETH、SOL…"
                      value={symbolQuery}
                      disabled={busy}
                      onChange={(e) => {
                        setSymbolQuery(e.target.value);
                        setSelectedMarket(null);
                      }}
                    />
                    {matches.length > 0 && !selectedMarket && (
                      <div className="mt-1 max-h-36 overflow-y-auto rounded-ds-sm border border-ds-line bg-ds-bg-2 divide-y divide-ds-line/50">
                        {matches.map((m) => (
                          <button
                            key={`${m.exchangeId}:${m.symbol}`}
                            type="button"
                            onClick={() => {
                              setSelectedMarket(m);
                              setSymbolQuery(m.symbol);
                              if (m.markPx && m.markPx > 0) {
                                setPriceInput(String(m.markPx));
                              }
                            }}
                            className="w-full px-2.5 py-1.5 text-left text-xs flex items-center justify-between hover:bg-ds-hover transition-colors"
                          >
                            <span className="font-medium text-ds-text-1 num">{displaySymbol(m.symbol)}</span>
                            <span className="num text-ds-text-2">
                              {m.markPx ? fmtPrice(m.markPx) : "—"}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    {searching && (
                      <div className="text-[11px] text-ds-text-3 mt-1">正在检索交易所合约目录…</div>
                    )}
                  </div>
                </>
              ) : (
                addPos && (
                  <div className="flex items-center justify-between text-xs text-ds-text-2 bg-ds-bg-2 rounded-ds-sm px-3 py-2 border border-ds-line/60">
                    <span className="text-sm font-semibold text-ds-text-1 num">
                      {displaySymbol(addPos.symbol)} · {addPos.side === "long" ? "加多" : "加空"}
                    </span>
                    <span className="num">
                      {venueName(addPos.adapterId)} · 标记价 {fmtPrice(addPos.markPrice)}
                    </span>
                  </div>
                )
              )}

              <div className="flex items-center justify-between gap-3">
                {!isAdd && (
                  <SegmentedControl
                    ariaLabel="方向"
                    options={[
                      { value: "buy", label: "做多" },
                      { value: "sell", label: "做空" },
                    ]}
                    value={side}
                    onChange={(v) => setSide(v as "buy" | "sell")}
                  />
                )}
                <SegmentedControl
                  ariaLabel="委托类型"
                  options={[
                    { value: "ioc", label: "市价 IOC" },
                    { value: "limit", label: "限价" },
                  ]}
                  value={orderType}
                  onChange={(v) => setOrderType(v as "ioc" | "limit")}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ds-text-2 mb-1">
                    {isAdd ? "加仓数量（币）" : "开仓数量（币）"}
                  </label>
                  <Input
                    type="number"
                    inputMode="decimal"
                    placeholder="输入数量"
                    value={qtyInput}
                    disabled={busy}
                    onChange={(e) => setQtyInput(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ds-text-2 mb-1">
                    {orderType === "limit" ? "限价价格" : "参考标记价"}
                  </label>
                  {orderType === "limit" ? (
                    <Input
                      type="number"
                      inputMode="decimal"
                      placeholder="输入限价"
                      value={priceInput}
                      disabled={busy}
                      onChange={(e) => setPriceInput(e.target.value)}
                    />
                  ) : (
                    <div className="h-9 px-3 flex items-center rounded-ds-sm border border-ds-line bg-ds-bg-2 text-xs num text-ds-text-2">
                      {refMark > 0 ? fmtPrice(refMark) : "盘口实时价"}
                    </div>
                  )}
                </div>
              </div>

              {estNotional != null && (
                <div className="text-[11px] text-ds-text-3 num">
                  预估名义价值：{fmtUsd(estNotional)}
                </div>
              )}

              {!isAdd && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs text-ds-text-2">开仓前调整杠杆（可选）</label>
                    <div className="flex items-center gap-1">
                      {LEV_PRESETS.map((v) => (
                        <button
                          key={v}
                          type="button"
                          disabled={busy}
                          onClick={() => setLevInput(String(v))}
                          className="px-1.5 py-0.5 text-[11px] rounded-ds-xs border border-ds-line bg-ds-panel-2 text-ds-text-2 hover:text-ds-text-1 num"
                        >
                          {v}x
                        </button>
                      ))}
                    </div>
                  </div>
                  <Input
                    type="number"
                    inputMode="numeric"
                    placeholder="留空则沿用交易所当前杠杆"
                    value={levInput}
                    disabled={busy}
                    onChange={(e) => setLevInput(e.target.value)}
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ds-text-2 mb-1">附带止盈价（可选）</label>
                  <Input
                    type="number"
                    inputMode="decimal"
                    placeholder="留空，可开仓后再设"
                    value={tpInput}
                    disabled={busy}
                    onChange={(e) => setTpInput(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-xs text-ds-text-2 mb-1">附带止损价（可选）</label>
                  <Input
                    type="number"
                    inputMode="decimal"
                    placeholder="留空，可开仓后再设"
                    value={slInput}
                    disabled={busy}
                    onChange={(e) => setSlInput(e.target.value)}
                  />
                </div>
              </div>

              {error && <div className="text-xs text-ds-down">{error}</div>}
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
