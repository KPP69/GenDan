import React, { useEffect, useState } from "react";
import { Button, Input, Modal, SegmentedControl } from "../ui";
import { fmtPrice, fmtQty } from "../../lib/format";
import { displaySymbol } from "../../lib/symbol";
import { api } from "../../lib/tauri";
import { bookFresh, closePrice, type CloseTarget } from "../../hooks/useTradingData";
import { useLiveStore } from "../../store/useLiveStore";
import { toast } from "../../store/useToastStore";

const PRESET_PCTS = [25, 50, 75, 100] as const;

/** Close / partial-reduce modal supporting Market (IOC) & Limit reduce-only orders. */
export default function CloseConfirm({
  target,
  onClose,
  onSuccess,
}: {
  target: CloseTarget | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [mode, setMode] = useState<"ioc" | "limit">("ioc");
  const [qtyInput, setQtyInput] = useState("");
  const [priceInput, setPriceInput] = useState("");
  const [qtyError, setQtyError] = useState<string | undefined>(undefined);
  const [priceError, setPriceError] = useState<string | undefined>(undefined);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (!target) return;
    setMode("ioc");
    setQtyInput(String(target.qty));
    setPriceInput(target.markPrice > 0 ? String(target.markPrice) : "");
    setQtyError(undefined);
    setPriceError(undefined);
  }, [target]);

  const applyPct = (pct: number) => {
    if (!target) return;
    if (pct === 100) {
      setQtyInput(String(target.qty));
    } else {
      const v = Number((target.qty * (pct / 100)).toPrecision(8));
      setQtyInput(String(v));
    }
    setQtyError(undefined);
  };

  const confirm = async () => {
    if (!target || closing) return;
    const qty = qtyInput.trim() === "" ? target.qty : Number(qtyInput);
    if (!Number.isFinite(qty) || qty <= 0) {
      setQtyError("数量必须大于 0");
      return;
    }
    if (qty > target.qty * 1.000001) {
      setQtyError(`不能超过持仓 ${fmtQty(target.qty)}`);
      return;
    }
    setQtyError(undefined);

    let px: number | null = null;
    if (mode === "limit") {
      const parsed = Number(priceInput);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setPriceError("限价必须大于 0");
        return;
      }
      setPriceError(undefined);
      px = parsed;
    } else {
      const freshBook = useLiveStore.getState().books[`${target.adapterId}:${target.symbol}`];
      px = bookFresh(freshBook) ? closePrice(target, freshBook) : target.price;
      if (px == null || px <= 0) {
        toast.error("盘口未就绪，请切换到限价或稍后重试");
        return;
      }
    }

    setClosing(true);
    try {
      const info = await api.placeOrder({
        accountId: target.accountId,
        symbol: target.symbol,
        side: target.side === "long" ? "sell" : "buy",
        orderType: mode,
        quantity: Math.min(qty, target.qty),
        price: px,
        reduceOnly: true,
      });
      if (info.error) {
        toast.error(info.error);
      } else {
        const isFull = qty >= target.qty * 0.9999;
        toast.success(`${isFull ? "已提交全平" : "已提交减仓"}：${displaySymbol(target.symbol)} ${fmtQty(Math.min(qty, target.qty))}`);
      }
      onClose();
      onSuccess();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setClosing(false);
    }
  };

  return (
    <Modal
      open={target != null}
      title="减仓 / 平仓"
      onClose={() => {
        if (!closing) onClose();
      }}
      widthClass="w-[440px]"
      footer={
        <>
          <Button variant="secondary" disabled={closing} onClick={onClose}>
            取消
          </Button>
          <Button variant="danger" loading={closing} onClick={() => void confirm()}>
            确认提交
          </Button>
        </>
      }
    >
      {target && (
        <div className="space-y-4 pb-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-base font-semibold text-ds-text-1 num">
              {displaySymbol(target.symbol)} · {target.side === "long" ? "平多" : "平空"}
            </span>
            <SegmentedControl
              ariaLabel="平仓方式"
              options={[
                { value: "ioc", label: "市价 IOC" },
                { value: "limit", label: "限价" },
              ]}
              value={mode}
              onChange={(v) => setMode(v as "ioc" | "limit")}
            />
          </div>

          <div className="flex items-center justify-between text-xs text-ds-text-2">
            <span>
              当前持仓：<span className="num text-ds-text-1">{fmtQty(target.qty)}</span>
            </span>
            <span>
              标记价：<span className="num text-ds-text-1">{fmtPrice(target.markPrice)}</span>
            </span>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs text-ds-text-2">减仓 / 平仓数量</label>
              <div className="flex items-center gap-1">
                {PRESET_PCTS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    disabled={closing}
                    onClick={() => applyPct(pct)}
                    className="px-2 py-0.5 text-[11px] rounded-ds-xs border border-ds-line bg-ds-panel-2 text-ds-text-2 hover:text-ds-text-1 hover:bg-ds-hover transition-colors"
                  >
                    {pct === 100 ? "全部" : `${pct}%`}
                  </button>
                ))}
              </div>
            </div>
            <Input
              type="number"
              inputMode="decimal"
              placeholder={`最大 ${fmtQty(target.qty)}`}
              value={qtyInput}
              disabled={closing}
              error={qtyError}
              onChange={(e) => setQtyInput(e.target.value)}
            />
          </div>

          {mode === "limit" && (
            <div>
              <label className="block text-xs text-ds-text-2 mb-1">限价价格</label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="输入限价"
                value={priceInput}
                disabled={closing}
                error={priceError}
                onChange={(e) => setPriceInput(e.target.value)}
              />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
