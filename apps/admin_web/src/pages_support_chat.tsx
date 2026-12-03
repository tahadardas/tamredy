import {useEffect,useState} from 'react';
import {createBrowserUuid} from './browser_uuid';
import {getJson,msgOf,sendJson} from './session';
import {Panel,Table} from './ui';
import {fmtDate,Modal,useBusy} from './widgets';

type Thread = {id:string;display_name:string|null;phone_e164:string;last_message_at:string;awaiting_reply:boolean;owner_role:'PATIENT'|'NURSE'};
type Message = {id:string;content:string;created_at:string;from_user:boolean};
const inbox = '/v1/admin/support/conversations';

function SupportThread({thread,onClose,onReply}:{thread:Thread;onClose:()=>void;onReply:()=>void}) {
  const [messages,setMessages] = useState<Message[]>();
  const [cursor,setCursor] = useState<string|null>(null);
  const [text,setText] = useState('');
  const [clientId,setClientId] = useState(createBrowserUuid);
  const {busy,err,run} = useBusy();
  const endpoint = `${inbox}/${thread.id}/messages`;
  const owner = thread.display_name || (thread.owner_role==='NURSE'?'الممرض':'المريض');
  const merge = (previous:Message[]|undefined, items:Message[]) => {
    const messages = new Map((previous??[]).map(message=>[message.id,message]));
    for (const message of items) messages.set(message.id,message);
    return [...messages.values()].sort((a,b)=>a.created_at.localeCompare(b.created_at)||a.id.localeCompare(b.id));
  };
  const load = async (before?:string) => {
    const data:{items:Message[];nextCursor:string|null} = await getJson(endpoint + (before ? `?before=${encodeURIComponent(before)}` : ''));
    setMessages(previous => merge(previous,data.items));
    if (before || !messages) setCursor(data.nextCursor);
  };
  useEffect(() => { void run(() => load()); }, [endpoint]);
  useEffect(() => {
    if (!messages || busy) return;
    let active = true;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (document.hidden || !document.hasFocus() || pending) return;
      pending = true;
      try {
        const data:{items:Message[]} = await getJson(endpoint);
        if (active) setMessages(previous=>merge(previous,data.items));
      } catch {
        // The manual refresh also displays the server error when selected.
      } finally {
        pending = false;
      }
    },12000);
    return ()=>{active=false;window.clearInterval(timer);};
  },[endpoint,Boolean(messages),busy]);
  return <Modal title={`محادثة الدعم — ${owner}`} onClose={onClose}>
    <p><bdi dir="ltr">{thread.phone_e164}</bdi></p>
    {err && <p role="alert" className="err">{err}</p>}
    <div className="actions">
      <button className="pill" disabled={busy} onClick={() => void run(() => load())}>تحديث المحادثة</button>
      {cursor && <button className="pill" disabled={busy} onClick={() => void run(() => load(cursor))}>رسائل أقدم</button>}
    </div>
    {messages?.map(m => <div className="notice" key={m.id}>
      <strong>{m.from_user ? owner : 'الدعم الفني'}</strong> <small>{fmtDate(m.created_at)}</small>
      <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{m.content}</p>
    </div>)}
    <form onSubmit={event => {event.preventDefault();void run(async () => {
      await sendJson('POST',endpoint,{content:text.trim(),clientMessageId:clientId});
      setText('');setClientId(createBrowserUuid());onReply();await load();
    });}}>
      <label>الرد على المستخدم<textarea value={text} maxLength={4000} rows={3} disabled={busy}
        onChange={e => {setText(e.target.value);setClientId(createBrowserUuid());}}/></label>
      <button className="pill on" disabled={busy||!messages||!text.trim()}>إرسال الرد</button>
    </form>
  </Modal>;
}

export function SupportConversations() {
  const [input,setInput] = useState('');
  const [search,setSearch] = useState('');
  const [page,setPage] = useState(1);
  const [revision,refresh] = useState(0);
  const [threads,setThreads] = useState<Thread[]>();
  const [more,setMore] = useState(false);
  const [error,setError] = useState('');
  const [selected,setSelected] = useState<Thread>();
  useEffect(() => {
    let active = true;
    const load = () => getJson(`${inbox}?${new URLSearchParams({search,page:String(page)})}`).then(data => {
      if (active) {setThreads(data.items);setMore(data.hasMore);setError('');}
    }).catch(e => {if (active) setError(msgOf(e));});
    void load();
    const timer = window.setInterval(() => {if (!document.hidden && !selected) void load();},20000);
    return () => {active=false;window.clearInterval(timer);};
  },[search,page,revision,selected]);
  return <Panel title="محادثات الدعم الفني">
    <form className="toolbar" onSubmit={event => {event.preventDefault();setSearch(input.trim());setPage(1);refresh(n=>n+1);}}>
      <label>اسم المريض أو الممرض أو رقم التسجيل<input value={input} maxLength={100} onChange={e=>setInput(e.target.value)}/></label>
      <button className="pill on">بحث</button>
    </form>
    {error && <p role="alert" className="err">{error}</p>}
    {threads?.length ? <Table head={['الاسم','نوع الحساب','رقم التسجيل','آخر رسالة','الحالة','']} rows={threads.map(t=>[
      t.display_name||'—',t.owner_role==='NURSE'?'ممرض':'مريض',<bdi key="phone" dir="ltr">{t.phone_e164}</bdi>,fmtDate(t.last_message_at),
      t.awaiting_reply?'بانتظار رد الدعم':'تم الرد',<button key="open" className="pill" onClick={()=>setSelected(t)}>فتح المحادثة</button>,
    ])}/> : threads && <p>لا توجد محادثات مطابقة.</p>}
    <div className="actions"><button className="pill" disabled={page===1} onClick={()=>setPage(n=>n-1)}>السابق</button>
      <button className="pill" disabled={!more} onClick={()=>setPage(n=>n+1)}>التالي</button></div>
    {selected && <SupportThread key={selected.id} thread={selected} onClose={()=>setSelected(undefined)} onReply={()=>refresh(n=>n+1)}/>}
  </Panel>;
}
