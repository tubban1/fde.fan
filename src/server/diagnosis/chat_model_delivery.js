// Keep the provider delivery mode independent from the HTTP response mode.
// A failed or empty stream can be retried once, but never replay after text
// has been emitted. Both attempts share a bounded time budget.
export async function deliverChatModel({mode='auto',stream,generate,consume,emit,
  isClosed=()=>false,timeout=70000,now=Date.now,onFallback=()=>{}}){
  const deadline=now()+timeout;
  let delivered='';
  const write=text=>{
    if(typeof text!=='string'||!text||isClosed())return;
    emit(text);delivered+=text;
  };
  const remaining=()=>Math.max(0,deadline-now());
  const within=async (budget,operation)=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),Math.max(1,budget));
    try{return await operation(controller.signal);}
    finally{clearTimeout(timer);}
  };
  if(mode!=='nonstream'){
    try{
      const budget=Math.min(25000,remaining());
      await within(budget,async signal=>{
        const input=await stream(budget,signal);
        try{await consume(input,write);}
        finally{if(input?.destroy&&!input.destroyed)input.destroy();}
      });
      if(delivered.trim())return {text:delivered,mode:'stream'};
      if(delivered||isClosed())return {text:delivered,mode:'stream'};
      onFallback('empty_stream');
    }catch(error){
      if(delivered||isClosed())return {text:delivered,mode:'partial_stream',incomplete:true};
      const status=error?.response?.status;
      if(status===401||status===403||status===429)throw error;
      onFallback('stream_failed');
    }
  }
  if(isClosed()||remaining()<1000)return {text:delivered,mode:'unavailable'};
  const budget=remaining();
  const text=await within(budget,signal=>generate(budget,signal));
  if(typeof text==='string'&&text.trim())write(text);
  return {text:delivered,mode:'nonstream'};
}
