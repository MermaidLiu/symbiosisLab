"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/layout/PageHeader";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { InstrumentFormModal } from "@/components/instruments/InstrumentFormModal";
import { ImportInstrumentModal } from "@/components/instruments/ImportInstrumentModal";
import { useLocale } from "@/components/providers/LocaleProvider";
import { useAuth } from "@/context/AuthContext";
import { useData } from "@/context/DataContext";
import { canManageInstruments, canSuperviseInstruments } from "@/lib/roles";
import {
  deriveInstrumentDisplayStatus,
  instrumentDisplayName,
  instrumentImageUrl,
  normalizeInstrument,
} from "@/lib/instruments";
import { getUsers } from "@/lib/storage/db";
import { displayName } from "@/lib/users";

export default function InstrumentsPage() {
  const { t, isZh } = useLocale();
  const { user } = useAuth();
  const { instruments, bookings } = useData();
  const [query, setQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const canManage = user ? canManageInstruments(user.roles) : false;
  const canImport = user ? canSuperviseInstruments(user.roles) : false;
  const users = getUsers();
  const s = t.dashboard.student;

  const filtered = useMemo(() => {
    const q = query.toLowerCase();
    const list = instruments.map((i) => normalizeInstrument(i));
    if (!q) return list;
    return list.filter(
      (i) =>
        i.name.toLowerCase().includes(q) ||
        i.nameEn.toLowerCase().includes(q) ||
        i.model.toLowerCase().includes(q) ||
        i.location.toLowerCase().includes(q)
    );
  }, [instruments, query]);

  function opsLabel(code: string) {
    if (code === "idle") return s.opsIdle;
    if (code === "in_use") return s.opsInUse;
    if (code === "training") return s.opsTraining;
    if (code === "maintenance") return s.opsMaintenance;
    if (code === "retired") return s.opsRetired;
    return code;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        title={t.instruments.title}
        action={
          user ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setWalletOpen(v => !v)}>◈ Token 钱包</Button>
              {canImport && (
                <Button variant="outline" onClick={() => setImportOpen(true)}>
                  {t.instruments.importCsv}
                </Button>
              )}
              {canManage && (
                <Button variant="secondary" onClick={() => setAddOpen(true)}>
                  {t.instruments.add}
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      <div className="fluent-mica-bg min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-4 pb-24 md:p-6">
        {walletOpen && <section aria-label="Token 钱包方案预览" className="mb-5 rounded-2xl border border-violet-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-semibold tracking-wide text-violet-600">TOKEN WALLET</p><h2 className="mt-1 text-lg font-bold text-slate-900">仪器预约钱包</h2><p className="mt-1 text-sm text-slate-500">金币优先预约技术员，银币用于普通预约。</p></div><span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800">功能预览 · 尚未启用</span></div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2"><div className="rounded-xl border border-amber-200 bg-amber-50 p-4"><p className="text-sm font-semibold text-amber-900">金币 · 优先预约</p><p className="mt-2 text-2xl font-bold text-amber-900">—</p><p className="mt-1 text-xs text-amber-800">余额待接入，适用于不可替代的技术员任务</p></div><div className="rounded-xl border border-slate-200 bg-slate-50 p-4"><p className="text-sm font-semibold text-slate-700">银币 · 普通预约</p><p className="mt-2 text-2xl font-bold text-slate-700">—</p><p className="mt-1 text-xs text-slate-500">余额待接入，用于普通技术员预约</p></div></div>
          <div className="mt-4 grid gap-2 text-sm text-slate-600 sm:grid-cols-3"><p>技术员每日上限：8 小时</p><p>技术员每周上限：40 小时</p><p>未用额度跨周保留：50%</p></div>
          {user?.roles.includes("super_admin") && <div className="mt-4 rounded-xl border border-violet-200 bg-violet-50 p-4"><div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="font-semibold text-violet-900">Token 分配管理</h3><p className="mt-1 text-sm text-violet-700">查看学生额度与消耗，并管理技术员金币、银币工作量。</p></div><button type="button" disabled className="rounded-lg bg-violet-300 px-4 py-2 text-sm text-white" title="分配功能尚未接入">分配 Token（开发中）</button></div><div className="mt-3 grid gap-3 sm:grid-cols-3"><div className="rounded-lg bg-white p-3 text-sm text-slate-600">学生金币配额 <strong className="float-right">—</strong></div><div className="rounded-lg bg-white p-3 text-sm text-slate-600">学生银币配额 <strong className="float-right">—</strong></div><div className="rounded-lg bg-white p-3 text-sm text-slate-600">技术员工作量 <strong className="float-right">—</strong></div></div><p className="mt-2 text-xs text-violet-700">预览界面：分配、余额和明细尚未接入实际数据。</p></div>}
          <p className="mt-4 rounded-lg bg-violet-50 p-3 text-sm text-violet-800">此处为汇报用方案预览，实际余额、预约扣退和优先级尚未接入。学生自行使用仪器的时长将单独记录。</p>
        </section>}
        <div className="mb-4 max-w-md">
          <Input
            placeholder={t.common.searchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {filtered.length === 0 ? (
          <p className="text-sm text-lab-muted">{t.common.noResults}</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((inst) => {
              const owner = users.find((u) => u.id === inst.contactUserId);
              const img = instrumentImageUrl(inst.imageId);
              const display = deriveInstrumentDisplayStatus(inst, bookings, 0);
              return (
                <Link key={inst.id} href={`/instruments/${inst.id}`}>
                  <Card className="h-full overflow-hidden transition-all hover:border-thu hover:shadow-md">
                    {img ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={img}
                        alt=""
                        className="mb-3 h-36 w-full rounded-lg object-cover"
                      />
                    ) : (
                      <div className="mb-3 flex h-36 items-center justify-center rounded-lg bg-[#F3EAF7] text-xs text-lab-muted">
                        {t.instruments.image}
                      </div>
                    )}
                    <div className="mb-2 flex items-start justify-between gap-2">
                      <h3 className="font-semibold text-thu">{instrumentDisplayName(inst, isZh)}</h3>
                      <span className="shrink-0 rounded-full bg-thu/10 px-2 py-0.5 text-[10px] font-medium text-thu">
                        {opsLabel(display)}
                      </span>
                    </div>
                    <p className="text-xs text-lab-muted">
                      {t.instruments.model}: {inst.model}
                    </p>
                    <p className="mt-1 text-xs text-lab-muted">
                      {t.common.location}: {inst.location}
                    </p>
                    <p className="mt-2 text-xs">
                      <span className="text-lab-muted">{t.instruments.owner}: </span>
                      <span className="font-medium text-thu">
                        {owner ? displayName(owner) : "—"}
                      </span>
                    </p>
                    <p className="mt-2 text-xs text-lab-muted">
                      {inst.trainingRequired
                        ? t.instruments.trainingRequired
                        : t.instruments.trainingNotRequired}
                      <span className="ml-2">
                        · {inst.minBookingHours}–{inst.maxBookingHours} {t.instruments.hours}
                      </span>
                    </p>
                  </Card>
                </Link>
              );
            })}
          </div>
        )}
      </div>

      <InstrumentFormModal open={addOpen} onClose={() => setAddOpen(false)} />
      <ImportInstrumentModal open={importOpen} onClose={() => setImportOpen(false)} />
    </div>
  );
}
