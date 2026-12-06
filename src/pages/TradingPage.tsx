import React, { useLayoutEffect, useMemo, useState } from "react";
import { Button, RefreshButton, SegmentedControl, StatCard } from "../components/ui";
import {
  useTradingData,
  type CloseTarget,
  type PositionRow,
} from "../hooks/useTradingData";
import CloseConfirm from "../components/trading/CloseConfirm";
import LeverageModal from "../components/trading/LeverageModal";
import OpenOrderModal, { type OpenOrderMode } from "../components/trading/OpenOrderModal";
import OrdersSection from "../components/trading/OrdersSection";
import PositionsSection from "../components/trading/PositionsSection";
import ProtectionModal from "../components/trading/ProtectionModal";
import TradesSection from "../components/trading/TradesSection";
import { fmtUsd } from "../lib/format";
import { useShellActions } from "../store/useShellActions";

type Segment = "positions" | "open" | "fills";

export default function TradingPage() {
  const data = useTradingData();
  const [segment, setSegment] = useState<Segment>("positions");
  const [openModal, setOpenModal] = useState<OpenOrderMode | null>(null);
  const [closeTarget, setCloseTarget] = useState<CloseTarget | null>(null);
  const [leverageTarget, setLeverageTarget] = useState<PositionRow | null>(null);
  const [protectTarget, setProtectTarget] = useState<PositionRow | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const register = useShellActions((s) => s.register);
  const unregister = useShellActions((s) => s.unregister);
  const segmentOptions = useMemo(
    () => [
      { value: "positions", label: "持仓", count: data.positions.length },
      { value: "open", label: "委托", count: data.openOrders.length },
      { value: "fills", label: "成交", count: data.fills.length },
    ],
    [data.positions.length, data.openOrders.length, data.fills.length],
  );

  useLayoutEffect(() => {
    register("trading", {
      left: (
        <>
          <SegmentedControl
            ariaLabel="交易视图"
            options={segmentOptions}
            value={segment}
            onChange={(v) => setSegment(v as Segment)}
          />
          <RefreshButton loading={data.manualRefreshing} onClick={data.refreshManual} />
        </>
      ),
      right: (
        <Button
          variant="primary"
          size="sm"
          onClick={() => setOpenModal({ kind: "open" })}
        >
          + 开仓
        </Button>
      ),
    });
    return () => unregister("trading");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register, unregister, segment, segmentOptions, data.manualRefreshing, data.refreshManual]);

  const stats = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startMs = start.getTime();
    let volume = 0;
    let fees = 0;
    let fillCount = 0;
    for (const f of data.fills) {
      if (f.timestamp >= startMs) {
        volume += Math.abs(f.price * f.quantity);
        if (f.fee != null) fees += Math.abs(f.fee);
        fillCount++;
      }
    }
    const unrealized = data.positions.reduce((s, p) => s + p.unrealizedPnl, 0);
    return { volume, fees, fillCount, unrealized };
  }, [data.fills, data.positions]);

  const askClose = (p: PositionRow) => setCloseTarget(data.askClose(p));

  return (
    <div className="flex flex-col">
      <div className="grid grid-cols-3 gap-3 mb-4">
        <StatCard
          title="今日成交额"
          value={fmtUsd(stats.volume)}
          sub={`今日成交 ${stats.fillCount} 笔`}
          compact
        />
        <StatCard
          title="当前未实现盈亏"
          value={fmtUsd(stats.unrealized, true)}
          sub={`当前持仓 ${data.positions.length} 个`}
          tone={stats.unrealized > 0 ? "profit" : stats.unrealized < 0 ? "loss" : "default"}
          compact
        />
        <StatCard
          title="今日手续费"
          value={fmtUsd(stats.fees)}
          sub="按今日成交累计"
          compact
        />
      </div>

      {segment === "positions" && (
        <PositionsSection
          positions={data.positions}
          openOrders={data.openOrders}
          tradable={data.tradable}
          degraded={data.degraded}
          labelOf={data.labelOf}
          venueName={data.venueName}
          expandedKey={expandedKey}
          onToggleExpand={(key) => setExpandedKey((cur) => (cur === key ? null : key))}
          onAdd={(p) => setOpenModal({ kind: "add", position: p })}
          onClose={askClose}
          onLeverage={setLeverageTarget}
          onProtect={setProtectTarget}
          cancelingId={data.cancelingId}
          onCancelOrder={(o) => void data.cancel(o)}
        />
      )}

      {segment === "open" && (
        <OrdersSection
          openOrders={data.openOrders}
          tradeAccounts={data.tradeAccounts}
          loading={data.listsLoading}
          error={data.listsError}
          onRetry={data.refresh}
          labelOf={data.labelOf}
          venueName={data.venueName}
          cancelingId={data.cancelingId}
          onCancel={data.cancel}
        />
      )}

      {segment === "fills" && (
        <TradesSection
          fills={data.fills}
          records={data.records}
          loading={data.listsLoading}
          error={data.listsError}
          onRetry={data.refresh}
          labelOf={data.labelOf}
          venueName={data.venueName}
        />
      )}

      <OpenOrderModal
        mode={openModal}
        accounts={data.connectedTradeAccounts}
        venueName={data.venueName}
        onClose={() => setOpenModal(null)}
        onSuccess={data.refresh}
      />
      <CloseConfirm
        target={closeTarget}
        onClose={() => setCloseTarget(null)}
        onSuccess={data.refresh}
      />
      <LeverageModal
        target={leverageTarget}
        venueName={data.venueName}
        onClose={() => setLeverageTarget(null)}
        onUpdated={data.refresh}
      />
      <ProtectionModal
        target={protectTarget}
        openOrders={data.openOrders}
        onClose={() => setProtectTarget(null)}
        onSaved={data.refresh}
      />
    </div>
  );
}
