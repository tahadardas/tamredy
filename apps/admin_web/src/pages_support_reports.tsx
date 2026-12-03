import {useEffect, useState} from 'react';
import {getJson, msgOf, sendJson} from './session';
import {Panel, Table} from './ui';
import {fmtDate, Modal, useBusy} from './widgets';

const statuses = {
  OPEN:'مفتوحة', INVESTIGATING:'قيد المراجعة', ESCALATED_TO_GUARDIAN:'محالة للسلامة',
  RESOLVED:'تمت المعالجة', DISMISSED:'مغلقة دون إجراء',
};
const types = {
  TECHNICAL_SUPPORT:'مشكلة في التطبيق', FINANCIAL_DISPUTE:'شكوى مالية', CLINICAL_COMPLAINT:'شكوى عن الزيارة',
  SAFETY_INCIDENT:'بلاغ سلامة', COMMITMENT_APPEAL:'اعتراض على الالتزام',
};
const severities:Record<string,string> = {LOW:'منخفضة',STANDARD:'عادية',URGENT:'عاجلة',CRITICAL_SAFETY:'حرجة'};
type Report = {
  id:string; request_id:string|null; report_type:keyof typeof types; status:keyof typeof statuses;
  severity:string; title:string; description:string; created_at:string; resolution_note:string|null;
  reporter_name:string|null; reporter_phone:string; reporter_role:string; target_name:string|null;
};
type Page = {items:Report[]; hasMore:boolean; counts:{open:number; investigating:number; closed:number}};
const endpoint = '/v1/admin/support-reports';

function Review({report,onClose,onSaved}:{report:Report;onClose:()=>void;onSaved:()=>void}) {
  const [status,setStatus] = useState(report.status==='OPEN'?'INVESTIGATING':'RESOLVED');
  const [note,setNote] = useState(report.resolution_note??'');
  const {busy,err,run} = useBusy();
  const closed = report.status==='RESOLVED'||report.status==='DISMISSED';
  return <Modal title={report.title} onClose={onClose}>
    <p>{report.reporter_name||'—'} · <bdi dir="ltr">{report.reporter_phone}</bdi></p>
    <p>{types[report.report_type]} · {statuses[report.status]} · {fmtDate(report.created_at)}</p>
    <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{report.description}</p>
    {report.target_name && <p>الطرف المشكو بحقه · {report.target_name}</p>}
    {report.request_id && <p>رقم الطلب · <bdi dir="ltr">{report.request_id}</bdi></p>}
    <p>رقم الشكوى · <bdi dir="ltr">{report.id}</bdi></p>
    {err && <p role="alert" className="err">{err}</p>}
    {closed ? <p>{report.resolution_note}</p> : <form onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        await sendJson('POST',`/v1/trust/reports/${report.id}/triage`,{
          status,expectedStatus:report.status,resolutionNote:note.trim(),
        });
        onSaved();
      });
    }}>
      <label>الإجراء <select value={status} disabled={busy} onChange={event=>setStatus(event.target.value)}>
        {(['INVESTIGATING','RESOLVED','DISMISSED'] as const).filter(value=>value!==report.status)
          .map(value=><option key={value} value={value}>{statuses[value]}</option>)}
      </select></label>
      <label>ملاحظة داخلية <textarea value={note} maxLength={2000} rows={4} disabled={busy}
        onChange={event=>setNote(event.target.value)} /></label>
      <button className="pill on" disabled={busy || (status!=='INVESTIGATING'&&!note.trim())}>حفظ الإجراء</button>
    </form>}
  </Modal>;
}

export function SupportReports() {
  const [input,setInput] = useState('');
  const [search,setSearch] = useState('');
  const [status,setStatus] = useState('');
  const [page,setPage] = useState(1);
  const [revision,refresh] = useState(0);
  const [data,setData] = useState<Page>();
  const [error,setError] = useState('');
  const [selected,setSelected] = useState<Report>();
  useEffect(()=>{
    let active = true;
    setData(undefined);
    setError('');
    const query = new URLSearchParams({page:String(page),q:search});
    if (status) query.set('status',status);
    void getJson(`${endpoint}?${query}`).then((result:Page)=>{if(active)setData(result);})
      .catch(error=>{if(active)setError(msgOf(error));});
    return ()=>{active=false;};
  },[page,search,status,revision]);
  return <Panel title="مركز الشكاوى والبلاغات">
    {data && <div className="toolbar">
      <p>مفتوحة <strong>{data.counts.open}</strong></p>
      <p>قيد المتابعة <strong>{data.counts.investigating}</strong></p>
      <p>مغلقة <strong>{data.counts.closed}</strong></p>
    </div>}
    <form className="toolbar" onSubmit={e=>{e.preventDefault();setSearch(input.trim());setPage(1);refresh(n=>n+1);}}>
      <label>اسم المرسل أو رقم الهاتف أو الشكوى <input value={input} maxLength={100} onChange={e=>setInput(e.target.value)}/></label>
      <label>الحالة <select value={status} onChange={e=>{setStatus(e.target.value);setPage(1);}}>
        <option value="">كل الحالات</option>
        {Object.entries(statuses).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      <button className="pill on">بحث وتحديث</button>
    </form>
    {error && <p role="alert" className="err">{error}</p>}
    {!data && !error && <p role="status">جارٍ تحميل الشكاوى…</p>}
    {data && (data.items.length ? <Table head={['مقدم الشكوى','التصنيف','العنوان','الأولوية','الحالة','التاريخ','']}
      rows={data.items.map(report=>[
        <div key="reporter">{report.reporter_name||'—'} · {report.reporter_role==='NURSE'?'ممرض':'مريض'}
          <div><bdi dir="ltr">{report.reporter_phone}</bdi></div></div>,
        types[report.report_type],report.title,severities[report.severity],statuses[report.status],fmtDate(report.created_at),
        <button key="review" className="pill" onClick={()=>setSelected(report)}>عرض الشكوى</button>,
      ])}/> : <p>لا توجد شكاوى مطابقة.</p>)}
    <div className="actions">
      <button className="pill" disabled={page===1} onClick={()=>setPage(n=>n-1)}>السابق</button>
      <button className="pill" disabled={!data?.hasMore} onClick={()=>setPage(n=>n+1)}>التالي</button>
    </div>
    {selected && <Review key={selected.id} report={selected} onClose={()=>setSelected(undefined)}
      onSaved={()=>{setSelected(undefined);refresh(n=>n+1);}}/>}
  </Panel>;
}
