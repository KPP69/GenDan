import React, { useEffect, useState } from "react";
import { Button, Input, Modal } from "../ui";
import { displaySymbol } from "../../lib/symbol";
import { api } from "../../lib/tauri";
import type { PositionRow } from "../../hooks/useTradingData";
import { toast } from "../../store/useToastStore";

const PRESETS = [1, 2, 3, 5, 10, 20, 50] as const;

export default function LeverageModal({
  target,
  venueName,
  onClose,
  onUpdated,
}: {
  target: PositionRow | null;
  venueName: (id: string) => string;
  onClose: () => void;
  onUpdated: () => void;
}) {
  const [levInput, setLevInput] = useState("10");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!target) return;
    setLevInput("10");
    setError(undefined);
  }, [target]);

  const submit = async () => {
    if (!target || busy) return;
    const lev = Math.floor(Number(levInput));
    if (!Number.isFinite(lev) || lev < 1 || lev > 100) {
      setError("杠杆倍数须为 1 ~ 100 之间的整数");
      return;
    }
    setError(undefined);
    setBusy(true);
    try {
      const updated = await api.setLeverage(target.accountId, target.symbol, lev);
      toast.success(`${displaySymbol(target.symbol)} 杠杆已调整为 ${updated}x`);
      onUpdated();
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={target != null}
      title="调整杠杆"
      onClose={() => {
        if (!busy) onClose();
      }}
      widthClass="w-[400px]"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>
            确认调整
          </Button>
        </>
      }
    >
      {target && (
        <div className="space-y-4 pb-1">
          <div className="flex items-center justify-between text-xs text-ds-text-2">
            <span className="text-sm font-semibold text-ds-text-1 num">
              {displaySymbol(target.symbol)}
            </span>
            <span>{venueName(target.adapterId)}</span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((v) => {
              const active = Number(levInput) === v;
              return (
                <button
                  key={v}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setLevInput(String(v));
                    setError(undefined);
                  }}
                  className={
                    "px-2.5 py-1 text-xs rounded-ds-xs border transition-colors num " +
                    (active
                      ? "border-ds-accent bg-ds-accent-soft/15 text-ds-text-1 font-medium"
                      : "border-ds-line bg-ds-panel-2 text-ds-text-2 hover:text-ds-text-1 hover:bg-ds-hover")
                  }
                >
                  {v}x
                </button>
              );
            })}
          </div>

          <div>
            <label className="block text-xs text-ds-text-2 mb-1">自定义倍数（1 - 100x）</label>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={100}
              value={levInput}
              disabled={busy}
              error={error}
              onChange={(e) => setLevInput(e.target.value)}
            />
          </div>
        </div>
      )}
    </Modal>
  );
}
