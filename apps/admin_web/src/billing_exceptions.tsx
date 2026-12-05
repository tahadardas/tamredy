import {useEffect, useState} from 'react';
import {createBrowserUuid} from './browser_uuid';
import {getJson, msgOf, sendJson} from './session';
import {Panel, Table} from './ui';
import {fmtDate, Modal, useBusy} from './widgets';

const endpoint='/v1/admin/finance/billing-exceptions';
const statuses={OPEN:'تتطلب مراجعة مالية',RESOLVED:'مسافة مثبتة',WAIVED:'إعفاء موثق'};
type Exception = {
  id:string;request_id:string;nurse_name:string|null;invoice_number:string;
  currency_code:string;created_at:string;status:keyof typeof statuses;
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

type Review = {
  status:Exception['status'];
  exceptionVersion:number;
  invoiceVersion:number;
  evidence:{source:'ASSIGNMENT_SNAPSHOT'|'TRUSTED_DEPARTURE';reference:string;
    distanceMeters:number;method:'GEODESIC_ROAD_FACTOR';roadFactor:number;digest:string}|null;
  preview:{distance:number;tax:number;due:number;rounding:number}|null;
  reviewedEvidence:{evidence_source:string;distance_m:number;reviewed_at:string;reason:string}|null;
  pricingPolicy:{distanceEnabled:boolean;freeKm:number|null;perKm:number|null;maxDistanceFee:number|null;
    taxEnabled:boolean;taxPercent:number|null;roundingStep:number};
};

function ResolveException({row,onClose,onSaved}:{row:Exception;onClose:()=>void;onSaved:()=>void}) {
  const {busy,err,run}=useBusy();
  const [reason,setReason]=useState('');
  const [key,setKey]=useState(createBrowserUuid);
  const [review,setReview]=useState<Review>();
  const [reviewError,setReviewError]=useState('');
  const [revision,refresh]=useState(0);
  useEffect(()=>{
    let current=true;
    setReview(undefined);
    setReviewError('');
    void getJson(`${endpoint}/${row.id}/review`).then((reply:Review)=>{if(current)setReview(reply);})
      .catch(error=>{if(current)setReviewError(msgOf(error));});
    return ()=>{current=false;};
  },[row.id,revision]);
  const evidence=review?.evidence;
  const policy=review?.pricingPolicy;
  const status=review?.status??row.status;
  return <Modal title="مراجعة بدل التنقل" onClose={onClose}>
    <p>{statuses[status]} · {row.currency_code}</p>
    {row.resolution_reason && <p>{row.resolution_reason}</p>}
    {review?.reviewedEvidence && <p>المسافة المعتمدة {review.reviewedEvidence.distance_m} متر · {fmtDate(review.reviewedEvidence.reviewed_at)}</p>}
    {reviewError && <p role="alert" className="err">{reviewError}</p>}
    {(reviewError || err) && <button className="pill" onClick={()=>{setKey(createBrowserUuid());refresh(value=>value+1);}}>إعادة تحميل المراجعة</button>}
    {err && <p role="alert" className="err">{err}</p>}
    {!review && !reviewError && <p role="status">جارٍ تحميل الأدلة وسياسة التسعير…</p>}
    {review && status==='OPEN' && <>
      {policy && <p>التسعير الأصلي · {policy.freeKm??'—'} كم مجانية · {policy.perKm??'—'} {row.currency_code} لكل كم
        · {policy.maxDistanceFee ? `سقف ${policy.maxDistanceFee} ${row.currency_code}` : 'بدون سقف'}
        · {policy.taxEnabled ? `ضريبة ${policy.taxPercent}%` : 'بدون ضريبة'} · التقريب إلى {policy.roundingStep}</p>}
      {evidence && <p>{evidence.source==='ASSIGNMENT_SNAPSHOT'?'لقطة الإسناد':'سجل الانطلاق الموثّق'}
        {' · '}{evidence.distanceMeters} متر · المسافة الجغرافية × {evidence.roadFactor} · مرجع <bdi>{evidence.reference}</bdi></p>}
      {review.preview && <p>بدل المسافة {review.preview.distance} · الضريبة {review.preview.tax}
        {' · '}التقريب {review.preview.rounding} · المبلغ الإضافي {review.preview.due} {row.currency_code}</p>}
      <form onSubmit={event=>{
        event.preventDefault();
        if (busy || !reason.trim()) return;
        void run(async()=>{
          await sendJson('POST',`${endpoint}/${row.id}/resolve`,{
            action:evidence?'VERIFIED_DISTANCE':'WAIVE',reason:reason.trim(),idempotencyKey:key,
            expectedExceptionVersion:review.exceptionVersion,expectedInvoiceVersion:review.invoiceVersion,
            ...(evidence ? {expectedEvidenceDigest:evidence.digest} : {}),
          });
          onSaved();
        });
      }}>
        <p>{evidence?'تُحتسب رسوم المسافة الموثّقة وفق سياسة الفاتورة الأصلية.'
          :'يمكن توثيق الإعفاء عندما لا توجد مسافة معتمدة.'}</p>
        <label>سبب المعالجة <textarea rows={3} maxLength={500} required value={reason} disabled={busy}
          onChange={event=>{setReason(event.target.value);setKey(createBrowserUuid());}}/></label>
        <button className="pill on" disabled={busy || !reason.trim()}>
          {evidence?'تطبيق بدل المسافة':'توثيق الإعفاء'}
        </button>
      </form>
    </>}
  </Modal>;
}
