import {useEffect, useState} from 'react';
import type {Live} from './pages';
import {getJson} from './session';
import {Panel, Table} from './ui';
import {BillingExceptions} from './billing_exceptions';

type Amounts = {debit: string; credit: string};
type LedgerLeg = Amounts & {id: string; account: string; name: string | null};
type CurrencyTotal = Amounts & {currency: string; legs: LedgerLeg[]};
type LedgerPage = {
  items: Array<{
    id: string;
    created_at: string;
    transaction_type: string;
    reference_type: string;
    reference_id: string | null;
    reversal_of_transaction_id: string | null;
    balanced: boolean;
    currency_totals: CurrencyTotal[];
  }>;
  nextCursor: string | null;
};

const postedAt = new Intl.DateTimeFormat('ar-SY', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Damascus',
});

function LedgerLegs({totals, side}: {totals: CurrencyTotal[]; side: keyof Amounts}) {
  return totals.flatMap(({currency, legs}) => legs
    .filter(leg => !/^0(?:\.0+)?$/.test(leg[side]))
    .map(leg => <div key={leg.id}>
      {leg.name ?? leg.account} <bdi>{leg[side]} {currency}</bdi>
    </div>));
}

export function LedgerAudit({live}: {live: Live}) {
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const [page, setPage] = useState<LedgerPage | null>(null);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const cursor = cursors.at(-1);
  useEffect(() => {
    let active = true;
    setPage(null);
    setError('');
    const params = new URLSearchParams({limit: '20'});
    if (cursor) params.set('cursor', cursor);
    getJson(`/v1/admin/finance/ledger?${params}`).then(result => {
      if (active) setPage(result);
    }).catch(error => {
      if (active) setError((error as Error).message);
    });
    return () => {active = false;};
  }, [cursor, revision, live.token]);

  const next = page?.nextCursor;
  const flagged = page?.items.filter(item => !item.balanced).length;
  return <><BillingExceptions/><Panel title="دفتر الأستاذ المالي المزدوج">
    <div className="toolbar">
      {page?.items.length ? <span>القيود في هذه الصفحة {page.items.length}، وتحتاج إلى مراجعة {flagged}</span> : null}
      <button className="pill" onClick={() => {setCursors([null]); refresh(value => value + 1);}}>تحديث القيود</button>
    </div>
    {error && <p className="hint err" role="alert">تعذر تحميل قيود دفتر الأستاذ. {error}</p>}
    {!page && !error && <p role="status">جارٍ تحميل قيود دفتر الأستاذ…</p>}
    {page && <Table head={['رقم القيد', 'التاريخ والوقت', 'النوع والمرجع', 'الحسابات المدينة',
      'الحسابات الدائنة', 'الإجماليات لكل عملة', 'التوازن']}
      emptyMessage={cursor ? 'لا توجد قيود أخرى.' : 'لا توجد قيود محاسبية مرحّلة.'}
      rows={page.items.map(entry => [
        <code dir="ltr">{entry.id}</code>,
        postedAt.format(new Date(entry.created_at)),
        <div><bdi>{entry.transaction_type}</bdi>
          <div><bdi>{entry.reference_type} {entry.reference_id}</bdi></div>
          {entry.reversal_of_transaction_id && <div>عكس القيد <bdi>{entry.reversal_of_transaction_id}</bdi></div>}
        </div>,
        entry.currency_totals.length ? <LedgerLegs totals={entry.currency_totals} side="debit"/> : '—',
        entry.currency_totals.length ? <LedgerLegs totals={entry.currency_totals} side="credit"/> : '—',
        entry.currency_totals.length ? entry.currency_totals.map(total => <div key={total.currency}>
          <bdi>{total.currency}</bdi> · مدين <bdi>{total.debit}</bdi> · دائن <bdi>{total.credit}</bdi>
        </div>) : '—',
        <span className={entry.balanced ? 'chip' : 'chip bad'}>
          {entry.balanced ? 'متوازن' : entry.currency_totals.length ? 'غير متوازن' : 'بلا أطراف قيد'}
        </span>,
      ])}/>}
    {(cursors.length > 1 || next) && <div className="actions">
      <button className="pill" disabled={cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>السابق</button>
      <button className="pill" disabled={!next} onClick={() => {if (next) setCursors(previous => [...previous, next]);}}>التالي</button>
    </div>}
  </Panel></>;
}
