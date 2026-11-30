import {useEffect,useState} from 'react';
import {getJson,sendJson} from './session';
import {Table} from './ui';
import {fmtDate,Modal,useBusy} from './widgets';
import {RequestVisitRecord} from './request_visit_record';
import {statusConfig} from './pages';

type Beneficiary = {id:string;display_name:string;relationship:string;consent_status:string};
type Summary = {profile:{display_name:string|null;phone_e164:string;status:string;created_at:string;requests_count:number};
  contacts:{name:string;phone_e164:string;relationship:string;consent_state:string}[];beneficiaries:Beneficiary[]};
type RequestRow = {id:string;service_title:string;beneficiary_name:string;status:string;created_at:string;nurse_name:string|null;
  stars:number|null;behavior_notes:string|null;paid_amount:string|null;invoice_total:string|null;outstanding:string|null;
  invoice_number:string|null;invoice_status:string|null;currency_code:string;
  receipts:{id:string;amount:string;received:string;change:string|null;status:string;createdAt:string}[]|null};
type Health = {profile:{date_of_birth:string|null;gender:string|null;known_allergies:string[];chronic_conditions:string[];
  current_medications:unknown[];care_notes:string|null;emergency_contact_phone:string|null};
  observations:{id:string;name_ar:string;numeric_value:string;unit:string;notes:string|null;measured_at:string;verification_status:string}[];
  notes:{id:string;clinical_notes:string;patient_response:string|null;followup_recommendations:string|null;submitted_at:string}[];hasMore:boolean};

const receiptStatus:Record<string,string> = {CONFIRMED:'مؤكد',PENDING_CONFIRMATION:'بانتظار التأكيد',DISPUTED:'متنازع عليه'};
const invoiceStatus:Record<string,string> = {ISSUED:'صادرة',PAID:'مسددة',PARTIALLY_PAID:'مدفوعة جزئيًا',VOID:'ملغاة'};
const consentState:Record<string,string> = {ACCEPTED:'موافق',PENDING:'بانتظار الموافقة',DECLINED:'رفض الموافقة',REVOKED:'سُحبت الموافقة'};

function money(value:string|null,currency:string) { return value===null ? '—' : <bdi dir="ltr">{value} {currency}</bdi>; }

function PatientHealth({patient,beneficiary}:{patient:string;beneficiary:Beneficiary}) {
  const [reason,setReason] = useState('');
  const [data,setData] = useState<Health>();
  const [page,setPage] = useState(1);
  const {busy,err,run} = useBusy();
  const load = (next:number) => run(async () => {
    const result = await sendJson('POST',`/v1/admin/patients/${patient}/beneficiaries/${beneficiary.id}/health-access`,{purpose:reason.trim(),page:next});
    setData(result);setPage(next);
  });
  if (beneficiary.consent_status !== 'GRANTED') return <p>السجل الصحي يتطلب موافقة المستفيد.</p>;
  return <section>
    <h3>السجل الصحي — {beneficiary.display_name}</h3>
    <label>سبب الاطلاع على السجل<input value={reason} maxLength={300} disabled={busy} onChange={e=>{setReason(e.target.value);setData(undefined);}}/></label>
    <button className="pill" disabled={busy||reason.trim().length<8} onClick={()=>void load(1)}>عرض السجل وتسجيل الاطلاع</button>
    {err && <p role="alert" className="err">{err}</p>}
    {data && <>
      <dl>
        <dt>تاريخ الميلاد</dt><dd>{data.profile.date_of_birth??'—'}</dd>
        <dt>الجنس</dt><dd>{data.profile.gender==='MALE'?'ذكر':data.profile.gender==='FEMALE'?'أنثى':'—'}</dd>
        <dt>هاتف الطوارئ للمستفيد</dt><dd><bdi dir="ltr">{data.profile.emergency_contact_phone??'—'}</bdi></dd>
        <dt>الحساسيات</dt><dd>{data.profile.known_allergies.join('، ')||'—'}</dd>
        <dt>الأمراض المزمنة</dt><dd>{data.profile.chronic_conditions.join('، ')||'—'}</dd>
        <dt>الأدوية</dt><dd>{data.profile.current_medications.length ? <ul>{data.profile.current_medications.map((med,index)=><li key={index}>{typeof med==='string'?med:med&&typeof med==='object'?Object.values(med).filter(v=>typeof v==='string'||typeof v==='number').join(' · '):'—'}</li>)}</ul> : '—'}</dd>
        <dt>ملاحظات الرعاية</dt><dd>{data.profile.care_notes||'—'}</dd>
      </dl>
      <h4>القياسات</h4>
      {data.observations.length ? <Table head={['التاريخ','القياس','القيمة','ملاحظات']} rows={data.observations.map(o=>[
        fmtDate(o.measured_at),o.name_ar,`${o.numeric_value} ${o.unit}`,o.notes??'—',
      ])}/> : <p>لا قياسات في هذه الصفحة.</p>}
      <h4>ملاحظات الزيارات</h4>
      {data.notes.length ? data.notes.map(n=><details key={n.id}><summary>{fmtDate(n.submitted_at)}</summary>
        <p style={{whiteSpace:'pre-wrap'}}>{n.clinical_notes}</p>{n.patient_response&&<p>استجابة المريض — {n.patient_response}</p>}
        {n.followup_recommendations&&<p>توصيات المتابعة — {n.followup_recommendations}</p>}</details>) : <p>لا ملاحظات زيارات في هذه الصفحة.</p>}
      <div className="actions"><button className="pill" disabled={busy||page===1} onClick={()=>void load(page-1)}>السابق</button>
        <button className="pill" disabled={busy||!data.hasMore} onClick={()=>void load(page+1)}>التالي</button></div>
    </>}
  </section>;
}

