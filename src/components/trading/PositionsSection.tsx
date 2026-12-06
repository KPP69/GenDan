import React, { useState } from "react";
import {
  Badge,
  Button,
  ConfirmDialog,
  DataTable,
  Icon,
  SymbolLabel,
  tdClsCompactLeft,
  tdClsCompactRight,
  trCls,
} from "../ui";
import { displaySymbol } from "../../lib/symbol";
import { fmtPrice, fmtQty } from "../../lib/format";
import type { OrderInfo } from "../../lib/types";
import {
  protectionFor,
  statusTone,
  tpslLabel,
  STATUS_LABEL,
  type PositionRow,
} from "../../hooks/useTradingData";

const HEADERS = ["交易所 / 账户", "标的", "方向 / 止盈止损", "数量", "开仓价 → 标记价", "未实现盈亏", "操作"];
const COL_WIDTHS = ["14%", "11%", "16%", "10%", "18%", "10%", "21%"];
const COL_ALIGNS = ["left", "left", "left", "right", "right", "right", "right"] as const;

function fmtSignedPnl(pnl: number): { text: string; cls: string } {
  const norm = Math.abs(pnl) < 0.005 ? 0 : pnl;
  const cls = norm > 0 ? "text-ds-up" : norm < 0 ? "text-ds-down" : "text-ds-text-2";
  const text = `${norm > 0 ? "+" : ""}${norm.toFixed(2)}`;
  return { text, cls };
}

