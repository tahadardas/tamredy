import {useEffect, useState} from 'react';
import {createBrowserUuid} from './browser_uuid';
import {getJson, msgOf, sendJson} from './session';
import {Panel, Table} from './ui';
import {fmtDate, Modal, useBusy} from './widgets';

const endpoint='/v1/admin/finance/billing-exceptions';
const statuses={OPEN:'تتطلب مراجعة مالية',RESOLVED:'مسافة مثبتة',WAIVED:'إعفاء موثق'};
type Exception = {
  id:string;request_id:string;nurse_name:string|null;invoice_number:string;
  currency_code:string;created_at:string;status:keyof typeof statuses;has_distance:boolean;
  resolution_reason:string|null;
};
type ExceptionPage = {items:Exception[];nextCursor:string|null};

export function BillingExceptions() {
  const [cursors,setCursors]=useState<Array<string|null>>([null]);
  const cursor=cursors.at(-1);
  const [result,setResult]=useState<ExceptionPage>();
  const [error,setError]=useState('');
  const [revision,refresh]=useState(0);
  const [selected,select]=useState<Exception>();
  useEffect(()=>{
    let current=true;
    setError('');
    setResult(undefined);
    const query=new URLSearchParams({limit:'20'});
    if (cursor) query.set('cursor',cursor);
    void getJson(`${endpoint}?${query}`).then(page=>{if(current)setResult(page);})
      .catch(error=>{if(current)setError(msgOf(error));});
    return ()=>{current=false;};
  },[cursor,revision]);

  return <Panel title="الحالات المالية غير المحسومة">
    {error && <p role="alert" className="err">{error}</p>}
    {!result && !error && <p role="status">جارٍ تحميل الحالات المالية…</p>}
    {result && <Table head={['الطلب','الممرض','الفاتورة','السبب','العملة','التاريخ','الحالة','']}
      emptyMessage="لا توجد حالات في هذه الصفحة."
      rows={result.items.map(row=>[
        <bdi>{row.request_id}</bdi>,row.nurse_name??'—',row.invoice_number,'مسافة التنقل غير محسومة',
        row.currency_code,fmtDate(row.created_at),statuses[row.status],
        <button className="pill" onClick={()=>select(row)}>عرض</button>,
      ])}/>}
    <div className="actions">
      <button className="pill" disabled={!cursor} onClick={()=>setCursors(value=>value.slice(0,-1))}>السابق</button>
      <button className="pill" disabled={!result?.nextCursor} onClick={()=>setCursors(value=>[...value,result!.nextCursor])}>التالي</button>
      <button className="pill" onClick={()=>refresh(value=>value+1)}>تحديث الحالات</button>
    </div>
    {selected && <ResolveException key={selected.id} row={selected} onClose={()=>select(undefined)}
      onSaved={()=>{select(undefined);refresh(value=>value+1);}}/>}
  </Panel>;
}

function ResolveException({row,onClose,onSaved}:{row:Exception;onClose:()=>void;onSaved:()=>void}) {
  const {busy,err,run}=useBusy();
  const [reason,setReason]=useState('');
  const [key,setKey]=useState(createBrowserUuid);
  return <Modal title="مراجعة بدل التنقل" onClose={onClose}>
    <p>{statuses[row.status]} · {row.currency_code}</p>
    {row.resolution_reason && <p>{row.resolution_reason}</p>}
    {err && <p role="alert" className="err">{err}</p>}
    {row.status==='OPEN' && <form onSubmit={event=>{
      event.preventDefault();
      if (busy || !reason.trim()) return;
      void run(async()=>{
        await sendJson('POST',`${endpoint}/${row.id}/resolve`,{
          action:row.has_distance?'VERIFIED_DISTANCE':'WAIVE',reason:reason.trim(),idempotencyKey:key,
        });
        onSaved();
      });
    }}>
      <p>{row.has_distance?'تُحتسب رسوم المسافة الموثّقة وفق سياسة الفاتورة الأصلية.'
        :'يمكن توثيق الإعفاء عندما لا توجد مسافة معتمدة.'}</p>
      <label>سبب المعالجة <textarea rows={3} maxLength={500} required value={reason} disabled={busy}
        onChange={event=>{setReason(event.target.value);setKey(createBrowserUuid());}}/></label>
      <button className="pill on" disabled={busy || !reason.trim()}>
        {row.has_distance?'تطبيق بدل المسافة':'توثيق الإعفاء'}
      </button>
    </form>}
  </Modal>;
}