export function PatientRecord({patient,name,onClose}:{patient:string;name:string;onClose:()=>void}) {
  const [summary,setSummary] = useState<Summary>();
  const [requests,setRequests] = useState<RequestRow[]>();
  const [cursor,setCursor] = useState<string|null>(null);
  const [opened,setOpened] = useState<RequestRow>();
  const [health,setHealth] = useState<Beneficiary>();
  const {busy,err,run} = useBusy();
  const base = `/v1/admin/patients/${patient}`;
  const loadRequests = async (before?:string) => {
    const next = await getJson(`${base}/requests${before ? '?before='+encodeURIComponent(before) : ''}`);
    setRequests(previous=>before ? [...(previous??[]),...next.items] : next.items);
    setCursor(next.nextCursor);
  };
  const load = () => run(async () => {const profile = await getJson(base);setSummary(profile);await loadRequests();});
  useEffect(()=>{void load();},[base]);
  return <Modal title={`ملف المريض — ${name}`} maxWidth={1220} onClose={onClose}>
    {err && <p role="alert" className="err">{err} <button className="pill" onClick={()=>void load()}>إعادة التحميل</button></p>}
    {!summary && !err && <p role="status">جارٍ تحميل الملف…</p>}
    {summary && <>
      <p><bdi dir="ltr">{summary.profile.phone_e164}</bdi> · سُجّل في {fmtDate(summary.profile.created_at)} · {summary.profile.status==='ACTIVE'?'نشط':'غير نشط'}</p>
      <h3>جهات الطوارئ المسجّلة</h3>
      {summary.contacts.length ? <Table head={['الاسم','صلة القرابة','الهاتف','حالة الموافقة']} rows={summary.contacts.map(c=>[
        c.name,c.relationship,<bdi key="phone" dir="ltr">{c.phone_e164}</bdi>,consentState[c.consent_state]??c.consent_state,
      ])}/> : <p>لا جهات اتصال مسجّلة.</p>}
      <h3>المستفيدون والسجل الصحي</h3>
      {summary.beneficiaries.map(b=><button className="pill" key={b.id} onClick={()=>setHealth(b)}>{b.display_name}</button>)}
      {health && <PatientHealth key={health.id} patient={patient} beneficiary={health}/>}
      <h3>الطلبات ({summary.profile.requests_count})</h3>
      {requests?.length ? <Table head={['تاريخ الطلب','الخدمة والمستفيد','الحالة','الممرض','تقييم المريض','الفاتورة','المسدّد','المتبقي','']} rows={requests.map(r=>[
        fmtDate(r.created_at),`${r.service_title} · ${r.beneficiary_name}`,statusConfig[r.status]?.label??r.status,r.nurse_name??'—',
        r.stars===null?'—':`${r.stars}/5`,money(r.invoice_total,r.currency_code),money(r.paid_amount,r.currency_code),money(r.outstanding,r.currency_code),
        <button key="detail" className="pill" onClick={()=>setOpened(r)}>تفاصيل الطلب</button>,
      ])}/> : requests && <p>لا توجد طلبات مسجلة.</p>}
      {cursor && <button className="pill" disabled={busy} onClick={()=>void run(()=>loadRequests(cursor))}>طلبات أقدم</button>}
      {opened && <section key={opened.id}>
        <h3>{opened.service_title} — {fmtDate(opened.created_at)}</h3>
        <p>{opened.invoice_number ? `الفاتورة رقم ${opened.invoice_number} · ${invoiceStatus[opened.invoice_status??'']??'—'}` : 'لا توجد فاتورة مسجّلة'}</p>
        {opened.behavior_notes && <p>تعليق التقييم — {opened.behavior_notes}</p>}
        <h4>إيصالات التحصيل</h4>
        {opened.receipts?.length ? <Table head={['وقت التسجيل','المبلغ المستلم','المبلغ المطبق','الباقي المعاد','الحالة']} rows={opened.receipts.map(r=>[
          fmtDate(r.createdAt),money(r.received,opened.currency_code),money(r.amount,opened.currency_code),money(r.change,opened.currency_code),receiptStatus[r.status]??r.status,
        ])}/> : <p>لا توجد إيصالات تحصيل مسجّلة.</p>}
        <RequestVisitRecord id={opened.id}/>
      </section>}
    </>}
  </Modal>;
}