export default function PositionsSection({
  positions,
  openOrders,
  tradable,
  degraded,
  labelOf,
  venueName,
  expandedKey,
  onToggleExpand,
  onAdd,
  onClose,
  onLeverage,
  onProtect,
  cancelingId,
  onCancelOrder,
}: {
  positions: PositionRow[];
  openOrders: OrderInfo[];
  tradable: Set<string>;
  degraded: boolean;
  labelOf: (accountId: string) => string;
  venueName: (id: string) => string;
  expandedKey: string | null;
  onToggleExpand: (key: string) => void;
  onAdd: (p: PositionRow) => void;
  onClose: (p: PositionRow) => void;
  onLeverage: (p: PositionRow) => void;
  onProtect: (p: PositionRow) => void;
  cancelingId: string | null;
  onCancelOrder: (o: OrderInfo) => void;
}) {
  const [pendingCancel, setPendingCancel] = useState<OrderInfo | null>(null);
  const positionKey = (p: PositionRow) => `${p.accountId}:${p.symbol}`;
  const canTrade = (p: PositionRow) => tradable.has(p.adapterId) && Math.abs(p.qty) > 0;

  return (
    <div>
      {degraded && (
        <div className="text-xs text-ds-text-3 mb-2">数据降级：REST 兜底</div>
      )}
      <DataTable
        headers={HEADERS}
        minWidth={900}
        colWidths={COL_WIDTHS}
        colAligns={[...COL_ALIGNS]}
        emptyText="暂无真实持仓 — 连接账户后，交易所同步到的当前持仓会显示在这里，也可点击上方「开仓」直接下单。"
      >
        {positions.length === 0
          ? undefined
          : positions.map((p) => {
              const key = positionKey(p);
              const isExpanded = expandedKey === key;
              const prot = protectionFor(p.accountId, p.symbol, openOrders, p);
              const act = canTrade(p);
              const pnlFmt = fmtSignedPnl(p.unrealizedPnl);
              const hasProt = prot.tp != null || prot.sl != null;

              return (
                <React.Fragment key={key}>
                  <tr
                    className={`${trCls} cursor-pointer`}
                    tabIndex={0}
                    onClick={() => onToggleExpand(key)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.target === e.currentTarget) {
                        e.preventDefault();
                        onToggleExpand(key);
                      }
                    }}
                  >
                    <td className={`${tdClsCompactLeft} whitespace-nowrap`}>
                      <div className="text-ds-text-1 truncate">{venueName(p.adapterId)}</div>
                      <div className="text-[11px] text-ds-text-3 truncate">{labelOf(p.accountId)}</div>
                    </td>
                    <td className={tdClsCompactLeft}>
                      <SymbolLabel symbol={p.symbol} exchangeId={p.adapterId} />
                    </td>
                    <td className={`${tdClsCompactLeft} whitespace-nowrap`}>
                      <span className="inline-flex items-center gap-1.5">
                        <Badge tone={p.side === "long" ? "up" : "down"}>
                          {p.side === "long" ? "多" : "空"}
                        </Badge>
                        {hasProt && (
                          <span
                            className="num text-[11px] text-ds-text-2 hover:text-ds-text-1"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (act) onProtect(p);
                            }}
                            title="点击编辑止盈止损"
                          >
                            <span className={prot.tp != null ? "text-ds-up" : "text-ds-text-3"}>
                              {prot.tp != null ? fmtPrice(prot.tp) : "—"}
                            </span>
                            <span className="text-ds-text-3 mx-0.5">/</span>
                            <span className={prot.sl != null ? "text-ds-down" : "text-ds-text-3"}>
                              {prot.sl != null ? fmtPrice(prot.sl) : "—"}
                            </span>
                          </span>
                        )}
                      </span>
                    </td>
                    <td className={`${tdClsCompactRight} whitespace-nowrap`}>
                      {fmtQty(Math.abs(p.qty))}
                    </td>
                    <td className={`${tdClsCompactRight} whitespace-nowrap`}>
                      <span className="text-ds-text-1">{fmtPrice(p.entryPrice)}</span>
                      <span className="text-ds-text-3 mx-1">→</span>
                      <span className="text-ds-text-2">{fmtPrice(p.markPrice)}</span>
                    </td>
                    <td className={`${tdClsCompactRight} whitespace-nowrap ${pnlFmt.cls}`}>
                      {pnlFmt.text}
                    </td>
                    <td
                      className="text-right px-2.5 py-2 whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="inline-flex items-center justify-end gap-1">
                        <Button variant="ghost" size="sm" disabled={!act} onClick={() => onAdd(p)}>
                          加仓
                        </Button>
                        <Button variant="ghost" size="sm" disabled={!act} onClick={() => onClose(p)}>
                          平仓
                        </Button>
                        <Button variant="ghost" size="sm" disabled={!act} onClick={() => onLeverage(p)}>
                          杠杆
                        </Button>
                        <Button variant="ghost" size="sm" disabled={!act} onClick={() => onProtect(p)}>
                          止盈止损
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={isExpanded ? "收起保护单" : "展开保护单"}
                          aria-expanded={isExpanded}
                          onClick={() => onToggleExpand(key)}
                        >
                          <Icon
                            name="chevron-down"
                            size={14}
                            className={`transition-transform duration-ds-fast ease-ds-out ${isExpanded ? "rotate-180" : ""}`}
                          />
                        </Button>
                      </span>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr className="border-t border-ds-line bg-ds-bg-2">
                      <td colSpan={7} className="px-4 py-3 text-left">
                        <div className="flex items-center justify-between mb-2">
                          <span className="font-semibold text-xs text-ds-text-2">当前止盈止损保护单</span>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!act}
                            onClick={() => onProtect(p)}
                          >
                            {prot.orders.length > 0 ? "修改止盈止损" : "设置止盈止损"}
                          </Button>
                        </div>
                        {prot.orders.length === 0 ? (
                          <div className="py-1 text-xs text-ds-text-3">
                            当前无保护单，可随时点击「止盈止损」自行设置。
                          </div>
                        ) : (
                          <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-left">
                              <thead>
                                <tr className="border-b border-ds-line text-xs text-ds-text-3">
                                  <th className="py-1.5 pr-3 font-medium">订单号</th>
                                  <th className="py-1.5 pr-3 font-medium">类型</th>
                                  <th className="py-1.5 pr-3 font-medium text-right">触发价</th>
                                  <th className="py-1.5 pr-3 font-medium text-right">数量</th>
                                  <th className="py-1.5 pr-3 font-medium">状态</th>
                                  <th className="py-1.5 font-medium text-right">操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {prot.orders.map((o) => {
                                  const oid = o.orderId || o.clientOrderId;
                                  const isCanceling = cancelingId === oid;
                                  return (
                                    <tr
                                      key={oid}
                                      className="border-b border-ds-line/60 last:border-b-0 text-[13px] text-ds-text-1"
                                    >
                                      <td className="py-1.5 pr-3 num whitespace-nowrap">{oid}</td>
                                      <td className="py-1.5 pr-3 whitespace-nowrap">
                                        <Badge tone={tpslLabel(o, p) === "tp" ? "up" : "down"}>
                                          {tpslLabel(o, p) === "tp" ? "止盈" : "止损"}
                                        </Badge>
                                      </td>
                                      <td className="py-1.5 pr-3 num text-right whitespace-nowrap">
                                        {fmtPrice(o.triggerPx)}
                                      </td>
                                      <td className="py-1.5 pr-3 num text-right whitespace-nowrap">
                                        {fmtQty(o.quantity)}
                                      </td>
                                      <td className="py-1.5 pr-3 whitespace-nowrap">
                                        <Badge tone={statusTone(o.status)}>
                                          {STATUS_LABEL[o.status] ?? o.status}
                                        </Badge>
                                      </td>
                                      <td className="py-1.5 text-right whitespace-nowrap">
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          disabled={isCanceling}
                                          onClick={() => setPendingCancel(o)}
                                        >
                                          {isCanceling ? "撤单中…" : "撤单"}
                                        </Button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
      </DataTable>

      <ConfirmDialog
        open={pendingCancel != null}
        title="确认撤单"
        confirmText="确认撤单"
        message={
          pendingCancel && (
            <div className="text-[13px]">
              {displaySymbol(pendingCancel.symbol)} · 触发价 {fmtPrice(pendingCancel.triggerPx)}
            </div>
          )
        }
        onConfirm={() => {
          if (pendingCancel) {
            const o = pendingCancel;
            setPendingCancel(null);
            onCancelOrder(o);
          }
        }}
        onCancel={() => setPendingCancel(null)}
      />
    </div>
  );
}
